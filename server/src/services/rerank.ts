import { getDb } from '../db/index.js';
import { endpoints, megaRankId, parseMegaRanks } from '../providers/daily-gateways.js';
import { decrypt } from '../lib/crypto.js';
import { parseRetryAfterMs } from '../providers/base.js';
import { parseModelScope, scopeAllows } from '../lib/model-scope.js';
import { checkMonthlyBudget, reserveMonthlyBudget, secondsUntilNextMonth } from './key-budget.js';
import { markKeyHealthyFromRequest } from './health.js';
import { logAuxRequest } from '../lib/request-log.js';
import { noteBudgetAlerts } from './budget-alerts.js';
import { proxyFetch, withKeyProxy } from '../lib/proxy.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';
import { readCappedErrorText, readCappedText } from '../lib/capped-body.js';
import {
  isOnCooldown, setCooldown, canMakeRequest, canUseTokens,
  canUseProvider, canUseProviderMinute, canUseProviderTokens,
  acquireLease, releaseLease, recordRequest, recordTokens,
} from './ratelimit.js';

// Default reranking uses Cohere and operator-provided Jina-compatible endpoints.
// MegaNova is separate: its named ranker must be enabled in the user's catalog.

export interface RerankResult {
  platform: string;
  modelId: string;
  results: { index: number; relevanceScore: number; document: string }[];
}

