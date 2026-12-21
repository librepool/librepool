import type { Request, Response } from 'express';
import type {
  ChatMessage,
  ChatToolCall,
  ChatToolChoice,
  ChatToolDefinition,
} from '@librepool/shared/types.js';
import { getDb } from '../db/index.js';
import { retiredUpstreamSwitchedOffSql } from '../services/model-state.js';
import { getActiveProfileId } from '../services/profile-models.js';
import {
  routeRequest,
  resolveRoutingChain,
  resolveStickyPreference,
  routingReserveTokens,
  resolveModelGroupCandidates,
  type ChainRow,
  type RouteResult,
} from '../services/router.js';
import {
  getModelGroups,
  isUnifyEnabled,
  resolveRequestedIdForDispatch,
} from '../services/model-groups.js';
import {
  fallbackRoutingTokens,
  newFallbackState,
  recordUpstreamSuccess,
  runFallbackLoop,
  setExhaustionHeaders,
  setFallbackHeaders,
  REASONING_HOLD_MAX_MS,
  type AttemptRecord,
  type ExhaustionBody,
} from './fallback-loop.js';
import { routedViaValue } from './header-value.js';
import { applyTokenBudget, tokenBudgetMessage } from './guardrails.js';
import {
  contentToString,
  estimatePromptTokens,
  messageHasImage,
} from './content.js';
import { routeOutputBudget } from './output-cap.js';
import { normalizeMessageImages } from './image-normalize.js';
import { repairToolArguments, toolSchemaMap } from './tool-args.js';
import { invalidToolArgumentsError, invalidToolCallReasons, isToolArgumentValidationEnabled } from './tool-validate.js';
import { InlineToolCallStream, rescueInlineToolCalls } from './tool-call-rescue.js';
import { sanitizeProviderErrorMessage } from './error-redaction.js';
import { observeServedModel } from './served-model.js';
import { newClientAbortError, isUpstreamClassificationOutput } from './error-classify.js';
import { isProductionEnv } from './config.js';
import { logRequest } from './request-log.js';
import { startStreamKeepalive, streamKeepaliveMs } from './stream-keepalive.js';
import { StreamCeiling, withStreamCeiling } from './stream-ceiling.js';
import { getStickyModel, setStickyModel } from '../routes/proxy.js';
import type { ResolvedAuth } from './system-prompt.js';
import type { CompletionOptions } from '../providers/base.js';
import { ToolCallAccumulator, type ToolCallAcc } from './tool-call-accumulator.js';
import { enforceJsonContent } from './structured-output.js';
import { quotaContextForRoute } from '../services/provider-quota.js';

/** #368: once a stream has committed, the retained text/reasoning copy kept
 * for the final result is bounded to this prefix in characters. The client
 * still receives every delta; only the in-memory result buffer stops growing. */
export const INBOUND_STREAM_RETAIN_MAX_CHARS = 2 * 1024 * 1024;

function retainCommittedPrefix(
  current: string,
  delta: string,
  committed: boolean,
): { value: string; truncated: boolean } {
  if (!delta) return { value: current, truncated: false };
  if (!committed) return { value: current + delta, truncated: false };
  const room = INBOUND_STREAM_RETAIN_MAX_CHARS - current.length;
  if (room <= 0) return { value: current, truncated: true };
  if (delta.length <= room) return { value: current + delta, truncated: false };
  return { value: current + delta.slice(0, room), truncated: true };
}

export interface InboundChatRequest {
  model?: string;
  messages: ChatMessage[];
  stream: boolean;
  maxTokens?: number;
  /** Output cap when the client asks for none (after the token budget check). */
  defaultMaxTokens?: number;
  temperature?: number;
  topP?: number;
  stop?: string | string[];
  tools?: ChatToolDefinition[];
  toolChoice?: ChatToolChoice;
  parallelToolCalls?: boolean;
  topK?: number;
  responseFormat?: CompletionOptions['response_format'];
  reasoningEffort?: CompletionOptions['reasoning_effort'];
  sessionId?: string;
  /** Authenticated caller credential; scopes sticky-session routing (#246). */
  auth: ResolvedAuth;
  endpoint: string;
}

