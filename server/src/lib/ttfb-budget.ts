import { getDb, type Db } from '../db/index.js';
import { endpointScopeForBaseUrl } from './endpoint-scope.js';

const DEFAULT_BUFFER_MS = 10_000;
const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_HALF_LIFE_MS = 2 * 24 * 60 * 60 * 1000;
const CACHE_TTL_MS = 60_000;
// One lucky 90s success must not triple an endpoint's patience: below this
// many in-window successes the history is an anecdote, not a distribution.
const DEFAULT_MIN_SAMPLES = 5;
// Logged TTFB runs from request start, so it includes the hops that failed
// before the endpoint was reached. A widened budget admits later successes,
// which log a larger TTFB, which widens the budget again — without a ceiling
// the allowance ratchets up by one buffer per refresh. Cap it at a multiple of
// the operator's base budget, which stays the declared unit of patience.
const MAX_BUDGET_MULTIPLIER = 3;
// The buffer is absolute, so against a small operator budget (say 6s) it would
// hand a 200ms endpoint 10s of patience. Only an endpoint whose P95 is itself a
// large share of the base counts as slow; with the 45s default this changes
// nothing, because a P95 under 22.5s plus the buffer already fits the base.
const SLOW_P95_BASE_FRACTION = 0.5;
// #133: bound a refresh to the most recent successes per endpoint instead of
// loading the whole configurable window. The exponential decay already makes
// older history weigh less, and the cap keeps the synchronous scan in the
// request path O(N) per endpoint even on a busy gateway.
export const MAX_TTFB_SAMPLES_PER_ENDPOINT = 5_000;

export interface EndpointTtfbStats {
  p50Ms: number;
  p95Ms: number;
  sampleCount: number;
  weightedSamples: number;
}

interface Config {
  bufferMs: number;
  windowMs: number;
  halfLifeMs: number;
  minSamples: number;
}

interface Sample {
  ttfbMs: number;
  weight: number;
}

let cache: {
  db: Db;
  time: number;
  windowMs: number;
  halfLifeMs: number;
  stats: Map<string, EndpointTtfbStats | null>;
} | undefined;

interface RequestRow {
  ttfb_ms: number;
  created_at: string;
}

/** Clear the derived cache; the request log remains the source of truth. */
export function invalidateTtfbBudgetCache(): void {
  cache = undefined;
}

function readConfig(db: Db): Config {
  const rows = db.prepare(`
    SELECT key, value FROM settings
    WHERE key IN ('slow_endpoint_buffer_ms', 'ttfb_budget_window_ms', 'ttfb_budget_half_life_ms', 'ttfb_budget_min_samples')
  `).all() as { key: string; value: string }[];
  const settings = new Map(rows.map(row => [row.key, row.value]));
  const duration = (key: string, fallback: number, allowZero = false): number => {
    for (const raw of [settings.get(key), process.env[key.toUpperCase()]]) {
      if (raw === undefined || raw.trim() === '') continue;
      const value = Number(raw);
      if (Number.isFinite(value) && (allowZero ? value >= 0 : value > 0)) return value;
    }
    return fallback;
  };
  return {
    bufferMs: duration('slow_endpoint_buffer_ms', DEFAULT_BUFFER_MS, true),
    windowMs: duration('ttfb_budget_window_ms', DEFAULT_WINDOW_MS),
    halfLifeMs: duration('ttfb_budget_half_life_ms', DEFAULT_HALF_LIFE_MS),
    minSamples: duration('ttfb_budget_min_samples', DEFAULT_MIN_SAMPLES),
  };
}

function endpointKey(platform: string, endpointScope: string): string {
  // Catalog platforms have one endpoint identity, while custom relays share a
  // platform and must never inherit each other's latency history.
  return JSON.stringify([platform, platform === 'custom' ? endpointScopeForBaseUrl(endpointScope) : '']);
}

function timestampMs(raw: string): number {
  // SQLite's datetime('now') has no suffix but is UTC. Date.parse would treat
  // it as local time; ISO values may already carry Z or an explicit offset.
  const iso = raw.trim().replace(' ', 'T');
  return Date.parse(/(?:Z|[+-]\d{2}:?\d{2})$/i.test(iso) ? iso : `${iso}Z`);
}

