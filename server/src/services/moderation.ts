/**
 * Moderation service — proxy /v1/moderations requests to providers that
 * expose OpenAI-compatible moderation endpoints.
 *
 * Supported platforms:
 *   - openai        → https://api.openai.com/v1/moderations
 *   - openrouter    → https://openrouter.ai/api/v1/moderations
 *   - nvidia        → https://integrate.api.nvidia.com/v1/moderations
 *
 * The failover walks every enabled scope-allowed key on each platform in
 * order, then moves to the next platform.
 * No separate `moderation_models` table is needed for v1 — the set of
 * platforms is small and the endpoint is always /v1/moderations.
 */
import { getDb } from '../db/index.js';
import { logAuxRequest } from '../lib/request-log.js';
import { noteBudgetAlerts } from './budget-alerts.js';
import { decrypt } from '../lib/crypto.js';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';
import { readCappedErrorText, readCappedText } from '../lib/capped-body.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { proxyFetch, withKeyProxy } from '../lib/proxy.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { reserveMonthlyBudget, secondsUntilNextMonth } from './key-budget.js';
import { markKeyHealthyFromRequest } from './health.js';
import { parseRetryAfterMs } from '../providers/base.js';
import { RetryHintTracker } from '../lib/retry-hint.js';
import { getActiveCooldownsForKeys, isOnCooldown, setCooldown } from './ratelimit.js';

/* ------------------------------------------------------------------ */
/*  Types                                                              */
/* ------------------------------------------------------------------ */

export interface ModerationModelRow {
  platform: string;
  modelId: string;
  baseUrl: string;
  keyId: number;
  encryptedKey: string;
  iv: string;
  authTag: string;
  /** Decrypted per-key proxy override (#590/#562); '' means no override. */
  proxyUrl: string;
}

export interface ModerationResult {
  provider: string;
  model: string;
  result: Record<string, unknown>;
}

export class ModerationError extends Error {
  status: number;
  /** Seconds the caller should wait before retrying (429 exhaustion). */
  retryAfterSec?: number;
  /** Upstream back-off in ms when the whole moderation chain was rate limited. */
  retryAfterMs?: number;
  constructor(message: string, status: number, retryAfterSec?: number, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterSec = retryAfterSec;
    this.retryAfterMs = retryAfterMs;
  }
}

/* ------------------------------------------------------------------ */
/*  Provider registry (hardcoded for v1)                               */
/* ------------------------------------------------------------------ */

interface ModerationEndpoint {
  baseUrl: string;
  modelId: string;
}

const MODERATION_MODELS: Record<string, ModerationEndpoint> = {
  openai:     { baseUrl: 'https://api.openai.com',     modelId: 'omni-moderation-latest' },
  openrouter: { baseUrl: 'https://openrouter.ai/api',  modelId: 'openai/omni-moderation-latest' },
  nvidia:     { baseUrl: 'https://integrate.api.nvidia.com', modelId: 'nvidia/llama-3.1-nemoguard-8b-content-safety' },
};

const PLATFORM_ORDER = ['openai', 'openrouter', 'nvidia'] as const;
const MAX_MODERATION_RESPONSE_BYTES = 2 * 1024 * 1024;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const BAD_KEY_COOLDOWN_MS = 60 * 60_000;
const NO_CREDIT_COOLDOWN_MS = 12 * 60 * 60_000;

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function configuredModerationModels(): ModerationModelRow[] {
  const db = getDb();
  const rows: ModerationModelRow[] = [];
  for (const platform of PLATFORM_ORDER) {
    const ep = MODERATION_MODELS[platform];
    const keys = db.prepare(`
      SELECT id, encrypted_key, iv, auth_tag, model_scope_json,
             proxy_encrypted, proxy_iv, proxy_auth_tag
        FROM api_keys
       WHERE platform = ?
         AND enabled = 1
         AND status IN ('healthy', 'unknown')
       ORDER BY id
    `).all(platform) as { id: number; encrypted_key: string; iv: string; auth_tag: string; model_scope_json: string | null; proxy_encrypted: string | null; proxy_iv: string | null; proxy_auth_tag: string | null }[];
    // Per-key model scope (#657): a relay key scoped to a chat model group must
    // never be picked to serve the moderation model — the same wall the chat
    // router and search pools honour. Return every allowed key in id order so
    // failover can try sibling credentials on the same platform (#229).
    for (const key of keys) {
      if (!scopeAllows(parseModelScope(key.model_scope_json), ep.modelId)) continue;
      rows.push({
        platform,
        modelId: ep.modelId,
        baseUrl: ep.baseUrl,
        keyId: key.id,
        encryptedKey: key.encrypted_key,
        iv: key.iv,
        authTag: key.auth_tag,
        proxyUrl: decryptProxyUrl(key),
      });
    }
  }
  return rows;
}