export interface InboundChatResult {
  route: RouteResult;
  text: string;
  reasoning: string;
  toolCalls: ChatToolCall[];
  finishReason: string | null;
  promptTokens: number;
  completionTokens: number;
}

export interface InboundChatWire {
  sendError(res: Response, status: number, message: string, code?: string): void;
  sendNonStream(res: Response, result: InboundChatResult): void;
  startStream(res: Response, route?: RouteResult): void;
  /** Flush streaming transport headers early with no body bytes (non-SSE and SSE). */
  flushEarlyHeaders?(res: Response): void;
  /** Emit a content-free SSE keep-alive frame (SSE formats only; omitted for NDJSON/JSON). */
  sendKeepalive?(res: Response): void;
  sendTextDelta(res: Response, route: RouteResult, text: string): void;
  sendReasoningDelta?(res: Response, route: RouteResult, text: string): void;
  sendToolCalls?(res: Response, route: RouteResult, calls: ChatToolCall[]): void;
  finishStream(res: Response, result: InboundChatResult): void;
  sendStreamError?(res: Response, message: string, status?: number, code?: string): void;
}

interface ResolvedPin {
  preferredModel?: number;
  strictChain?: ChainRow[];
  pinnedLabel: string | null;
  /** Strategy key under which the serving member is saved on success, when the
   *  request named a group (the read at resolve time used the same key). */
  stickyKey?: string;
  /** Preset the router scores an auto:<axis> chain under (proxy.ts passes
   *  ResolvedChain.strategyOverride the same way). */
  strategyOverride?: import('../services/router.js').ResolvedChain['strategyOverride'];
}

function resolvePin(auth: ResolvedAuth, model: string | undefined, messages: ChatMessage[], sessionId?: string): ResolvedPin {
  const requested = model?.trim();
  const auto = !requested || requested.toLowerCase() === 'auto' || requested.toLowerCase().startsWith('auto:');
  if (auto) {
    // Mirror proxy.ts: an auto:<axis>/<profile> request routes strictly over
    // the chain resolveRoutingChain resolves, bucketed by its strategyKey —
    // plain auto included (its chain is the active one), so `requested` is
    // ignored only in that all three land here. Errors thrown by
    // resolveRoutingChain carry status 400 and are mapped by the caller.
    const resolvedChain = resolveRoutingChain(requested);
    const strategyKey = resolvedChain.strategyKey === 'auto' ? undefined : resolvedChain.strategyKey;
    return {
      preferredModel: resolveStickyPreference(getStickyModel(auth, messages, sessionId, strategyKey), resolvedChain.chain),
      strictChain: resolvedChain.chain,
      pinnedLabel: null,
      stickyKey: strategyKey,
      strategyOverride: resolvedChain.strategyOverride,
    };
  }

  const db = getDb();
  const resolved = isUnifyEnabled()
    ? resolveRequestedIdForDispatch(requested, getModelGroups())
    : null;
  const members = resolved?.memberDbIds ?? null;
  if (members?.length) {
    const strictChain = resolveModelGroupCandidates(members, resolved!.demotedDbIds);
    if (strictChain.length === 0) {
      // #86: disabled/unavailable members are a 404 client mistake; only an
      // enabled member without a usable key is the 503 configuration gap.
      const placeholders = members.map(() => '?').join(',');
      const anyEnabled = db.prepare(`SELECT 1 FROM models m WHERE m.id IN (${placeholders}) AND m.enabled = 1 AND NOT ${retiredUpstreamSwitchedOffSql(getActiveProfileId(db))} LIMIT 1`).get(...members);
      if (!anyEnabled) {
        const err = new Error(`Model '${requested}' is disabled or is not in the catalog`) as Error & { status?: number; code?: string };
        err.status = 404;
        err.code = 'model_not_found';
        throw err;
      }
      const err = new Error(`Model '${requested}' has no enabled provider with a usable key`) as Error & { status?: number; code?: string };
      err.status = 503;
      err.code = 'no_providers_configured';
      throw err;
    }
    const sticky = getStickyModel(auth, messages, sessionId, requested);
    return {
      preferredModel: sticky != null && strictChain.some(row => row.model_db_id === sticky)
        ? sticky
        : undefined,
      strictChain,
      pinnedLabel: requested,
      stickyKey: requested,
    };
  }

  const enabled = db.prepare(
    'SELECT id FROM models WHERE model_id = ? AND enabled = 1',
  ).get(requested) as { id: number } | undefined;
  if (!enabled) {
    const err = new Error(`Model '${requested}' is disabled or is not in the catalog`) as Error & { status?: number; code?: string };
    err.status = 404;
    err.code = 'model_not_found';
    throw err;
  }
  return { preferredModel: enabled.id, pinnedLabel: requested };
}