export class RerankError extends Error {
  status: number;
  code?: string;
  retryAfterMs?: number;
  constructor(message: string, status: number, code?: string, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

interface RerankCandidate {
  id: number;
  platform: string;
  key: string;
  baseUrl: string | null;
  /** Decrypted per-key proxy override (#590/#562); '' means no override. */
  proxyUrl: string;
  /** Parsed api_keys.model_scope_json (#657) — null = unscoped, serves any rerank model. */
  scope: Set<string> | null;
}

/** The model a candidate actually calls for a requested model (same resolution
 *  as callProvider), so the scope gate checks the id the key really serves. */
function effectiveModel(cand: Pick<RerankCandidate, 'platform'>, model?: string): string {
  return model || (cand.platform === 'cohere' ? 'rerank-v3.5' : 'rerank');
}

const FETCH_TIMEOUT_MS = 30_000;
const MAX_DOCUMENTS = 100;
/** Rerank answers only rank indices/scores (at most MAX_DOCUMENTS rows). */
const MAX_RERANK_RESPONSE_BYTES = 2 * 1024 * 1024;
const RATE_LIMIT_COOLDOWN_MS = 60_000;
const BAD_KEY_COOLDOWN_MS = 60 * 60_000;
const NO_CREDIT_COOLDOWN_MS = 12 * 60 * 60_000;

function throwIfClientGone(signal?: AbortSignal): void {
  if (signal?.aborted) throw new RerankError('client closed the request', 499);
}

function candidates(model?: string): RerankCandidate[] {
  // MegaNova is explicit-only and must be present in this client's signed catalog.
  const predicate = model === megaRankId
    ? "platform = 'meganova' AND EXISTS (SELECT 1 FROM media_models WHERE platform='meganova' AND model_id=? AND modality='decision' AND enabled=1 AND source='catalog')"
    : "platform IN ('cohere', 'custom')";
  const rows = getDb().prepare(
    "SELECT id, platform, base_url, encrypted_key, iv, auth_tag, model_scope_json, proxy_encrypted, proxy_iv, proxy_auth_tag FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown') AND " + predicate + " ORDER BY platform, created_at",
  ).all(...(model === megaRankId ? [model] : [])) as { id: number; platform: string; base_url: string | null; encrypted_key: string; iv: string; auth_tag: string; model_scope_json: string | null; proxy_encrypted: string | null; proxy_iv: string | null; proxy_auth_tag: string | null }[];
  const out: RerankCandidate[] = [];
  for (const row of rows) {
    if (row.platform === 'custom' && !row.base_url) continue;
    try {
      out.push({ id: row.id, platform: row.platform, key: decrypt(row.encrypted_key, row.iv, row.auth_tag), baseUrl: row.base_url, proxyUrl: decryptProxyUrl(row), scope: parseModelScope(row.model_scope_json) });
    } catch { /* undecryptable row is not a candidate */ }
  }
  // Custom endpoints (the operator's explicit rerank relays) go first.
  return out.sort((a, b) => (a.platform === 'custom' ? -1 : 0) - (b.platform === 'custom' ? -1 : 0));
}

async function upstreamError(r: Response): Promise<RerankError> {
  const retryAfterMs = parseRetryAfterMs(r.headers?.get('retry-after') ?? null);
  const body = await readCappedErrorText(r);
  return new RerankError(`upstream ${r.status}: ${sanitizeProviderErrorMessage(body.slice(0, 200))}`, r.status, undefined, retryAfterMs);
}

// Every other inference surface writes its attempts to `requests` (chat via
// logRequest, embeddings/media/decisions via their own loggers), which is
// where the dashboard history and retention sweeper read from. Rerank was the
// only one that served traffic without a row: invisible in analytics, outside
// retention, and with no key attribution when debugging a bad upstream.
// request_type='rerank' follows the media precedent of tagging non-chat
// traffic; the analytics type-count endpoint ignores types it doesn't map.
function logRerankRequest(cand: { platform: string }, keyId: number, modelId: string,
  status: 'success' | 'error', inputTokens: number, latencyMs: number, error: string | null): void {
  try {
    logAuxRequest({
      platform: cand.platform, modelId, keyId, status,
      inputTokens, outputTokens: 0, latencyMs, error, requestType: 'rerank',
    });
    // Soft budget alert (#1158 follow-on): the ledger trigger fired with this
    // row, so compare the caps once. No-op for uncapped keys.
    if (status === 'success' && keyId != null) noteBudgetAlerts(keyId);
  } catch (e) {
    console.error('Failed to log rerank request:', e);
  }
}

async function callProvider(cand: RerankCandidate, model: string | undefined, query: string,
  documents: string[], topN: number, clientSignal?: AbortSignal): Promise<{ modelId: string; results: RerankResult['results'] }> {
  // Never send a built-in provider credential to a custom base URL.
  const url = cand.platform === 'cohere'
    ? 'https://api.cohere.com/v2/rerank'
    : cand.platform === 'meganova' ? endpoints.meganova + '/rerank' : `${cand.baseUrl!.replace(/\/$/, '')}/rerank`;
  const modelId = model
    || (cand.platform === 'cohere' ? 'rerank-v3.5' : 'rerank');
  // proxyFetch, like every other inference path (#1879): for a custom base URL
  // it re-checks the address on every request and refuses redirects, so a
  // stored base URL cannot send the bearer key to a metadata or internal
  // address. It also applies the configured outbound proxy.
  const res = await proxyFetch(url, {
    method: 'POST', ...(cand.platform === 'meganova' ? {redirect:'error' as const} : {}),
    headers: { Authorization: `Bearer ${cand.key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: modelId, query, documents, top_n: topN }),
    signal: clientSignal
      ? AbortSignal.any([AbortSignal.timeout(FETCH_TIMEOUT_MS), clientSignal])
      : AbortSignal.timeout(FETCH_TIMEOUT_MS),
  }, cand.platform, 'unknown', FETCH_TIMEOUT_MS);
  if (cand.platform === 'meganova') {
    if (!res.ok) {await res.body?.cancel(); throw new RerankError('MegaNova rerank HTTP '+res.status,res.status);}
    const text=await readCappedText(res,MAX_RERANK_RESPONSE_BYTES,()=>new RerankError('MegaNova rerank response body too large',502));
    let parsed: unknown=null;
    try{parsed=JSON.parse(text);}catch{parsed=null;}
    const ranks=parseMegaRanks(parsed,documents.length);
    if (!ranks) throw new RerankError('Invalid MegaNova ranking',502);
    return {modelId, results:ranks.slice(0,topN).map(r=>({...r,document:documents[r.index]!}))};
  }
  if (!res.ok) throw await upstreamError(res);
  const text = await readCappedText(res, MAX_RERANK_RESPONSE_BYTES, () =>
    new RerankError('upstream rerank response body too large', 502));
  let body: { results?: { index?: unknown; relevance_score?: unknown; document?: unknown }[] };
  try {
    body = JSON.parse(text) as typeof body;
  } catch {
    throw new RerankError(`${cand.platform} returned a non-JSON rerank response`, 502);
  }
  if (!Array.isArray(body.results)) throw new RerankError('upstream returned malformed rerank results', 502);
  // Validate every hit instead of trusting the relay (#1073): the index must be
  // an in-range integer and the score a finite number, one row per document,
  // and a caller that asked for `top_n` gets at most that many hits.
  // The document text always comes from the caller's own `documents` array
  // (as in the MegaNova branch): a relay that echoes different text under a
  // valid index must not be able to substitute content the client never sent
  // (#1138), so the upstream `document` field is ignored entirely.
  // Collect every valid hit first (a relay may repeat an index or return them
  // out of relevance order) keeping the best score per document, then sort by
  // score before truncating — otherwise a high-scoring hit after position
  // `topN` would be dropped in favour of a lower one.
  const byIndex = new Map<number, RerankResult['results'][number]>();
  for (const r of body.results) {
    const index = r?.index;
    const score = r?.relevance_score;
    if (typeof index !== 'number' || !Number.isInteger(index)) continue;
    if (index < 0 || index >= documents.length) continue;
    if (typeof score !== 'number' || !Number.isFinite(score)) continue;
    const prev = byIndex.get(index);
    if (prev && prev.relevanceScore >= score) continue;
    byIndex.set(index, {
      index,
      relevanceScore: score,
      document: documents[index]!,
    });
  }
  // Array#sort is stable, so equal scores keep upstream order.
  const results = [...byIndex.values()]
    .sort((a, b) => b.relevanceScore - a.relevanceScore)
    .slice(0, topN);
  // An upstream answer with no valid hit serves nobody — treat it as a
  // malformed response so the chain moves on to the next provider.
  if (results.length === 0) throw new RerankError('upstream returned no valid rerank hits', 502);
  return { modelId, results };
}

function coolDown(cand: RerankCandidate, modelId: string, e: RerankError): void {
  if (e.status === 401 || e.status === 403) {
    setCooldown(cand.platform, modelId, cand.id, BAD_KEY_COOLDOWN_MS);
  } else if (e.status === 402 || e.status === 432 || e.status === 433) {
    setCooldown(cand.platform, modelId, cand.id, NO_CREDIT_COOLDOWN_MS, 'credit');
  } else if (e.status === 429) {
    setCooldown(cand.platform, modelId, cand.id, e.retryAfterMs ?? RATE_LIMIT_COOLDOWN_MS);
  }
}

function rerankLimits(platform: string, modelId: string) {
  const row = getDb().prepare(
    'SELECT rpm_limit, rpd_limit, tpm_limit, tpd_limit FROM models WHERE platform = ? AND model_id = ? LIMIT 1',
  ).get(platform, modelId) as {
    rpm_limit: number | null; rpd_limit: number | null; tpm_limit: number | null; tpd_limit: number | null;
  } | undefined;
  return {
    rpm: row?.rpm_limit ?? null,
    rpd: row?.rpd_limit ?? null,
    tpm: row?.tpm_limit ?? null,
    tpd: row?.tpd_limit ?? null,
  };
}

export async function runRerank(model: string | undefined, query: string, documents: string[],
  topN?: number, signal?: AbortSignal): Promise<RerankResult> {
  if (documents.length > MAX_DOCUMENTS) {
    throw new RerankError(`Too many documents: ${documents.length} (max ${MAX_DOCUMENTS})`, 400);
  }
  // Per-key model scope (#657), the same wall the chat router and search key
  // pools honour: a relay key scoped to a model group must never be picked to
  // serve a model outside its list. Filter up front so a pool where every key
  // is scoped out reports "no capable key configured" (503) instead of
  // pretending the providers were tried and failed (502).
  const chain = candidates(model).filter(c => scopeAllows(c.scope, effectiveModel(c, model)));
  if (chain.length === 0) {
    throw new RerankError(model === megaRankId ? 'MegaNova reranker is unavailable in this catalog or has no usable key.' : 'No rerank-capable key configured. Add a Cohere key or a custom rerank endpoint.', 503);
  }
  const n = topN ?? documents.length;
  // Rough token estimate (query + documents, ~4 chars/token), the heuristic
  // embeddings log when upstream reports no usage. It sizes both the request
  // row and the monthly-budget admission check: rerank spends real provider
  // quota, so a key at its monthly cap (#1158) must not serve one.
  const estTokens = Math.ceil((query.length + documents.reduce((s, d) => s + d.length, 0)) / 4);

  let budgetBlocked = false;
  let lastError: RerankError | null = null;
  let coolingDown = false;
  let windowBlocked = false;
  let attempted = 0;
  for (const cand of chain) {
    throwIfClientGone(signal);
    const modelId = effectiveModel(cand, model);
    if (isOnCooldown(cand.platform, modelId, cand.id)) { coolingDown = true; continue; }
    // Provider-account windows are shared with every other surface on the same
    // key; per-model windows use the optional catalog row when one exists.
    const limits = rerankLimits(cand.platform, modelId);
    if (!canUseProvider(cand.platform, cand.id)
      || !canUseProviderMinute(cand.platform, cand.id)
      || !canUseProviderTokens(cand.platform, cand.id, modelId, estTokens)
      || !canMakeRequest(cand.platform, modelId, cand.id, limits)
      || !canUseTokens(cand.platform, modelId, cand.id, estTokens, limits)) {
      windowBlocked = true;
      continue;
    }
    // Check-and-reserve (the search/embeddings semantics): an in-flight rerank
    // holds its estimate so two concurrent reranks can't both pass the gate on
    // a nearly-spent cap. Released the moment the attempt settles.
    const reservation = reserveMonthlyBudget(cand.id, estTokens);
    if (!reservation.allowed) { budgetBlocked = true; continue; }
    attempted++;
    const leaseId = acquireLease(cand.platform, modelId, cand.id, estTokens);
    const started = Date.now();
    try {
      const out = await withKeyProxy(cand.proxyUrl, () => callProvider(cand, model, query, documents, n, signal));
      // A served rerank is evidence the key works, the same as a served chat
      // request (#1493) or a served search (#1612). Rerank candidates come
      // from the same 'healthy'/'unknown' pool, so a key that only ever
      // serves reranks had no success signal to lift it out of 'error'.
      recordRequest(cand.platform, modelId, cand.id);
      recordTokens(cand.platform, modelId, cand.id, estTokens);
      markKeyHealthyFromRequest(cand.id);
      logRerankRequest(cand, cand.id, out.modelId, 'success', estTokens, Date.now() - started, null);
      return { platform: cand.platform, modelId: out.modelId, results: out.results };
    } catch (err: any) {
      throwIfClientGone(signal);
      lastError = err instanceof RerankError ? err : new RerankError(String(err?.message ?? err), 502);
      coolDown(cand, modelId, lastError);
      logRerankRequest(cand, cand.id, modelId, 'error', 0, Date.now() - started, sanitizeProviderErrorMessage(lastError.message).slice(0, 300));
    } finally {
      releaseLease(leaseId);
      reservation.release();
    }
  }
  if (budgetBlocked && chain.every(c => !checkMonthlyBudget(c.id, estTokens).allowed)) {
    throw new RerankError('All rerank keys are at their monthly budget.', 429, 'quota_exceeded');
  }
  if (attempted === 0 && !lastError && coolingDown) {
    throw new RerankError('Provider keys are cooling down.', 429);
  }
  if (attempted === 0 && !lastError && windowBlocked) {
    throw new RerankError('All rerank keys are rate-limited by provider windows.', 429, 'rate_limit_exceeded');
  }
  throw new RerankError(
    `All rerank providers failed${lastError ? ` (last: ${lastError.message.slice(0, 160)})` : ''}.`,
    lastError?.status === 429 ? 429 : 502,
    lastError?.code,
    lastError?.status === 429 ? lastError?.retryAfterMs : undefined,
  );
}

/** Whole seconds the client should wait before retrying: the upstream back-off
 *  when the chain was rate limited, else the monthly-budget reset. */
export function rerankRetryAfterSec(err: RerankError): number | undefined {
  if (err.retryAfterMs !== undefined) return Math.ceil(err.retryAfterMs / 1000);
  if (err.code === 'quota_exceeded') return secondsUntilNextMonth();
  return undefined;
}