function percentile(samples: Sample[], totalWeight: number, quantile: number): number {
  const target = totalWeight * quantile;
  let cumulative = 0;
  for (const sample of samples) {
    cumulative += sample.weight;
    if (cumulative >= target) return sample.ttfbMs;
  }
  return samples[samples.length - 1].ttfbMs;
}

function requestLowerBound(now: number, windowMs: number): string {
  // Keep the created_at range index usable despite SQLite/ISO timestamp
  // formats. Read one extra UTC day for offset-bearing ISO timestamps, then
  // enforce the precise sliding window after parsing all timestamps as UTC.
  const earliest = new Date(now - windowMs - 24 * 60 * 60 * 1000);
  return Number.isFinite(earliest.getTime()) ? earliest.toISOString().slice(0, 10) : '';
}

function recentPlatformRows(db: Db, platform: string, since: string): RequestRow[] {
  return db.prepare(`
    SELECT ttfb_ms, created_at
    FROM requests
    WHERE platform = ? AND status = 'success' AND ttfb_ms IS NOT NULL AND created_at >= ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(platform, since, MAX_TTFB_SAMPLES_PER_ENDPOINT) as RequestRow[];
}

function recentCustomKeyRows(db: Db, keyId: number | null, since: string): RequestRow[] {
  const keyFilter = keyId === null ? 'key_id IS NULL' : 'key_id = ?';
  const params: (string | number)[] = keyId === null
    ? [since, MAX_TTFB_SAMPLES_PER_ENDPOINT]
    : [keyId, since, MAX_TTFB_SAMPLES_PER_ENDPOINT];
  return db.prepare(`
    SELECT ttfb_ms, created_at
    FROM requests
    WHERE platform = 'custom' AND ${keyFilter}
      AND status = 'success' AND ttfb_ms IS NOT NULL AND created_at >= ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(...params) as RequestRow[];
}

function recentOrphanCustomRows(db: Db, since: string): RequestRow[] {
  // Rows whose key was deleted (or never belonged to a custom endpoint) are
  // the legacy unscoped endpoint, matching the old LEFT JOIN's NULL base_url.
  return db.prepare(`
    SELECT ttfb_ms, created_at
    FROM requests
    WHERE platform = 'custom' AND key_id IS NOT NULL
      AND key_id NOT IN (SELECT id FROM api_keys WHERE platform = 'custom')
      AND status = 'success' AND ttfb_ms IS NOT NULL AND created_at >= ?
    ORDER BY created_at DESC
    LIMIT ?
  `).all(since, MAX_TTFB_SAMPLES_PER_ENDPOINT) as RequestRow[];
}

function recentRowsForEndpoint(
  db: Db,
  config: Config,
  now: number,
  platform: string,
  endpointScope: string,
): RequestRow[] {
  const since = requestLowerBound(now, config.windowMs);
  if (platform !== 'custom') return recentPlatformRows(db, platform, since);

  const scope = endpointScopeForBaseUrl(endpointScope);
  const customKeys = db.prepare("SELECT id, base_url FROM api_keys WHERE platform = 'custom'")
    .all() as { id: number; base_url: string | null }[];
  const pooledKeyIds = customKeys
    .filter(key => endpointScopeForBaseUrl(key.base_url) === scope)
    .map(key => key.id);

  const rows: RequestRow[] = [];
  for (const keyId of pooledKeyIds) rows.push(...recentCustomKeyRows(db, keyId, since));
  if (scope === '') {
    rows.push(...recentCustomKeyRows(db, null, since));
    rows.push(...recentOrphanCustomRows(db, since));
  }
  if (rows.length <= MAX_TTFB_SAMPLES_PER_ENDPOINT) return rows;

  // Pooled keys (and the unscoped orphan bucket) each return their own cap.
  // Merge them and keep the endpoint's most recent cap overall.
  rows.sort((a, b) => {
    const at = typeof a.created_at === 'string' ? timestampMs(a.created_at) : Number.NaN;
    const bt = typeof b.created_at === 'string' ? timestampMs(b.created_at) : Number.NaN;
    const av = Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
    const bv = Number.isFinite(bt) ? bt : Number.NEGATIVE_INFINITY;
    return bv - av;
  });
  return rows.slice(0, MAX_TTFB_SAMPLES_PER_ENDPOINT);
}

function computeEndpointStats(
  db: Db,
  config: Config,
  now: number,
  platform: string,
  endpointScope: string,
): EndpointTtfbStats | null {
  const samples: Sample[] = [];
  for (const row of recentRowsForEndpoint(db, config, now, platform, endpointScope)) {
    if (typeof row.ttfb_ms !== 'number' || !Number.isFinite(row.ttfb_ms) || row.ttfb_ms < 0
      || typeof row.created_at !== 'string') continue;
    const age = now - timestampMs(row.created_at);
    if (!Number.isFinite(age) || age < 0 || age > config.windowMs) continue;
    const weight = Math.pow(0.5, age / config.halfLifeMs);
    if (!(weight > 0)) continue;
    samples.push({ ttfbMs: row.ttfb_ms, weight });
  }
  if (samples.length === 0) return null;
  samples.sort((a, b) => a.ttfbMs - b.ttfbMs);
  const weightedSamples = samples.reduce((total, sample) => total + sample.weight, 0);
  return {
    p50Ms: percentile(samples, weightedSamples, 0.5),
    p95Ms: percentile(samples, weightedSamples, 0.95),
    sampleCount: samples.length,
    weightedSamples,
  };
}

function statsFor(
  db: Db,
  config: Config,
  now: number,
  platform: string,
  endpointScope: string,
): EndpointTtfbStats | null {
  if (!cache || cache.db !== db || cache.windowMs !== config.windowMs || cache.halfLifeMs !== config.halfLifeMs
    || now < cache.time || now - cache.time >= CACHE_TTL_MS) {
    cache = { db, time: now, windowMs: config.windowMs, halfLifeMs: config.halfLifeMs, stats: new Map() };
  }
  const key = endpointKey(platform, endpointScope);
  if (cache.stats.has(key)) return cache.stats.get(key) ?? null;
  const stats = computeEndpointStats(db, config, cache.time, platform, endpointScope);
  cache.stats.set(key, stats);
  return stats;
}

/** Decay-weighted nearest-rank percentiles of successful endpoint TTFB. */
export function getEndpointTtfbStats(
  platform: string,
  endpointScope = '',
  now = Date.now(),
): EndpointTtfbStats | null {
  if (!Number.isFinite(now)) return null;
  try {
    const db = getDb();
    const stats = statsFor(db, readConfig(db), now, platform, endpointScope);
    return stats ? { ...stats } : null;
  } catch {
    invalidateTtfbBudgetCache();
    return null;
  }
}

/** Give historically slow endpoints their P95 TTFB plus a safety buffer. */
export function getEndpointTimeBudgetMs(
  baseBudgetMs: number,
  platform: string,
  endpointScope = '',
  now = Date.now(),
): number {
  if (!Number.isFinite(baseBudgetMs) || baseBudgetMs <= 0 || !Number.isFinite(now)
    || process.env.TTFB_BUDGET_DISABLED?.trim() === '1') return baseBudgetMs;
  try {
    const db = getDb();
    const config = readConfig(db);
    const stats = statsFor(db, config, now, platform, endpointScope);
    if (!stats || stats.p95Ms <= 0 || stats.sampleCount < config.minSamples
      || stats.p95Ms < baseBudgetMs * SLOW_P95_BASE_FRACTION) return baseBudgetMs;
    const adaptiveBudget = stats.p95Ms + config.bufferMs;
    if (!Number.isFinite(adaptiveBudget)) return baseBudgetMs;
    return Math.max(baseBudgetMs, Math.min(adaptiveBudget, baseBudgetMs * MAX_BUDGET_MULTIPLIER));
  } catch {
    // Missing/locked DB or a bad log must not break the proxy hot path.
    invalidateTtfbBudgetCache();
    return baseBudgetMs;
  }
}