function sendExhaustion(
  res: Response,
  wire: InboundChatWire,
  exhaustion: ExhaustionBody,
  attempts: AttemptRecord[],
  streamOpened: boolean,
): void {
  if (streamOpened || res.headersSent) {
    try { wire.sendStreamError?.(res, exhaustion.message, exhaustion.status, exhaustion.code); } catch { /* socket gone */ }
    try { if (!res.writableEnded) res.end(); } catch { /* socket gone */ }
    return;
  }
  setFallbackHeaders(res, attempts.length, attempts);
  setExhaustionHeaders(res, exhaustion);
  wire.sendError(res, exhaustion.status, exhaustion.message, exhaustion.code);
}

/**
 * Provider-neutral execution for non-OpenAI inbound protocols. The protocol
 * router owns validation and wire translation; this function owns the same
 * routing, retry, cooldown, accounting, pinning, and disconnect behavior as
 * the established OpenAI/Anthropic/Responses surfaces.
 */
export async function runInboundChat(
  req: Request,
  res: Response,
  input: InboundChatRequest,
  wire: InboundChatWire,
): Promise<void> {
  const start = Date.now();
  // Downscale over-threshold inline images BEFORE estimation and routing so
  // token budgets, payload limits, and upstream transfers all see the shrunk
  // bytes (see lib/image-normalize.ts). Mutates the image blocks in place.
  await normalizeMessageImages(input.messages);
  // Includes the shared flat per-image estimate so budgets, routing, context
  // budget, and provider-omitted-usage accounting all agree.
  const estimatedInputTokens = estimatePromptTokens(input.messages, input.tools);
  const budget = applyTokenBudget(estimatedInputTokens, input.maxTokens);
  if (budget.rejection) {
    wire.sendError(res, 413, tokenBudgetMessage(budget.rejection), 'request_token_budget');
    return;
  }
  const defaultMaxTokens = input.defaultMaxTokens ?? 1024;
  const maxTokens = input.maxTokens
    ?? (budget.maxTokens != null ? Math.min(defaultMaxTokens, budget.maxTokens) : defaultMaxTokens);

  let pin: ResolvedPin;
  try {
    pin = resolvePin(input.auth, input.model, input.messages, input.sessionId);
  } catch (error: any) {
    wire.sendError(res, error.status ?? 404, error.message, error.code ?? 'model_not_found');
    return;
  }

  const state = newFallbackState();
  const attemptLog: AttemptRecord[] = [];
  const wantsTools = (input.tools?.length ?? 0) > 0;
  // Structured-output mode: text must satisfy enforceJsonContent before it is
  // returned or streamed, and streaming text is held until the turn ends so a
  // format violation can still fail over invisibly (#219).
  const jsonMode = input.responseFormat !== undefined;
  // Lets the failover loop learn which models reject tool calls (#1230).
  state.wantsTools = wantsTools;
  const imageRequest = messageHasImage(input.messages);
  // Capped reserve (#470); threaded to the router separately because it is an
  // exact count and must not be inflated by the context-window safety margin
  // (#956 review).
  const outputReserve = routingReserveTokens(maxTokens);
  const estimatedTotal = estimatedInputTokens + outputReserve;
  state.estimatedTotalTokens = estimatedTotal;
  const schemas = toolSchemaMap(input.tools);
  let clientGone = false;
  const clientAbort = new AbortController();
  let stopKeepalive = () => {};
  res.on('close', () => {
    stopKeepalive();
    if (!res.writableEnded) {
      clientGone = true;
      clientAbort.abort(newClientAbortError());
    }
  });

  // Request-scoped pre-content keep-alive (#1642, #2217): flushes early 200
  // headers (and emits SSE comments for SSE formats only; non-SSE formats
  // flush headers once with no body bytes). Stops at the first real commit.
  let requestSettled = false;
  let contentCommitted = false;
  // #159: TTFB of the latest attempt's stream, read by logFailure when an
  // attempt dies before commit after already seeing a token.
  let attemptTtfbMs: number | null = null;
  let headersFlushedEarly = false;
  let bodyOpened = false;
  if (input.stream && (wire.sendKeepalive || wire.flushEarlyHeaders)) {
    stopKeepalive = startStreamKeepalive(
      streamKeepaliveMs(),
      () => requestSettled || contentCommitted || clientGone || res.writableEnded || res.destroyed,
      () => {
        if (!headersFlushedEarly && !res.headersSent) {
          wire.flushEarlyHeaders?.(res);
          headersFlushedEarly = true;
        }
        if (wire.sendKeepalive) {
          wire.sendKeepalive(res);
        } else {
          // Non-SSE formats (Ollama NDJSON, Gemini JSON-array): header flush
          // once only, zero body bytes.
          stopKeepalive();
        }
      },
    );
  }

  const options: CompletionOptions = {
    temperature: input.temperature,
    max_tokens: maxTokens,
    top_p: input.topP,
    top_k: input.topK,
    stop: input.stop,
    tools: input.tools,
    tool_choice: input.toolChoice,
    parallel_tool_calls: input.parallelToolCalls,
    response_format: input.responseFormat,
    reasoning_effort: input.reasoningEffort,
    signal: clientAbort.signal,
  };

  try {
  await runFallbackLoop({
    state,
    attemptLog,
    requireVision: imageRequest,
    logIdentity: { surface: 'inbound chat', requestedModel: input.model ?? 'auto' },
    clientGone: () => clientGone,
    route: () => {
      // #507: after the first 413 / context-length rejection the parser
      // latches the provider-reported REQUESTED size onto state. Inflate the
      // routing estimate on the next attempt so low-tpm / small-window models
      // are skipped by the existing gates in router.ts instead of re-firing.
      const routingTotal = fallbackRoutingTokens(state, estimatedTotal, outputReserve);
      return routeRequest(
        routingTotal,
        state.skipKeys.size ? state.skipKeys : undefined,
        pin.preferredModel,
        imageRequest,
        wantsTools,
        state.skipModels.size ? state.skipModels : undefined,
        pin.strictChain,
        input.responseFormat !== undefined,
        state.skipPlatforms.size ? state.skipPlatforms : undefined,
        outputReserve,
        undefined,
        pin.strategyOverride,
      );
    },
    dispatch: async (route, attempt) => {
      attemptTtfbMs = null;
      if (!input.stream) {
        const result = await route.provider.chatCompletion(
          route.apiKey,
          input.messages,
          route.modelId,
          { ...options, contextBudget: routeOutputBudget(route, estimatedInputTokens), openrouterAuto: route.openrouterAuto },
          quotaContextForRoute(route, input.endpoint),
        );
        // Raw upstream-reported model, captured before the contract exposes the routed id (#160).
        const upstreamModel = typeof result.model === 'string' ? result.model : null;
        const message = result.choices?.[0]?.message;
        let text = contentToString(message?.content ?? '');
        const reasoning = message?.reasoning_content ?? '';
        let toolCalls = message?.tool_calls ?? [];
        // Reasoning-only is an empty turn to the caller — coding agents stall
        // on a blank reply — so it fails over like an empty completion,
        // mirroring the Anthropic surface's non-streaming check (#1184).
        if (!text && toolCalls.length === 0) {
          throw Object.assign(
            new Error(`empty completion from ${route.displayName}`),
            result.choices?.[0]?.finish_reason === 'length' ? { skipBench: true } : {},
          );
        }
        // #809: a bare "safe"/"unsafe" classification word from a relay is an
        // upstream filter, not the requested model — fail over like an empty
        // completion.
        if (isUpstreamClassificationOutput(text, route.platform) && toolCalls.length === 0) {
          throw Object.assign(
            new Error(`empty completion from ${route.displayName} (upstream classification output)`),
            result.choices?.[0]?.finish_reason === 'length' ? { skipBench: true } : {},
          );
        }
        if (wantsTools && text && toolCalls.length === 0) {
          const rescue = rescueInlineToolCalls(
            text,
            new Set((input.tools ?? []).map(tool => tool.function.name)),
          );
          if (rescue.detected && !rescue.calls) {
            throw new Error(`unparseable inline tool-call dialect from ${route.displayName}`);
          }
          if (rescue.detected && rescue.calls) {
            toolCalls = rescue.calls.map((call, index) => ({
              id: `call_${Date.now()}_${index}`,
              type: 'function' as const,
              function: {
                name: call.name,
                arguments: repairToolArguments(
                  call.arguments,
                  schemas.get(call.name),
                ),
              },
            }));
            text = rescue.cleanText;
          }
        }
        for (const call of toolCalls) {
          call.function.arguments = repairToolArguments(
            call.function.arguments,
            schemas.get(call.function.name),
          );
        }
        // Opt-in schema verdict on what the repair could not fix. Nothing has
        // been written yet on this path, so the failover hop is invisible.
        if (isToolArgumentValidationEnabled() && toolCalls.length > 0) {
          const invalid = invalidToolCallReasons(toolCalls, schemas);
          if (invalid.length > 0) throw invalidToolArgumentsError(route.displayName, invalid);
        }
        // Structured-output enforcement (#219), matching /v1/chat/completions:
        // heal fenced/prose-wrapped JSON in place, otherwise fail over without
        // benching the key (the model ignored response_format, not the key).
        if (input.responseFormat && text && toolCalls.length === 0) {
          const enforced = enforceJsonContent(text);
          if (!enforced.ok) {
            const truncated = result.choices?.[0]?.finish_reason === 'length';
            throw Object.assign(
              new Error(truncated
                ? `truncated JSON from ${route.displayName} (finish_reason=length — raise max_tokens for this ${input.responseFormat.type} request)`
                : `${route.displayName} ignored response_format (returned non-JSON despite ${input.responseFormat.type})`),
              { skipBench: true, skipModelForRequest: true },
            );
          }
          if (enforced.healed) text = enforced.content;
        }
        const promptTokens = result.usage?.prompt_tokens ?? estimatedInputTokens;
        const completionTokens = result.usage?.completion_tokens
          ?? Math.ceil((text.length + reasoning.length + toolCalls.reduce(
            (n, call) => n + call.function.name.length + call.function.arguments.length,
            0,
          )) / 4);
        const normalized: InboundChatResult = {
          route,
          text,
          reasoning,
          toolCalls,
          finishReason: result.choices?.[0]?.finish_reason ?? null,
          promptTokens,
          completionTokens,
        };
        recordUpstreamSuccess(route, result.usage?.total_tokens ?? promptTokens + completionTokens, state);
        if (pin.pinnedLabel == null || pin.stickyKey) setStickyModel(input.auth, input.messages, route.modelDbId, input.sessionId, pin.stickyKey);
        res.setHeader('X-Routed-Via', routedViaValue(route.platform, route.modelId));
        setFallbackHeaders(res, attempt, attemptLog);
        logRequest(
          route.platform,
          route.modelId,
          route.keyId,
          'success',
          promptTokens,
          completionTokens,
          Date.now() - start,
          null,
          null,
          pin.pinnedLabel,
          observeServedModel({ platform: route.platform, requestedModel: route.modelId, servedModel: upstreamModel }),
          'http',
        );
        wire.sendNonStream(res, normalized);
        return 'done';
      }

      let committed = false;
      let text = '';
      let reasoning = '';
      let textTruncated = false;
      let finishReason: string | null = null;
      let outputTokens = 0;
      let upstreamUsage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number } | undefined;
      // Raw upstream-reported model from the first chunk (#160).
      let upstreamModel: string | null = null;
      // #2241: ToolCallAccumulator, not `index ?? 0`, so a delta that packs
      // several complete calls without a valid index stays several calls.
      const toolCallAcc = new ToolCallAccumulator();
      const thoughtSignatures = new Map<ToolCallAcc, string>();
      const rescuedCalls: Array<{ id?: string; name: string; args: string; thoughtSignature?: string }> = [];
      const inline = new InlineToolCallStream(options);
      // Thinking deltas held until something commit-worthy arrives (#1184) —
      // the same buffer the Anthropic surface keeps: a stream that produces
      // ONLY reasoning stays uncommitted through to stream end and fails over
      // invisibly, instead of locking the ladder on a blank reply. Flushed in
      // order (before the text/tool output) the moment the stream commits.
      let heldReasoning = '';
      const attemptStart = Date.now();
      const trimCommittedRetained = () => {
        if (!committed) return;
        if (text.length > INBOUND_STREAM_RETAIN_MAX_CHARS) {
          text = text.slice(0, INBOUND_STREAM_RETAIN_MAX_CHARS);
          textTruncated = true;
        }
        if (reasoning.length > INBOUND_STREAM_RETAIN_MAX_CHARS) {
          reasoning = reasoning.slice(0, INBOUND_STREAM_RETAIN_MAX_CHARS);
        }
      };
      const commit = () => {
        if (committed) return;
        if (attemptTtfbMs === null) attemptTtfbMs = Date.now() - start;
        contentCommitted = true;
        stopKeepalive();
        if (!bodyOpened) {
          if (!headersFlushedEarly && !res.headersSent) {
            res.setHeader('X-Routed-Via', routedViaValue(route.platform, route.modelId));
            setFallbackHeaders(res, attempt, attemptLog);
          }
          wire.startStream(res, route);
          bodyOpened = true;
        }
        committed = true;
        trimCommittedRetained();
        if (heldReasoning) {
          wire.sendReasoningDelta?.(res, route, heldReasoning);
          heldReasoning = '';
        }
      };
      const ceiling = new StreamCeiling();

      try {
        const stream = route.provider.streamChatCompletion(
          route.apiKey,
          input.messages,
          route.modelId,
          { ...options, signal: AbortSignal.any([clientAbort.signal, ceiling.signal]), contextBudget: routeOutputBudget(route, estimatedInputTokens), openrouterAuto: route.openrouterAuto },
          quotaContextForRoute(route, input.endpoint),
        );
        for await (const chunk of withStreamCeiling(stream, ceiling)) {
          if (clientGone) break;
          const anyChunk = chunk as Record<string, any>;
          if (upstreamModel == null && typeof anyChunk.model === 'string' && anyChunk.model.length > 0) {
            upstreamModel = anyChunk.model;
          }
          if (anyChunk.error && !anyChunk.choices) {
            throw new Error(anyChunk.error.message ?? `in-band provider error from ${route.displayName}`);
          }
          // Usage comes on its own choice-less frame or on the last choice
          // frame, as on /chat/completions.
          if (anyChunk.usage) upstreamUsage = anyChunk.usage;
          const choice = anyChunk.choices?.[0];
          if (!choice) continue;
          if (choice.finish_reason) finishReason = choice.finish_reason;
          const deltaText = typeof choice.delta?.content === 'string' ? choice.delta.content : '';
          const deltaReasoning = choice.delta?.reasoning_content ?? choice.delta?.reasoning;
          if (deltaText) {
            if (attemptTtfbMs === null) attemptTtfbMs = Date.now() - start;
            outputTokens += Math.ceil(deltaText.length / 4);
            const keptText = retainCommittedPrefix(text, deltaText, committed);
            text = keptText.value;
            if (keptText.truncated) textTruncated = true;
            const visible = inline.push(deltaText);
            if (visible && !jsonMode) {
              commit();
              wire.sendTextDelta(res, route, visible);
            }
          }
          if (typeof deltaReasoning === 'string' && deltaReasoning) {
            if (attemptTtfbMs === null) attemptTtfbMs = Date.now() - start;
            outputTokens += Math.ceil(deltaReasoning.length / 4);
            const keptReasoning = retainCommittedPrefix(reasoning, deltaReasoning, committed);
            reasoning = keptReasoning.value;
            // #1642: long reasoning with nothing sent yet: commit, then stream it live.
            // In JSON mode no bytes may go out before the format is validated.
            if (!jsonMode && !committed && wire.sendReasoningDelta && Date.now() - attemptStart >= REASONING_HOLD_MAX_MS) commit();
            if (committed) {
              wire.sendReasoningDelta?.(res, route, deltaReasoning);
            } else {
              // Hold rather than commit: thinking alone is not proof the turn
              // will produce a usable answer (#1184).
              heldReasoning += deltaReasoning;
            }
          }
          for (const call of choice.delta?.tool_calls ?? []) {
            const acc = toolCallAcc.add(call);
            const signature = call.thought_signature ?? call.thoughtSignature;
            if (typeof signature === 'string' && signature && !thoughtSignatures.has(acc)) thoughtSignatures.set(acc, signature);
          }
        }

        const nativeCalls = toolCallAcc.entries();
        const { heldText } = inline;
        if (heldText) {
          const rescue = inline.finish(nativeCalls.length > 0);
          if (rescue.detected && !rescue.calls) {
            throw new Error(`unparseable inline tool-call dialect from ${route.displayName}`);
          }
          if (rescue.detected && rescue.calls) {
            if (!textTruncated) {
              text = text.slice(0, Math.max(0, text.length - heldText.length)) + rescue.cleanText;
            }
            if (rescue.cleanText && !jsonMode) {
              commit();
              wire.sendTextDelta(res, route, rescue.cleanText);
            }
            for (const call of rescue.calls) rescuedCalls.push({ name: call.name, args: call.arguments });
          } else if (!jsonMode) {
            commit();
            wire.sendTextDelta(res, route, heldText);
          }
        }

        const toolCalls: ChatToolCall[] = [
          ...nativeCalls.map(call => ({ ...call, thoughtSignature: thoughtSignatures.get(call) })),
          ...rescuedCalls,
        ]
          .filter(call => call.name)
          .map((call, index) => ({
            id: call.id || `call_${Date.now()}_${index}`,
            type: 'function' as const,
            function: {
              name: call.name,
              arguments: repairToolArguments(call.args || '{}', schemas.get(call.name)),
            },
            ...(call.thoughtSignature ? { thought_signature: call.thoughtSignature } : {}),
          }));
        // Opt-in schema verdict, before the tool calls are committed. Tool
        // calls are buffered to the end of the stream on this path, so a
        // tool-only turn has sent nothing yet and can still fail over. A turn
        // that already streamed real text is past its commit point — leave it
        // alone rather than tearing down a stream the client is reading.
        // Whitespace or an early reasoning commit (#1642) is not real text.
        if (isToolArgumentValidationEnabled() && toolCalls.length > 0 && (!committed || !text.trim())) {
          const invalid = invalidToolCallReasons(toolCalls, schemas);
          if (invalid.length > 0) throw invalidToolArgumentsError(route.displayName, invalid);
        }
        // Reasoning-only is an empty turn to the caller (#1184) — same rule as
        // the non-streaming path above; nothing was committed, so the failover
        // hop is invisible to the client.
        if (!text && toolCalls.length === 0) {
          if (clientGone) return 'committed';
          throw Object.assign(
            new Error(`empty completion from ${route.displayName}`),
            finishReason === 'length' ? { skipBench: true } : {},
          );
        }
        // #809: bare "safe"/"unsafe" classification output from a relay is an
        // upstream filter, not the requested model — fail over like an empty
        // completion. Skip when the retained text was truncated (#368): the
        // classification verdict needs the whole reply, not a prefix.
        if (!textTruncated && isUpstreamClassificationOutput(text, route.platform) && toolCalls.length === 0) {
          if (clientGone) return 'committed';
          throw Object.assign(
            new Error(`empty completion from ${route.displayName} (upstream classification output)`),
            finishReason === 'length' ? { skipBench: true } : {},
          );
        }
        // Structured-output enforcement for streams (#219), mirroring
        // /v1/chat/completions: in JSON mode no text was committed, so a prose
        // answer still fails over invisibly; a healed answer is sent once.
        if (input.responseFormat && toolCalls.length === 0) {
          const enforced = enforceJsonContent(text);
          if (!enforced.ok) {
            const truncated = finishReason === 'length';
            throw Object.assign(
              new Error(truncated
                ? `truncated JSON from ${route.displayName} (finish_reason=length — raise max_tokens for this ${input.responseFormat.type} request)`
                : `${route.displayName} ignored response_format (returned non-JSON despite ${input.responseFormat.type})`),
              { skipBench: true, skipModelForRequest: true },
            );
          }
          if (enforced.healed) text = enforced.content;
        }
        if (jsonMode && text) {
          commit();
          wire.sendTextDelta(res, route, text);
        }
        if (toolCalls.length) {
          commit();
          wire.sendToolCalls?.(res, route, toolCalls);
          outputTokens += Math.ceil(toolCalls.reduce(
            (n, call) => n + call.function.name.length + call.function.arguments.length,
            0,
          ) / 4);
        }

        const promptTokens = upstreamUsage?.prompt_tokens ?? estimatedInputTokens;
        const completionTokens = upstreamUsage?.completion_tokens ?? outputTokens;
        const normalized: InboundChatResult = {
          route,
          text,
          reasoning,
          toolCalls,
          finishReason,
          promptTokens,
          completionTokens,
        };
        wire.finishStream(res, normalized);
        recordUpstreamSuccess(route, upstreamUsage?.total_tokens ?? promptTokens + completionTokens, state);
        if (pin.pinnedLabel == null || pin.stickyKey) setStickyModel(input.auth, input.messages, route.modelDbId, input.sessionId, pin.stickyKey);
        logRequest(
          route.platform,
          route.modelId,
          route.keyId,
          'success',
          promptTokens,
          completionTokens,
          Date.now() - start,
          null,
          attemptTtfbMs,
          pin.pinnedLabel,
          observeServedModel({ platform: route.platform, requestedModel: route.modelId, servedModel: upstreamModel }),
          'http',
        );
        return 'done';
      } catch (error: any) {
        if (!committed) throw error;
        wire.sendStreamError?.(res, sanitizeProviderErrorMessage(error.message));
        if (!res.writableEnded) res.end();
        logRequest(
          route.platform,
          route.modelId,
          route.keyId,
          'error',
          estimatedInputTokens,
          outputTokens,
          Date.now() - start,
          sanitizeProviderErrorMessage(error.message),
          attemptTtfbMs,
          pin.pinnedLabel,
          observeServedModel({ platform: route.platform, requestedModel: route.modelId, servedModel: upstreamModel }),
          'http',
        );
        return 'committed';
      } finally {
        ceiling.dispose();
      }
    },
    logFailure: (route, error) => {
      logRequest(
        route.platform,
        route.modelId,
        route.keyId,
        'error',
        estimatedInputTokens,
        0,
        Date.now() - start,
        sanitizeProviderErrorMessage(error.message),
        attemptTtfbMs,
        pin.pinnedLabel,
        null,
        'http',
      );
    },
    onFatal: (route, error, attempt) => {
      const message = `Provider error (${route.displayName}): ${sanitizeProviderErrorMessage(error.message)}`;
      if (headersFlushedEarly || bodyOpened || res.headersSent) {
        try { wire.sendStreamError?.(res, message, 502, 'upstream_error'); } catch { /* socket gone */ }
        try { if (!res.writableEnded) res.end(); } catch { /* socket gone */ }
        return;
      }
      setFallbackHeaders(res, attempt, attemptLog);
      wire.sendError(
        res,
        502,
        message,
        'upstream_error',
      );
    },
    onRoutingExhausted: (_lastError, _routeError, exhaustion, info) => {
      sendExhaustion(res, wire, exhaustion, info.attempts, headersFlushedEarly || bodyOpened);
    },
    onExhausted: (exhaustion, info) => {
      sendExhaustion(res, wire, exhaustion, info.attempts, headersFlushedEarly || bodyOpened);
    },
  });
  } catch (err: any) {
    if (input.stream && (headersFlushedEarly || bodyOpened || res.headersSent) && !res.writableEnded && !clientGone) {
      console.error('[InboundChat] Unexpected error after streaming headers flushed:', err);
      const message = isProductionEnv()
        ? 'Internal server error'
        : sanitizeProviderErrorMessage(err?.message ?? 'Internal server error');
      try { wire.sendStreamError?.(res, message, 500, 'INTERNAL'); } catch { /* socket gone */ }
      try { if (!res.writableEnded) res.end(); } catch { /* socket gone */ }
      return;
    }
    throw err;
  } finally {
    requestSettled = true;
    stopKeepalive();
  }
}