export function listModerationModels(): ModerationModelRow[] {
  return configuredModerationModels().filter(row =>
    !isOnCooldown(row.platform, row.modelId, row.keyId));
}

function soonestCooldownMs(rows: ModerationModelRow[]): number | undefined {
  if (rows.length === 0) return undefined;
  const active = getActiveCooldownsForKeys(rows.map(r => r.keyId));
  let soonest: number | undefined;
  for (const row of rows) {
    for (const cooldown of active.get(row.keyId) ?? []) {
      if (cooldown.platform !== row.platform || cooldown.modelId !== row.modelId) continue;
      soonest = soonest === undefined ? cooldown.remainingMs : Math.min(soonest, cooldown.remainingMs);
    }
  }
  return soonest;
}

function coolingDownError(rows: ModerationModelRow[]): ModerationError {
  const retryAfterMs = soonestCooldownMs(rows);
  return new ModerationError(
    'Every moderation provider key is cooling down (rate limited or rejected). Try again later.',
    429,
    retryAfterMs !== undefined ? Math.max(1, Math.ceil(retryAfterMs / 1000)) : undefined,
    retryAfterMs,
  );
}

function coolDown(row: ModerationModelRow, e: ModerationError): void {
  if (e.status === 401 || e.status === 403) {
    setCooldown(row.platform, row.modelId, row.keyId, BAD_KEY_COOLDOWN_MS);
  } else if (e.status === 402) {
    setCooldown(row.platform, row.modelId, row.keyId, NO_CREDIT_COOLDOWN_MS, 'credit');
  } else if (e.status === 429) {
    setCooldown(row.platform, row.modelId, row.keyId, e.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS);
  }
}

function getDefaultModel(): string | null {
  const models = listModerationModels();
  return models.length > 0 ? models[0].modelId : null;
}

export function resolveModel(requestedModel: string | undefined): string | null {
  if (!requestedModel || requestedModel === 'text-moderation-stable' || requestedModel === 'text-moderation-latest') {
    return getDefaultModel();
  }
  const models = listModerationModels();
  const match = models.find(m => m.modelId === requestedModel);
  return match ? match.modelId : getDefaultModel();
}

/* ------------------------------------------------------------------ */
/*  Provider call                                                      */
/* ------------------------------------------------------------------ */

async function callProvider(
  row: ModerationModelRow,
  apiKey: string,
  inputs: string[],
): Promise<Record<string, unknown>> {
  const url = `${row.baseUrl}/v1/moderations`;
  const res = await proxyFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({ model: row.modelId, input: inputs.length === 1 ? inputs[0] : inputs }),
    signal: AbortSignal.timeout(30_000),
  }, row.platform, 'moderation');

  if (!res.ok) {
    const body = await readCappedErrorText(res);
    const retryAfterMs = parseRetryAfterMs(res.headers.get('retry-after'));
    throw new ModerationError(
      `moderation provider ${row.platform} returned ${res.status}: ${sanitizeProviderErrorMessage(body.slice(0, 200))}`,
      res.status,
      undefined,
      retryAfterMs,
    );
  }

  const text = await readCappedText(
    res,
    MAX_MODERATION_RESPONSE_BYTES,
    () => new ModerationError('moderation response body too large', 502),
  );
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new ModerationError(`moderation provider ${row.platform} returned a non-JSON response`, 502);
  }
  if (!json.results || !Array.isArray(json.results) || json.results.length !== inputs.length) {
    throw new ModerationError('upstream returned malformed moderation response', 502);
  }
  return json;
}

/* ------------------------------------------------------------------ */
/*  Logging                                                            */
/* ------------------------------------------------------------------ */

function logModerationRequest(
  row: ModerationModelRow,
  status: 'success' | 'error',
  latencyMs: number,
  error: string | null,
): void {
  try {
    logAuxRequest({
      platform: row.platform, modelId: row.modelId, keyId: row.keyId, status,
      inputTokens: 0, outputTokens: 0, latencyMs, error, requestType: 'moderation',
    });
    // Soft budget alert (#1158 follow-on): the ledger trigger fired with this
    // row, so compare the caps once. No-op for uncapped keys.
    if (status === 'success' && row.keyId != null) noteBudgetAlerts(row.keyId);
  } catch (e) {
    console.error('Failed to log moderation request:', e);
  }
}

