import type { ChatCompletionChunk, ChatCompletionResponse, ChatMessage } from '@librepool/shared/types.js';
import type { CompletionOptions } from './base.js';
import { OpenAICompatProvider } from './openai-compat.js';
import type { QuotaObservationContext } from '../services/provider-quota.js';

/**
 * How a provider treats a streaming chunk that carries no `model` field.
 *
 * - `every-chunk`: every chunk must identify the requested model (including
 *   usage-only or empty chunks), and a stream with no model throws.
 * - `skip-unnamed`: chunks that omit `model` are passed through unexamined;
 *   named chunks must match and an unnamed stream passes.
 * - `require-identified`: every chunk that carries a model or choices must
 *   match (an unnamed completion chunk throws); unnamed usage-only chunks are
 *   skipped once some chunk has identified the model, and a stream that never
 *   names one throws.
 */
export type StreamIdentityPolicy = 'every-chunk' | 'skip-unnamed' | 'require-identified';

type OpenAICompatOptions = ConstructorParameters<typeof OpenAICompatProvider>[0];

/**
 * Shared model-identity guard for OpenAI-compatible providers whose upstream
 * can answer HTTP 200 with a different model than the one requested. Compares
 * the response/stream model against the routed id, throws a 502 on drift, and
 * lets subclasses override the servability gate, matcher, error and policy.
 */
export abstract class IdentityCheckedProvider extends OpenAICompatProvider {
  private readonly streamIdentityPolicy: StreamIdentityPolicy;

  constructor(opts: OpenAICompatOptions, streamIdentityPolicy: StreamIdentityPolicy) {
    super(opts);
    this.streamIdentityPolicy = streamIdentityPolicy;
  }

  /** Reject a credential before any upstream request is sent. */
  protected assertKey(_apiKey: string): void {}

  /** Reject a model id before any upstream request is sent. */
  protected assertServable(_modelId: string): void {}

  /** Extra per-chunk validation run before the identity check. Throw to reject. */
  protected inspectStreamChunk(_chunk: ChatCompletionChunk): void {}

  /** Return false to withhold a provider-only frame after it passed validation. */
  protected filterStreamChunk(_chunk: ChatCompletionChunk): boolean { return true; }

  /** Whether `returned` identifies as `requested`. Missing/empty is rejected. */
  protected accepts(requested: string, returned: string | undefined): boolean {
    return typeof returned === 'string' && returned.length > 0 && returned === requested;
  }

  /** Error thrown on identity drift; default names the provider, status 502. */
  protected identityError(_requested: string, _returned: string | undefined): Error {
    return Object.assign(new Error(`${this.name} returned a different or missing model identity`), { status: 502 });
  }

  protected checkIdentity(requested: string, returned: string | undefined): void {
    if (!this.accepts(requested, returned)) throw this.identityError(requested, returned);
  }

  override async chatCompletion(
    apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    this.assertKey(apiKey);
    this.assertServable(modelId);
    const response = await super.chatCompletion(apiKey, messages, modelId, options, quotaContext);
    this.checkIdentity(modelId, response.model);
    return response;
  }

  override async *streamChatCompletion(
    apiKey: string, messages: ChatMessage[], modelId: string,
    options?: CompletionOptions, quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    this.assertKey(apiKey);
    this.assertServable(modelId);
    let identified = false;
    for await (const chunk of super.streamChatCompletion(apiKey, messages, modelId, options, quotaContext)) {
      this.inspectStreamChunk(chunk);
      const returned = (chunk as { model?: string } | null)?.model;
      const named = typeof returned === 'string' && returned.length > 0;
      const hasChoices = Array.isArray(chunk.choices) && chunk.choices.length > 0;
      if (this.streamIdentityPolicy === 'every-chunk' || named ||
          (this.streamIdentityPolicy === 'require-identified' && hasChoices)) {
        this.checkIdentity(modelId, returned);
        identified = true;
      } else if (this.streamIdentityPolicy === 'require-identified' && !identified) {
        // Before any chunk names the model, an unnamed frame is not accepted.
        this.checkIdentity(modelId, undefined);
      }
      if (this.filterStreamChunk(chunk)) yield chunk;
    }
    if (this.streamIdentityPolicy === 'require-identified' && !identified) {
      this.checkIdentity(modelId, undefined);
    }
  }
}