/* ------------------------------------------------------------------ */
/*  Main entry point                                                   */
/* ------------------------------------------------------------------ */

export async function runModerations(
  model: string | undefined,
  inputs: string[],
): Promise<ModerationResult> {
  const resolved = resolveModel(model);
  const models = listModerationModels();
  if (!resolved || models.length === 0) {
    const configured = configuredModerationModels();
    if (configured.length > 0) throw coolingDownError(configured);
    throw new ModerationError(
      'No moderation providers available. Add an OpenAI, OpenRouter, or NVIDIA API key.',
      503,
    );
  }
  // A default/legacy request walks EVERY available platform in order — each
  // provider calls its own catalog model, which is what makes the cross-
  // platform failover below real (OpenRouter's omni-moderation id carries an
  // `openai/` prefix, so an exact-modelId filter would silently drop it).
  // An explicit model narrows the chain to the platform(s) exposing it.
  const isDefaultRequest = !model
    || model === 'text-moderation-stable'
    || model === 'text-moderation-latest';
  const chain = isDefaultRequest
    ? models
    : models.filter(m => m.modelId === resolved);
  if (chain.length === 0) {
    const configured = configuredModerationModels()
      .filter(m => isDefaultRequest || m.modelId === resolved);
    if (configured.length > 0) throw coolingDownError(configured);
    throw new ModerationError(`No enabled providers for moderation model '${resolved}'.`, 503);
  }

  let lastError: ModerationError | null = null;
  const hints = new RetryHintTracker();
  // #1158: a moderation call spends real provider quota, so a key at its
  // monthly cap must not serve one. Every other inference surface checks the
  // caps before dispatch (router, embeddings, media, search); moderation was
  // the only one that read api_keys directly and skipped the gate.
  let budgetBlocked = false;
  for (const row of chain) {
    let apiKey: string;
    try {
      apiKey = decrypt(row.encryptedKey, row.iv, row.authTag);
    } catch {
      continue;
    }
    // Check-and-reserve, the same contract rerank/search/embeddings use: a
    // bare check lets two concurrent moderations both pass on a nearly-spent
    // cap, because neither settles a usage row until its call returns.
    const reservation = reserveMonthlyBudget(row.keyId, 0);
    if (!reservation.allowed) {
      budgetBlocked = true;
      continue;
    }
    const started = Date.now();
    try {
      const json = await withKeyProxy(row.proxyUrl, () => callProvider(row, apiKey, inputs));
      logModerationRequest(row, 'success', Date.now() - started, null);
      // A served moderation is the evidence the key works, the same as a
      // served chat request (#1493): it stamps last_healthy_at and lifts an
      // 'unknown' or 'error' key.
      markKeyHealthyFromRequest(row.keyId);
      return {
        provider: row.platform,
        model: (json.model as string) ?? row.modelId,
        result: json,
      };
    } catch (err: any) {
      const e = err instanceof ModerationError ? err : new ModerationError(String(err?.message ?? err), 502);
      logModerationRequest(row, 'error', Date.now() - started, e.message.slice(0, 300));
      coolDown(row, e);
      lastError = e;
      hints.record(e.status, e.retryAfterMs);
    } finally {
      reservation.release();
    }
  }

  // A monthly-cap exhaustion outranks a transport failure in the reply: the
  // caller needs the month-reset Retry-After, not a "try another provider" 502.
  if (budgetBlocked && (!lastError || lastError.status === 429)) {
    const exhausted = new ModerationError(
      'Monthly key budget exhausted.',
      429,
      secondsUntilNextMonth(),
    );
    throw exhausted;
  }

  // A Retry-After is only an honest promise when every attempted provider was
  // rate limited with a stated delay (RetryHintTracker); a 429 followed by a
  // 500 is not a rate-limit verdict.
  const retryAfterMs = lastError?.status === 429 ? hints.retryAfterMs() : undefined;
  const retryAfterSec = retryAfterMs !== undefined
    ? Math.max(1, Math.ceil(retryAfterMs / 1000))
    : lastError?.retryAfterSec;
  throw new ModerationError(
    `All moderation providers failed${lastError ? ` (last: ${lastError.message.slice(0, 160)})` : ' (no usable keys)'}.`,
    lastError && lastError.status === 429 ? 429 : 502,
    retryAfterSec,
    retryAfterMs,
  );
}
