/**
 * Ranking ingestion — fetch clients for the benchmark sources that feed
 * `src/ranking.ts` (the pure aggregate; this file never touches it).
 *
 * Sources, versions, endpoints — verified against the providers' own public
 * docs 2026-11-08 (see README "Ranking" section for links):
 *
 *  - Artificial Analysis, Intelligence Index v5 (current v5.0.1):
 *      GET https://artificialanalysis.ai/api/v2/language/models/free
 *      Auth: `x-api-key: <key>` (LIBREPOOL_RANKING_AA_KEY).
 *      Free tier: 100 requests per fixed 24-hour window starting at the
 *      first request; 401 = bad key, 403 = tier does not cover the endpoint,
 *      429 carries `Retry-After`. Response envelope: `{ tier,
 *      intelligence_index_version, pagination: { page, page_size,
 *      total_pages, has_more }, data: [...] }`, each row carrying `id`,
 *      `name`, `slug` and `evaluations` (headline indices incl. the
 *      Intelligence Index). The non-free list endpoint
 *      `/api/v2/language/models` is Pro+ only — the free key MUST use the
 *      `/free` sibling. Full docs: https://artificialanalysis.ai/data-api/docs
 *      and https://artificialanalysis.ai/data-api/docs/reference
 *    CAVEAT (unverified from public docs): the reference page lists the
 *    `evaluations` object but its text extraction does not expose the exact
 *    sub-field name for the Intelligence Index score. The parser therefore
 *    accepts `evaluations.artificial_analysis_intelligence_index` as a
 *    number OR as `{ value | score }`, plus a top-level field of the same
 *    name, and counts rows with no parseable score as unscored (never 0).
 *    Confirm the field name against the first live response (the CLI
 *    reports unscored rows); if AA renames it, fix the parser here.
 *    AA Free data is for internal use only — scores are folded into
 *    intelligenceRank and NEVER redistributed (see ranking.ts hard rule).
 *    PERFORMANCE_V3 (2026-12-10): AA emailed 2026-11-10 that the
 *    performance fields on language-model/provider endpoints stop
 *    returning data on 2026-12-10, replaced by performance_v3 (new
 *    methodology v3.0.0, 2026-11-03: multi-turn agentic workloads,
 *    headline output speed averaged over 5 days). This parser never
 *    reads performance fields — only the Intelligence Index above — so
 *    the migration should not affect ranking ingestion. The regression
 *    test "AA: performance_v3 rows still parse" pins that: a row
 *    carrying performance_v3 (or an emptied performance object) still
 *    yields its Intelligence Index score. If AA ever moves the
 *    Intelligence Index itself, that is a separate change and the
 *    version-mismatch guard above will refuse to merge.
 *
 *  - BenchLM, BenchAlign Overall (live methodology string recorded in the
 *    result version, e.g. bench-align-v6.0-2026-11-19 — not pinned):
 *      GET https://data.benchlm.ai/v1/rankings/current?surface=overall
 *      Auth: `Authorization: Bearer <key>` (LIBREPOOL_RANKING_BENCHLM_KEY).
 *      Free tier: 250 reads/month, 30 req/min, current data + 30 days
 *      history. Docs: https://benchlm.ai/data/access (example in the docs
 *      uses `?surface=coding`; the query table lists Overall, Agentic,
 *      Coding and Knowledge surfaces — `surface=overall` is the Overall
 *      lane and is the value this code uses, but it is NOT verbatim in the
 *      docs, so if the API rejects it, try `surface=coding` first and
 *      check the docs). BenchLM outputs are CC BY-NC 4.0 (website dataset
 *      and Data-service outputs); paid plans cover queries/internal
 *      analysis only, not commercial display/redistribution — same
 *      internal-use-only handling as AA.
 *    CAVEAT (unverified from public docs): the docs describe the ranking
 *    rows ("final scores, published ranks, evidence labels, scoring date,
 *    methodology version") but publish no REST response schema. The parser
 *    therefore accepts several envelope/row shapes (see
 *    parseBenchlmResponse) and counts unparseable rows as unscored.
 *
 *  - LLM Stats TrueSkill rankings (replaces LiveBench, which has no API):
 *      GET https://api.llm-stats.com/stats/v1/rankings?category=<c>&limit=50
 *      Auth: `Authorization: Bearer <key>` (LIBREPOOL_RANKING_LLMSTATS_KEY
 *      or LLM_STATS_API_KEY). One request per category in
 *      LLMSTATS_CATEGORIES; a model's score is the mean of its
 *      conservative_rating over the categories where it ranks top-50
 *      (see parseLlmStatsRankings for why not /v1/models top_scores).
 *      Community quota: 250 successful data responses/day per org,
 *      50/min burst — this job spends 7. Scores are folded into
 *      intelligenceRank and NEVER redistributed (see ranking.ts).
 *
 * Model-id matching: exact hand-map entries (`catalog/data/ranking-
 * model-map.json`, source-model-id → `platform:modelId`, one source row
 * may map to several rows) are tried first, then a deterministic
 * canonical-slug index built from the seed (buildCanonicalModelMap /
 * canonicalize, also ported from freellmapi). No fuzzy/substring matching
 * — an unmatched source row leaves its catalog models Unranked, never 0.
 *
 * Budgets: AA /free and BenchLM rankings are paginated in full (AA page
 * loop; BenchLM limit=100 offset loop on pagination.nextOffset), one
 * budget unit per request, stopping with a partial flag if quota runs
 * dry mid-pagination. Usage counters persist in
 * `catalog/data/catalog.ranking-budget.json`, which IS git-ignored via the
 * `catalog/data/catalog.*.json` rule in .gitignore (verified with
 * `git check-ignore`). Raw source snapshots are cached the same way
 * (`catalog.ranking-cache-<source>.json`, also git-ignored) with their
 * fetch date as `sourceDate`. Never put a real API key in code, config, or
 * a report; keys come from the environment only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { writeTextFileAtomic } from './atomic-write.ts';
import {
  MAX_RANKING_ERROR_BODY_BYTES,
  MAX_RANKING_RESPONSE_BYTES,
  readCappedJson,
  readCappedTextPrefix,
} from './capped-body.ts';
import type { BenchmarkInputs, SeedCatalog } from './types.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CATALOG_ROOT = path.resolve(__dirname, '..');

/** Default on-disk paths (all under catalog/, resolved from this file so
 *  they work regardless of the caller's working directory). */
export function defaultPaths(): {
  map: string;
  budget: string;
  cacheAa: string;
  cacheBenchlm: string;
  cacheLlmstats: string;
} {
  return {
    map: path.join(CATALOG_ROOT, 'data', 'ranking-model-map.json'),
    budget: path.join(CATALOG_ROOT, 'data', 'catalog.ranking-budget.json'),
    cacheAa: path.join(CATALOG_ROOT, 'data', 'catalog.ranking-cache-aa.json'),
    cacheBenchlm: path.join(
      CATALOG_ROOT,
      'data',
      'catalog.ranking-cache-benchlm.json',
    ),
    cacheLlmstats: path.join(
      CATALOG_ROOT,
      'data',
      'catalog.ranking-cache-llmstats.json',
    ),
  };
}

// ---------------------------------------------------------------------------
// Endpoints, versions, budgets
// ---------------------------------------------------------------------------

export const AA_BASE_URL = 'https://artificialanalysis.ai';
export const AA_MODELS_FREE_PATH = '/api/v2/language/models/free';
export const AA_EXPECTED_INTELLIGENCE_INDEX_MAJOR = 5;
export const AA_DAILY_LIMIT = 100;
export const AA_WINDOW_MS = 24 * 60 * 60 * 1000;
/** Absolute page ceiling for one AA /free refresh (T46 / #84): a broken or
 *  hostile upstream that always reports has_more stops here as partial. */
export const AA_MAX_PAGES = 50;

export const BENCHLM_BASE_URL = 'https://data.benchlm.ai';
export const BENCHLM_RANKINGS_PATH = '/v1/rankings/current';
export const BENCHLM_DEFAULT_SURFACE = 'overall';
export const BENCHLM_DEFAULT_LIMIT = 100; // live-proven ceiling (freellmapi gen-intelligence); page with offset

/**
 * BenchLM Free-tier window, parsed from its 403 body
 * (`{code:"data_pro_required", rowsPerRead:25, rowWindow:100, total:221}` —
 * verified live 2026-12-13 with BENCH_LM_API_KEY): Free serves only the
 * first `rowWindow` rows, `rowsPerRead` per request. Returns null when the
 * error is not that shape. The fetcher retries at that page size, capped
 * at the window — the top-100 ranked rows, which are the models that
 * matter for the intelligence aggregate.
 */
export function benchlmFreeWindow(
  message: string,
): { limit: number; maxRows: number } | null {
  const limit = /"rowsPerRead":(\d+)/.exec(message)?.[1];
  const maxRows = /"rowWindow":(\d+)/.exec(message)?.[1];
  if (!limit || !maxRows) return null;
  const l = Number(limit);
  const m = Number(maxRows);
  return Number.isFinite(l) && Number.isFinite(m) && l > 0 && m > 0
    ? { limit: l, maxRows: m }
    : null;
}
export const BENCHLM_MONTHLY_LIMIT = 250;

export const LLMSTATS_BASE_URL = 'https://api.llm-stats.com';
export const LLMSTATS_RANKINGS_PATH = '/stats/v1/rankings';
/** Categories whose TrueSkill conservative_ratings are averaged per model. */
export const LLMSTATS_CATEGORIES = [
  'general',
  'reasoning',
  'code',
  'math',
  'knowledge',
  'science',
  'agents',
] as const;

/**
 * Load KEY=VALUE pairs from each existing env file, in order; earlier files
 * win per key and the passed-in env (shell) always wins. Both files are
 * read — catalog/.env and the repo-root .env hold different keys.
 */
export function applyEnvFiles(
  paths: string[],
  env: Record<string, string | undefined> = process.env,
): void {
  for (const envPath of paths) {
    if (!fs.existsSync(envPath)) continue;
    for (const [name, value] of Object.entries(
      parseEnv(fs.readFileSync(envPath, 'utf8')),
    )) {
      // Empty values never shadow: an empty KEY= placeholder in the first
      // file must not block the real value in the second (or shell "").
      if (name && value && !env[name]) env[name] = value;
    }
  }
}

export const ENV_AA_KEY = 'LIBREPOOL_RANKING_AA_KEY';
export const ENV_AA_KEY_ALIAS = 'ARTIFICIAL_INTELLIGENCE_API_KEY'; // accepted alias (key lives in repo-root .env)
export const ENV_BENCHLM_KEY = 'LIBREPOOL_RANKING_BENCHLM_KEY';
export const ENV_BENCHLM_KEY_ALIAS = 'BENCH_LM_API_KEY'; // accepted alias (key lives in repo-root .env)
export const ENV_LLMSTATS_KEY = 'LIBREPOOL_RANKING_LLMSTATS_KEY';
export const ENV_LLM_STATS_API_KEY = 'LLM_STATS_API_KEY'; // accepted alias (key lives in repo-root .env)

export type RankingSource = 'aa' | 'benchlm' | 'llmstats';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export type FetchErrorCode =
  | 'missing_key'
  | 'budget_exhausted'
  | 'unauthorized'
  | 'forbidden'
  | 'rate_limited'
  | 'http_error'
  | 'network_error'
  | 'malformed_payload'
  | 'version_mismatch';

export class RankingFetchError extends Error {
  readonly code: FetchErrorCode;
  readonly source: RankingSource;
  readonly status?: number;
  readonly retryAfterSeconds?: number;

  constructor(
    source: RankingSource,
    code: FetchErrorCode,
    message: string,
    opts: { status?: number; retryAfterSeconds?: number } = {},
  ) {
    super(message);
    this.name = 'RankingFetchError';
    this.source = source;
    this.code = code;
    this.status = opts.status;
    this.retryAfterSeconds = opts.retryAfterSeconds;
  }
}

// ---------------------------------------------------------------------------
// Model map
// ---------------------------------------------------------------------------

/** Source-model-id (AA slug or display name, BenchLM canonical name,
 *  LLM Stats published model name) → catalog model key(s)
 *  (`platform:modelId`). A value may be a single key or an array: several
 *  catalog rows can serve the same base model. */
export interface ModelMap {
  version?: string;
  notes?: string[];
  aa: Record<string, string | string[]>;
  benchlm: Record<string, string | string[]>;
  llmstats: Record<string, string | string[]>;
}

export function loadModelMap(mapPath: string): ModelMap {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(mapPath, 'utf8')) as unknown;
  } catch (err) {
    throw new Error(
      `cannot read ranking model map at ${mapPath}: ${(err as Error).message}`,
    );
  }
  if (!parsed || typeof parsed !== 'object')
    throw new Error(`ranking model map at ${mapPath} is not an object`);
  const raw = parsed as Record<string, unknown>;
  const map: ModelMap = { aa: {}, benchlm: {}, llmstats: {} };
  if (typeof raw.version === 'string') map.version = raw.version;
  if (Array.isArray(raw.notes))
    map.notes = raw.notes.filter((n): n is string => typeof n === 'string');
  for (const source of ['aa', 'benchlm', 'llmstats'] as const) {
    const section = raw[source];
    if (section === undefined) continue;
    if (!section || typeof section !== 'object' || Array.isArray(section)) {
      throw new Error(
        `ranking model map at ${mapPath}: "${source}" must be an object`,
      );
    }
    for (const [key, value] of Object.entries(
      section as Record<string, unknown>,
    )) {
      const targets = Array.isArray(value) ? value : [value];
      for (const t of targets) {
        if (typeof t !== 'string' || !t.includes(':')) {
          throw new Error(
            `ranking model map at ${mapPath}: "${source}"."${key}" must map to catalog key(s) like "platform:modelId", got ${JSON.stringify(t)}`,
          );
        }
      }
      map[source][key] = Array.isArray(value)
        ? (value as string[])
        : (value as string);
    }
  }
  return map;
}

/**
 * Canonical join key — ported from freellmapi's gen-intelligence.mjs (live-
 * proven against all three sources): lowercase, dashes, no org prefix /
 * ":free" / parentheticals; decimal versions normalized (v4.1 ≡ v4-1, but
 * v4 ≠ v4.1); release/date suffixes stripped. Deterministic, never fuzzy.
 */
export function canonicalize(name: unknown): string {
  let s = String(name ?? '')
    .toLowerCase()
    .trim();
  s = s.replace(/(\d)\.(\d)/g, '$1-$2');
  s = s.replace(/^deepseek(?=v\d)/, 'deepseek-');
  s = s.replace(/-\d{4,8}$/, '');
  s = s.replace(/^@[^/]+\//, '');
  s = s.replace(/\(.*?\)/g, ' ');
  s = s.replace(
    /^claude-(\d+)(?:-(\d+))?-(haiku|sonnet|opus|fable)(-?\w*)?$/,
    'claude-$3-$1-$2',
  );
  s = s.replace(/[^a-z0-9]+/g, '-');
  s = s.replace(/-+$/, '');
  s = s.replace(/(?:-|:)(?:free|extended)$/g, '');
  return s;
}

/** Remainder keys that are routing words, not model identities — derived
 *  candidate keys equal to these would mass-assign one source score to
 *  every row whose ID ends in `:free`/`/auto` (204 rows on the real seed). */
const GENERIC_KEYS = new Set(['free', 'auto', 'extended']);

/** Every canonical key a catalog row might answer to in a benchmark index. */
export function candidateKeys(modelId: string, displayName?: string): string[] {
  const keys = new Set<string>();
  const add = (v: string): void => {
    const k = canonicalize(v);
    if (k && !GENERIC_KEYS.has(k)) keys.add(k);
  };
  const addDerived = add;
  add(modelId);
  addDerived(modelId.replace(/^[^/]+\//, ''));
  // `provider:model` prefix strip — only when the colon precedes any slash;
  // otherwise the colon is a variant suffix (`org/model:free`), and stripping
  // the prefix yields the poison key `free`.
  const colon = modelId.indexOf(':');
  const slash = modelId.indexOf('/');
  if (colon > 0 && (slash === -1 || colon < slash))
    addDerived(modelId.slice(colon + 1));
  addDerived(modelId.replace(/:/g, '-'));
  const versionedDeepSeek = modelId.match(
    /^deepseek[-/]?v(\d+)\.(\d+)([-:].+)$/i,
  );
  if (versionedDeepSeek) {
    const [, major, minor, suffix] = versionedDeepSeek;
    add(`deepseek-v${major}-${minor}${suffix}`);
    add(`deepseekv${major}.${minor}${suffix}`);
  }
  if (displayName) {
    add(displayName);
    add(displayName.replace(/\s*\([^)]*\)\s*$/, ''));
  }
  return [...keys].sort();
}

/**
 * Merge the hand-curated exact-match map with a canonical index built from
 * the seed models (every candidate key → every catalog row answering to
 * it). Hand map entries win on exact lookup (resolveModel tries raw ids
 * first); canonical entries are the fallback that makes the three sources
 * join automatically — freellmapi matched 181/422 rows this way.
 */
export function buildCanonicalModelMap(
  fileMap: ModelMap,
  models: Array<{ platform: string; modelId: string; displayName?: string }>,
): ModelMap {
  const merged: ModelMap = { aa: {}, benchlm: {}, llmstats: {} };
  const add = (
    section: Record<string, string | string[]>,
    key: string,
    target: string,
  ): void => {
    const prev = section[key];
    const list = prev === undefined ? [] : Array.isArray(prev) ? prev : [prev];
    if (!list.includes(target)) section[key] = [...list, target];
  };
  for (const m of models) {
    const target = `${m.platform}:${m.modelId}`;
    for (const source of ['aa', 'benchlm', 'llmstats'] as const) {
      for (const k of candidateKeys(m.modelId, m.displayName))
        add(merged[source], k, target);
    }
  }
  for (const source of ['aa', 'benchlm', 'llmstats'] as const) {
    for (const [key, value] of Object.entries(fileMap[source])) {
      const targets = Array.isArray(value) ? value : [value];
      for (const t of targets) add(merged[source], key, t);
      // Also index the hand entry under its canonical form.
      const ck = canonicalize(key);
      if (ck && ck !== key) for (const t of targets) add(merged[source], ck, t);
    }
  }
  return merged;
}

/**
 * Resolution: raw source ids tried in order (exact map keys first — slug,
 * then display name), then the canonical form of each id. No substring or
 * fuzzy matching — canonicalize() is deterministic, so a near-miss that
 * canonicalizes differently stays unmatched (Unranked, never 0).
 */
export function resolveModel(
  map: ModelMap,
  source: RankingSource,
  sourceIds: string[],
): string[] {
  const section = map[source];
  for (const id of sourceIds) {
    if (typeof id !== 'string' || id.length === 0) continue;
    const hit = section[id];
    if (hit === undefined) continue;
    return Array.isArray(hit) ? [...hit] : [hit];
  }
  for (const id of sourceIds) {
    if (typeof id !== 'string' || id.length === 0) continue;
    const ck = canonicalize(id);
    if (!ck || ck === id) continue;
    const hit = section[ck];
    if (hit === undefined) continue;
    return Array.isArray(hit) ? [...hit] : [hit];
  }
  return [];
}

/** Map targets that do not exist in the seed catalog (stale map entries).
 *  Returns the unknown `platform:modelId` keys. */
export function validateModelMapTargets(
  map: ModelMap,
  catalogKeys: Set<string>,
): string[] {
  const unknown = new Set<string>();
  for (const source of ['aa', 'benchlm', 'llmstats'] as const) {
    for (const value of Object.values(map[source])) {
      for (const target of Array.isArray(value) ? value : [value]) {
        if (!catalogKeys.has(target)) unknown.add(target);
      }
    }
  }
  return [...unknown].sort();
}

// ---------------------------------------------------------------------------
// Budgets (persisted usage counters)
// ---------------------------------------------------------------------------

export interface BudgetState {
  version: 1;
  updatedAt: string;
  aa: { used: number; windowStartMs: number | null };
  benchlm: { used: number; month: string | null };
  /** Last `X-RateLimit-Remaining` seen from each provider, if any (advisory
   *  only — local counters are what enforce the budget). */
  serverRemaining?: Partial<Record<RankingSource, number>>;
}

export function emptyBudget(nowMs: number = Date.now()): BudgetState {
  return {
    version: 1,
    updatedAt: new Date(nowMs).toISOString(),
    aa: { used: 0, windowStartMs: null },
    benchlm: { used: 0, month: null },
  };
}

export function loadBudget(
  budgetPath: string,
  nowMs: number = Date.now(),
): BudgetState {
  if (!fs.existsSync(budgetPath)) return emptyBudget(nowMs);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(budgetPath, 'utf8')) as unknown;
  } catch {
    // Corrupt budget file: fail closed by treating it as empty BUT keep the
    // file — the caller overwrites it on the next record. Never silently
    // grant quota on a file we could not read, so surface it loudly.
    throw new Error(
      `ranking budget file at ${budgetPath} is not valid JSON — fix or delete it before fetching`,
    );
  }
  if (!parsed || typeof parsed !== 'object')
    throw new Error(`ranking budget file at ${budgetPath} is not an object`);
  const raw = parsed as Partial<BudgetState>;
  const state = emptyBudget(nowMs);
  if (raw.aa && typeof raw.aa.used === 'number') state.aa.used = raw.aa.used;
  if (raw.aa && typeof raw.aa.windowStartMs === 'number')
    state.aa.windowStartMs = raw.aa.windowStartMs;
  if (raw.benchlm && typeof raw.benchlm.used === 'number')
    state.benchlm.used = raw.benchlm.used;
  if (raw.benchlm && typeof raw.benchlm.month === 'string')
    state.benchlm.month = raw.benchlm.month;
  if (raw.serverRemaining && typeof raw.serverRemaining === 'object')
    state.serverRemaining = raw.serverRemaining;
  return state;
}

export function saveBudget(budgetPath: string, state: BudgetState): void {
  const toWrite: BudgetState = {
    ...state,
    updatedAt: new Date().toISOString(),
  };
  writeTextFileAtomic(budgetPath, JSON.stringify(toWrite, null, 2) + '\n');
}

function utcMonth(nowMs: number): string {
  const d = new Date(nowMs);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

export interface BudgetStatus {
  allowed: boolean;
  remaining: number;
  limit: number;
  used: number;
  /** When the current window resets (ISO string), for the refusal message. */
  resetsAt: string;
}

/** Rolling-window status. AA: fixed 24h window anchored at the first
 *  request in the window (per AA docs). BenchLM: UTC calendar month. */
export function budgetStatus(
  state: BudgetState,
  source: 'aa' | 'benchlm',
  nowMs: number = Date.now(),
): BudgetStatus {
  if (source === 'aa') {
    const start = state.aa.windowStartMs;
    if (start === null || nowMs - start >= AA_WINDOW_MS) {
      return {
        allowed: true,
        remaining: AA_DAILY_LIMIT,
        limit: AA_DAILY_LIMIT,
        used: 0,
        resetsAt: new Date(nowMs + AA_WINDOW_MS).toISOString(),
      };
    }
    const used = state.aa.used;
    return {
      allowed: used < AA_DAILY_LIMIT,
      remaining: Math.max(0, AA_DAILY_LIMIT - used),
      limit: AA_DAILY_LIMIT,
      used,
      resetsAt: new Date(start + AA_WINDOW_MS).toISOString(),
    };
  }
  const month = utcMonth(nowMs);
  if (state.benchlm.month !== month) {
    return {
      allowed: true,
      remaining: BENCHLM_MONTHLY_LIMIT,
      limit: BENCHLM_MONTHLY_LIMIT,
      used: 0,
      resetsAt: nextMonthStart(nowMs).toISOString(),
    };
  }
  const used = state.benchlm.used;
  return {
    allowed: used < BENCHLM_MONTHLY_LIMIT,
    remaining: Math.max(0, BENCHLM_MONTHLY_LIMIT - used),
    limit: BENCHLM_MONTHLY_LIMIT,
    used,
    resetsAt: nextMonthStart(nowMs).toISOString(),
  };
}

function nextMonthStart(nowMs: number): Date {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1));
}

/** Mutate `state` to record `count` consumed requests. Resets an expired
 *  window first, so a stale counter never blocks a fresh window. */
export function recordUsage(
  state: BudgetState,
  source: 'aa' | 'benchlm',
  nowMs: number = Date.now(),
  count: number = 1,
  serverRemaining?: number,
): BudgetState {
  if (source === 'aa') {
    if (
      state.aa.windowStartMs === null ||
      nowMs - state.aa.windowStartMs >= AA_WINDOW_MS
    ) {
      state.aa = { used: 0, windowStartMs: nowMs };
    }
    state.aa.used += count;
  } else {
    const month = utcMonth(nowMs);
    if (state.benchlm.month !== month) state.benchlm = { used: 0, month };
    state.benchlm.used += count;
  }
  if (serverRemaining !== undefined) {
    state.serverRemaining = {
      ...(state.serverRemaining ?? {}),
      [source]: serverRemaining,
    };
  }
  state.updatedAt = new Date(nowMs).toISOString();
  return state;
}

/** Throw RankingFetchError(budget_exhausted) when the source has no quota
 *  left; otherwise return its status. Call BEFORE any fetch. */
export function checkBudgetOrThrow(
  state: BudgetState,
  source: 'aa' | 'benchlm',
  nowMs: number = Date.now(),
): BudgetStatus {
  const status = budgetStatus(state, source, nowMs);
  if (!status.allowed) {
    const label = source === 'aa' ? 'Artificial Analysis' : 'BenchLM';
    throw new RankingFetchError(
      source,
      'budget_exhausted',
      `${label} budget exhausted: ${status.used}/${status.limit} used; resets ${status.resetsAt}. Refusing to fetch — no request was sent.`,
    );
  }
  return status;
}

// ---------------------------------------------------------------------------
// Fetch plumbing (injectable fetch for tests)
// ---------------------------------------------------------------------------

export interface MinimalResponse {
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type FetchFn = (
  url: string,
  init?: Record<string, unknown>,
) => Promise<MinimalResponse>;

export const DEFAULT_RANKING_FETCH_TIMEOUT_MS = 30_000;

function defaultFetchFn(timeoutMs: number): FetchFn {
  return (async (url: string, init?: Record<string, unknown>) => {
    const signal =
      init?.signal instanceof AbortSignal
        ? init.signal
        : AbortSignal.timeout(timeoutMs);
    const res = await fetch(url, { ...init, signal } as RequestInit);
    return res as unknown as MinimalResponse;
  }) as FetchFn;
}

function parseRetryAfter(res: MinimalResponse): number | undefined {
  const raw =
    res.headers?.get('retry-after') ?? res.headers?.get('Retry-After');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseServerRemaining(res: MinimalResponse): number | undefined {
  const raw =
    res.headers?.get('x-ratelimit-remaining') ??
    res.headers?.get('X-RateLimit-Remaining');
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

async function readErrorBody(res: MinimalResponse): Promise<string> {
  try {
    const text = await readCappedTextPrefix(res, MAX_RANKING_ERROR_BODY_BYTES);
    return text.slice(0, 500);
  } catch {
    return '';
  }
}

function httpErrorFor(
  source: RankingSource,
  status: number,
  body: string,
  retryAfter?: number,
): RankingFetchError {
  if (status === 401) {
    return new RankingFetchError(
      source,
      'unauthorized',
      `${source}: HTTP 401 — bad API key. Check the key in the environment (never in code); no request quota was wasted beyond this one. ${body}`,
      { status },
    );
  }
  if (status === 403) {
    return new RankingFetchError(
      source,
      'forbidden',
      `${source}: HTTP 403 — this key/tier does not cover the endpoint. For AA, the free key must use ${AA_MODELS_FREE_PATH} (the plain list endpoint is Pro+). ${body}`,
      { status },
    );
  }
  if (status === 429) {
    return new RankingFetchError(
      source,
      'rate_limited',
      `${source}: HTTP 429 — provider rate limit hit${retryAfter !== undefined ? `; retry after ${retryAfter}s` : ''}. Back off; the local budget counter already recorded this request. ${body}`,
      { status, retryAfterSeconds: retryAfter },
    );
  }
  return new RankingFetchError(
    source,
    'http_error',
    `${source}: HTTP ${status}. ${body}`,
    { status },
  );
}

// ---------------------------------------------------------------------------
// Parsing — one SourceResult per source per run
// ---------------------------------------------------------------------------

export interface SourceResult {
  source: RankingSource;
  /** ISO timestamp the snapshot was fetched (becomes `sourceDate`). */
  fetchedAt: string;
  /** Source version string, e.g. "aa-v5", "benchlm-v5.8", "llmstats-2.0". */
  version: string;
  /** Catalog key (`platform:modelId`) → per-source benchmark inputs. */
  scores: Map<string, BenchmarkInputs>;
  /** Source ids that had no entry in the model map (stays Unranked). */
  unmatched: string[];
  /** Source rows with no parseable score (never treated as 0). */
  unscored: string[];
  /** Rows seen in the source payload. */
  rawCount: number;
  /** Catalog keys that received a score. */
  matchedCount: number;
  /** True when the source paginated beyond the single request we made. */
  partial: boolean;
  /** True when parsed from a cached snapshot instead of a live fetch. */
  fromCache?: boolean;
}

function emptyResult(
  source: RankingSource,
  fetchedAt: string,
  version: string,
): SourceResult {
  return {
    source,
    fetchedAt,
    version,
    scores: new Map(),
    unmatched: [],
    unscored: [],
    rawCount: 0,
    matchedCount: 0,
    partial: false,
  };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function finiteScore(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** Extract the AA Intelligence Index from one AA model row. Accepts the
 *  documented field as a number or as `{ value | score }` (see module
 *  header caveat — the exact sub-field name is unverified from public
 *  docs). Returns null when no parseable score is present. */
export function extractAaScore(row: Record<string, unknown>): number | null {
  const evaluations = row.evaluations;
  if (isRecord(evaluations)) {
    const direct = finiteScore(
      evaluations.artificial_analysis_intelligence_index,
    );
    if (direct !== null) return direct;
    const nested = evaluations.artificial_analysis_intelligence_index;
    if (isRecord(nested)) {
      const v = finiteScore(nested.value) ?? finiteScore(nested.score);
      if (v !== null) return v;
    }
    // Fallbacks for a renamed field — same composite, other spellings.
    const alt =
      finiteScore(evaluations.intelligence_index) ??
      finiteScore(evaluations.intelligenceIndex);
    if (alt !== null) return alt;
  }
  return finiteScore(row.artificial_analysis_intelligence_index);
}

function parseAaVersion(raw: unknown): number | undefined {
  if (raw === undefined || raw === null) return undefined;
  const n =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : NaN;
  if (
    !Number.isFinite(n) ||
    Math.floor(n) !== AA_EXPECTED_INTELLIGENCE_INDEX_MAJOR
  ) {
    const shown = typeof raw === 'number' ? `v${raw}` : JSON.stringify(raw);
    throw new RankingFetchError(
      'aa',
      'version_mismatch',
      `AA Intelligence Index version is ${shown}, expected v${AA_EXPECTED_INTELLIGENCE_INDEX_MAJOR}. Refusing to merge — never mix versions (see ranking.ts).`,
    );
  }
  return n;
}

function aaVersionKey(raw: unknown): unknown {
  if (typeof raw === 'string' && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

export function parseAaResponse(
  payload: unknown,
  map: ModelMap,
  fetchedAt: string,
): SourceResult {
  if (!isRecord(payload)) {
    throw new RankingFetchError(
      'aa',
      'malformed_payload',
      'AA response is not a JSON object',
    );
  }
  // Never mix versions: the aggregate is defined on Intelligence Index v5.
  const versionNumber = parseAaVersion(payload.intelligence_index_version);
  const version =
    versionNumber !== undefined
      ? `aa-v${versionNumber}`
      : `aa-v${AA_EXPECTED_INTELLIGENCE_INDEX_MAJOR} (version not reported by API)`;
  const result = emptyResult('aa', fetchedAt, version);
  const aaPrio = new Map<string, number>();
  const data = payload.data;
  if (!Array.isArray(data)) {
    throw new RankingFetchError(
      'aa',
      'malformed_payload',
      'AA response has no `data` array',
    );
  }
  const pagination = isRecord(payload.pagination)
    ? payload.pagination
    : undefined;
  result.partial = pagination?.has_more === true;
  result.rawCount = data.length;
  for (const entry of data) {
    if (!isRecord(entry)) {
      result.unscored.push('(non-object row)');
      continue;
    }
    const slug = typeof entry.slug === 'string' ? entry.slug : '';
    const name = typeof entry.name === 'string' ? entry.name : '';
    const sourceId = slug || name || '(unnamed row)';
    const score = extractAaScore(entry);
    if (score === null) {
      result.unscored.push(sourceId);
      continue;
    }
    const targets = resolveModel(map, 'aa', [slug, name].filter(Boolean));
    if (targets.length === 0) {
      result.unmatched.push(sourceId);
      continue;
    }
    // AA lists effort variants (Low/High/Max/Non-reasoning) as separate rows
    // whose names canonicalize to the same catalog key ("GPT-6 Luna (Low)"
    // → gpt-6-luna). An exact-slug match (the Max row) must not be
    // overwritten by a later canonical-name variant hit: priority 2 = the
    // slug itself is a map key, 1 = any fallback. Last-wins within a tier.
    const prio = slug && map.aa[slug] !== undefined ? 2 : 1;
    for (const key of targets) {
      if ((aaPrio.get(key) ?? 0) > prio) continue;
      aaPrio.set(key, prio);
      const prev = result.scores.get(key) ?? {};
      result.scores.set(key, { ...prev, aa: score, sourceDate: fetchedAt });
    }
  }
  result.matchedCount = result.scores.size;
  return result;
}

/** BenchLM evidence label → BenchmarkInputs.benchlmQuality. Anything that
 *  is not clearly Supported is treated as Estimated (the Low-confidence
 *  branch) unless it is unrecognised, in which case quality is left unset
 *  rather than guessed. */
export function benchlmQualityFromLabel(
  label: unknown,
): 'supported' | 'estimated' | undefined {
  if (typeof label !== 'string') return undefined;
  if (/support/i.test(label)) return 'supported';
  if (/estimat/i.test(label)) return 'estimated';
  return undefined;
}

function benchlmRowFields(row: Record<string, unknown>): {
  model: string;
  ids: string[];
  score: number | null;
  quality: 'supported' | 'estimated' | undefined;
} {
  // Live shape (freellmapi): { slug | modelKey, name, score } per items[] row.
  const ids = [
    row.slug,
    row.modelKey,
    row.model,
    row.model_name,
    row.name,
    row.canonical_id,
    row.model_id,
  ].filter((v): v is string => typeof v === 'string' && v.length > 0);
  const model = ids[0] ?? '';
  const score =
    finiteScore(row.score) ??
    finiteScore(row.final_score) ??
    finiteScore(row.benchalign_score) ??
    finiteScore(row.overall_score) ??
    null;
  const quality = benchlmQualityFromLabel(
    row.evidence ?? row.evidence_label ?? row.label ?? row.evidence_status,
  );
  return { model, ids, score, quality };
}

export function parseBenchlmResponse(
  payload: unknown,
  map: ModelMap,
  fetchedAt: string,
): SourceResult {
  // BenchAlign v5.8 Overall is the version ranking.ts is defined on.
  const result = emptyResult('benchlm', fetchedAt, 'benchlm-v5.8');
  let rows: unknown;
  if (Array.isArray(payload)) {
    rows = payload;
  } else if (isRecord(payload)) {
    rows = payload.data ?? payload.rankings ?? payload.results ?? payload.items;
    const methodology = payload.methodology_version ?? payload.version;
    if (typeof methodology === 'string' && methodology.length > 0)
      result.version = `benchlm-${methodology}`;
    if (typeof methodology === 'number')
      result.version = `benchlm-v${methodology}`;
    // Live shape: methodology is an object, e.g. { version: "bench-align-v6.0-2026-11-19" }.
    if (
      isRecord(payload.methodology) &&
      typeof payload.methodology.version === 'string'
    ) {
      result.version = `benchlm-${payload.methodology.version}`;
    }
  }
  if (!Array.isArray(rows)) {
    throw new RankingFetchError(
      'benchlm',
      'malformed_payload',
      'BenchLM response has no row array (`data` / `rankings` / `results` / `items`)',
    );
  }
  result.rawCount = rows.length;
  for (const entry of rows) {
    if (!isRecord(entry)) {
      result.unscored.push('(non-object row)');
      continue;
    }
    const { model, ids, score, quality } = benchlmRowFields(entry);
    const sourceId = model || '(unnamed row)';
    if (score === null) {
      result.unscored.push(sourceId);
      continue;
    }
    const targets = resolveModel(map, 'benchlm', ids);
    if (targets.length === 0) {
      result.unmatched.push(sourceId);
      continue;
    }
    for (const key of targets) {
      const prev = result.scores.get(key) ?? {};
      const next: BenchmarkInputs = {
        ...prev,
        benchlm: score,
        sourceDate: fetchedAt,
      };
      if (quality !== undefined) next.benchlmQuality = quality;
      result.scores.set(key, next);
    }
  }
  result.matchedCount = result.scores.size;
  return result;
}

/**
 * Parse LLM Stats rankings responses, one per category:
 *   { general: { category, ranked_at, models: [{ model_id, model_name,
 *     conservative_rating, ... }] }, reasoning: {...}, ... }
 * A model's LLM Stats score is the MEAN of its conservative_rating over
 * the categories where it ranks (top-50 per category); categories it does
 * not rank in are omitted from the denominator. Ratings are TrueSkill
 * conservative ratings on a consistent cross-category scale — unlike
 * /v1/models top_scores, whose per-category units mix normalized 0–1
 * values with raw Elo-scale values (verified live 2026-12-13).
 */
export function parseLlmStatsRankings(
  payloadByCategory: Record<string, unknown>,
  map: ModelMap,
  fetchedAt: string,
): SourceResult {
  const result = emptyResult('llmstats', fetchedAt, 'llmstats-rankings');
  const sums = new Map<string, { sum: number; count: number; date: string }>();
  const seenInCategory = new Set<string>();
  for (const [category, payload] of Object.entries(payloadByCategory)) {
    if (!isRecord(payload) || !Array.isArray(payload.models)) {
      throw new RankingFetchError(
        'llmstats',
        'malformed_payload',
        `LLM Stats rankings response for "${category}" has no models array`,
      );
    }
    const rankedAt =
      typeof payload.ranked_at === 'string' ? payload.ranked_at : fetchedAt;
    result.version = `llmstats-rankings-${rankedAt.slice(0, 10)}`;
    result.rawCount += payload.models.length;
    for (const entry of payload.models) {
      if (!isRecord(entry)) {
        result.unscored.push(`(${category}: non-object row)`);
        continue;
      }
      const ids = [entry.model_id, entry.model_name].filter(
        (v): v is string => typeof v === 'string' && v.length > 0,
      );
      const score = finiteScore(entry.conservative_rating);
      if (ids.length === 0 || score === null) {
        result.unscored.push(ids[0] ?? `(${category}: unnamed row)`);
        continue;
      }
      const targets = resolveModel(map, 'llmstats', ids);
      if (targets.length === 0) {
        if (!result.unmatched.includes(ids[0])) result.unmatched.push(ids[0]);
        continue;
      }
      for (const key of targets) {
        const dedupe = `${category}\u0000${key}`;
        if (seenInCategory.has(dedupe)) continue;
        seenInCategory.add(dedupe);
        const prev = sums.get(key) ?? { sum: 0, count: 0, date: rankedAt };
        prev.sum += score;
        prev.count += 1;
        if (rankedAt > prev.date) prev.date = rankedAt;
        sums.set(key, prev);
      }
    }
  }
  for (const [key, { sum, count, date }] of sums) {
    result.scores.set(key, { llmstats: sum / count, sourceDate: date });
  }
  result.matchedCount = result.scores.size;
  return result;
}

/**
 * LLM Stats live fetch: GET /v1/rankings?category=<c>&limit=50 for each
 * of LLMSTATS_CATEGORIES (7 requests — the org daily quota is 250
 * successful data responses on Community, burst 50/min; failures do not
 * count). Fail-soft per category: a failed category is recorded and the
 * mean uses the rest; only if every category fails does this throw.
 * An Idempotency-Key per category avoids double-counting a lost response.
 */
export async function fetchLlmStats(
  apiKey: string,
  map: ModelMap,
  opts: FetchOptions = {},
): Promise<SourceResult> {
  if (!apiKey) {
    throw new RankingFetchError(
      'llmstats',
      'missing_key',
      `LLM Stats key missing: set ${ENV_LLMSTATS_KEY} or ${ENV_LLM_STATS_API_KEY} in the environment (never in code)`,
    );
  }
  const fetchFn =
    opts.fetchFn ??
    defaultFetchFn(opts.timeoutMs ?? DEFAULT_RANKING_FETCH_TIMEOUT_MS);
  const nowMs = opts.nowMs ?? Date.now();
  const fetchedAt = new Date(nowMs).toISOString();
  const day = fetchedAt.slice(0, 10);
  const byCategory: Record<string, unknown> = {};
  const failures: string[] = [];
  for (const category of LLMSTATS_CATEGORIES) {
    const url = `${LLMSTATS_BASE_URL}${LLMSTATS_RANKINGS_PATH}?category=${encodeURIComponent(category)}&limit=50`;
    try {
      const { payload } = await fetchJson(
        'llmstats',
        url,
        {
          Authorization: `Bearer ${apiKey}`,
          Accept: 'application/json',
          'Idempotency-Key': `librepool-rankings-${day}-${category}`,
        },
        fetchFn,
      );
      // #1130: an HTTP 200 with an error envelope (no `models` array) is a
      // failed category, not a good one — treat it like a fetch failure so it
      // is excluded here, never cached, and cannot fail the whole parse.
      if (!isRecord(payload) || !Array.isArray(payload.models)) {
        throw new RankingFetchError(
          'llmstats',
          'malformed_payload',
          `LLM Stats rankings response for "${category}" has no models array`,
        );
      }
      byCategory[category] = payload;
    } catch (err) {
      failures.push(`${category}: ${(err as Error).message}`);
    }
  }
  // Below half the categories, a mean over the survivors is a different
  // score than the 7-category mean — fail the source (merge nothing) and
  // let the previous day's seed benchmarks stand.
  const minCategories = Math.ceil(LLMSTATS_CATEGORIES.length / 2);
  if (Object.keys(byCategory).length < minCategories) {
    throw new RankingFetchError(
      'llmstats',
      'network_error',
      `LLM Stats rankings succeeded in only ${Object.keys(byCategory).length}/${LLMSTATS_CATEGORIES.length} categories (need >= ${minCategories}): ${failures.join('; ')}`,
    );
  }
  const result = parseLlmStatsRankings(byCategory, map, fetchedAt);
  // Cache only after a successful parse, and cache only the categories that
  // parsed, so newly written caches hold no malformed category and are safe to
  // replay under --offline (#1130). Caches written before this fix can still
  // hold one; fetchFromCache drops those categories too.
  const cachePath = opts.cachePath ?? defaultPaths().cacheLlmstats;
  writeCache(cachePath, { source: 'llmstats', fetchedAt, payload: byCategory });
  result.partial = failures.length > 0;
  if (failures.length > 0)
    console.warn(
      `warning: LLM Stats categories failed (${failures.join('; ')}) — averaging the rest`,
    );
  return result;
}

// ---------------------------------------------------------------------------
// Live fetching — one request per source per run
// ---------------------------------------------------------------------------

export interface FetchOptions {
  fetchFn?: FetchFn;
  budgetPath?: string;
  cachePath?: string;
  /** Override for tests / deterministic runs. Defaults to Date.now(). */
  nowMs?: number;
  /** Per-request timeout for the default fetch client. Defaults to 30s. */
  timeoutMs?: number;
}

interface BudgetHandle {
  state: BudgetState;
  path: string;
  nowMs: number;
}

function loadBudgetHandle(
  source: 'aa' | 'benchlm',
  opts: FetchOptions,
): BudgetHandle {
  const paths = defaultPaths();
  const nowMs = opts.nowMs ?? Date.now();
  const budgetPath = opts.budgetPath ?? paths.budget;
  const state = loadBudget(budgetPath, nowMs);
  checkBudgetOrThrow(state, source, nowMs);
  return { state, path: budgetPath, nowMs };
}

function writeCache(cachePath: string | undefined, payload: unknown): void {
  if (!cachePath) return;
  try {
    writeTextFileAtomic(cachePath, JSON.stringify(payload, null, 2) + '\n');
  } catch (err) {
    // A failed cache write must not fail the fetch — the in-memory result
    // is still valid; the operator just loses the offline fallback.
    console.warn(
      `warning: could not write ranking cache to ${cachePath}: ${(err as Error).message}`,
    );
  }
}

async function fetchJson(
  source: RankingSource,
  url: string,
  headers: Record<string, string>,
  fetchFn: FetchFn,
): Promise<{
  payload: unknown;
  serverRemaining?: number;
  retryAfter?: number;
}> {
  let res: MinimalResponse;
  try {
    res = await fetchFn(url, { headers });
  } catch (err) {
    throw new RankingFetchError(
      source,
      'network_error',
      `${source}: network error fetching ${url}: ${(err as Error).message}`,
    );
  }
  const serverRemaining = parseServerRemaining(res);
  const retryAfter = parseRetryAfter(res);
  if (!res.ok) {
    const body = await readErrorBody(res);
    throw httpErrorFor(source, res.status, body, retryAfter);
  }
  let payload: unknown;
  try {
    payload = await readCappedJson(
      res,
      MAX_RANKING_RESPONSE_BYTES,
      () =>
        new Error(
          `response body exceeded ${MAX_RANKING_RESPONSE_BYTES} byte cap`,
        ),
    );
  } catch (err) {
    throw new RankingFetchError(
      source,
      'malformed_payload',
      `${source}: response is not valid JSON: ${(err as Error).message}`,
    );
  }
  return { payload, serverRemaining, retryAfter };
}

export async function fetchAa(
  apiKey: string,
  map: ModelMap,
  opts: FetchOptions = {},
): Promise<SourceResult> {
  if (!apiKey) {
    throw new RankingFetchError(
      'aa',
      'missing_key',
      `AA key missing: set ${ENV_AA_KEY} or ${ENV_AA_KEY_ALIAS} in the environment (never in code)`,
    );
  }
  const { state, path: budgetFile, nowMs } = loadBudgetHandle('aa', opts);
  const fetchedAt = new Date(nowMs).toISOString();
  const fetchFn =
    opts.fetchFn ??
    defaultFetchFn(opts.timeoutMs ?? DEFAULT_RANKING_FETCH_TIMEOUT_MS);
  // Paginate the /free list (freellmapi-proven): every page until has_more
  // is false / total_pages reached, one budget unit per request. Stopping
  // early on budget keeps what we have and flags partial in the parser.
  const allData: unknown[] = [];
  let version: unknown;
  let partial = false;
  for (let page = 1; ; page++) {
    if (page > 1 && !budgetStatus(state, 'aa', nowMs).allowed) {
      partial = true;
      break;
    }
    const url = `${AA_BASE_URL}${AA_MODELS_FREE_PATH}?page=${page}`;
    let payload: unknown;
    let serverRemaining: number | undefined;
    try {
      ({ payload, serverRemaining } = await fetchJson(
        'aa',
        url,
        { 'x-api-key': apiKey, Accept: 'application/json' },
        fetchFn,
      ));
    } catch (err) {
      // Any HTTP response received counts against AA's quota, even a 401/429:
      // record it before rethrowing. A network error never reached AA and is
      // not counted (fetchJson throws network_error without a response).
      if (err instanceof RankingFetchError && err.code !== 'network_error') {
        recordUsage(state, 'aa', nowMs, 1, serverRemaining);
        saveBudget(budgetFile, state);
      }
      throw err;
    }
    recordUsage(state, 'aa', nowMs, 1, serverRemaining);
    saveBudget(budgetFile, state);
    if (!isRecord(payload) || !Array.isArray(payload.data)) {
      throw new RankingFetchError(
        'aa',
        'malformed_payload',
        'AA response has no `data` array',
      );
    }
    const pageVersion = payload.intelligence_index_version;
    if (pageVersion !== undefined && pageVersion !== null) {
      if (version === undefined) version = pageVersion;
      else if (aaVersionKey(pageVersion) !== aaVersionKey(version)) {
        throw new RankingFetchError(
          'aa',
          'version_mismatch',
          `AA Intelligence Index version changed mid-pagination (${String(version)} → ${String(pageVersion)}). Refusing to merge — never mix versions (see ranking.ts).`,
        );
      }
    }
    allData.push(...payload.data);
    const pg = isRecord(payload.pagination) ? payload.pagination : undefined;
    // #630: only trust a usable numeric total_pages; when it is missing or
    // not a number, keep paging while has_more is true (the budget cap and
    // the T46 page cap still bound the loop). The loop below never ends with
    // has_more still true: every other exit records the result partial.
    if (!pg?.has_more) break;
    if (
      typeof pg.total_pages === 'number' &&
      Number.isFinite(pg.total_pages) &&
      page >= pg.total_pages
    )
      break;
    // #84: absolute ceiling on pages per refresh so an upstream stuck on
    // has_more: true cannot loop forever even with budget disabled.
    if (page >= AA_MAX_PAGES) {
      partial = true;
      break;
    }
  }
  const payload = {
    intelligence_index_version: version,
    pagination: { has_more: partial },
    data: allData,
  };
  const cachePath = opts.cachePath ?? defaultPaths().cacheAa;
  writeCache(cachePath, { source: 'aa', fetchedAt, payload });
  return parseAaResponse(payload, map, fetchedAt);
}

export async function fetchBenchlm(
  apiKey: string,
  map: ModelMap,
  opts: FetchOptions = {},
): Promise<SourceResult> {
  if (!apiKey) {
    throw new RankingFetchError(
      'benchlm',
      'missing_key',
      `BenchLM key missing: set ${ENV_BENCHLM_KEY} or ${ENV_BENCHLM_KEY_ALIAS} in the environment (never in code)`,
    );
  }
  const { state, path: budgetFile, nowMs } = loadBudgetHandle('benchlm', opts);
  const fetchedAt = new Date(nowMs).toISOString();
  const fetchFn =
    opts.fetchFn ??
    defaultFetchFn(opts.timeoutMs ?? DEFAULT_RANKING_FETCH_TIMEOUT_MS);
  // Paginate (freellmapi-proven): limit<=100, offset stepping, stop when
  // pagination.nextOffset is null/absent or does not advance. One budget
  // unit per request; running dry mid-pagination parses what we have.
  const allItems: unknown[] = [];
  let methodology: unknown;
  let partial = false;
  let limit = BENCHLM_DEFAULT_LIMIT;
  let maxRows = Infinity;
  let freeWindowRetried = false;
  let requestsMade = 0;
  for (let offset = 0; ;) {
    if (requestsMade > 0 && !budgetStatus(state, 'benchlm', nowMs).allowed) {
      partial = true;
      break;
    }
    if (offset >= maxRows) {
      partial = true;
      break;
    }
    const url =
      `${BENCHLM_BASE_URL}${BENCHLM_RANKINGS_PATH}` +
      `?surface=${encodeURIComponent(BENCHLM_DEFAULT_SURFACE)}&limit=${limit}&offset=${offset}`;
    let payload: unknown;
    let serverRemaining: number | undefined;
    try {
      requestsMade += 1;
      ({ payload, serverRemaining } = await fetchJson(
        'benchlm',
        url,
        { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
        fetchFn,
      ));
    } catch (err) {
      if (err instanceof RankingFetchError && err.code !== 'network_error') {
        recordUsage(state, 'benchlm', nowMs, 1, serverRemaining);
        saveBudget(budgetFile, state);
      }
      // Free tier: limit=100 is refused (25 rows/read, first-rowWindow only).
      // Restart once at the free page size — the rejected request still
      // counted against the local monthly budget above.
      const win =
        err instanceof RankingFetchError
          ? benchlmFreeWindow(err.message)
          : null;
      if (win && !freeWindowRetried && offset === 0) {
        freeWindowRetried = true;
        limit = win.limit;
        maxRows = win.maxRows;
        offset = 0;
        continue;
      }
      // Free window reached mid-pagination (offset past the first
      // rowWindow rows): keep what we have — those are the top-ranked rows.
      if (win && allItems.length > 0) {
        partial = true;
        break;
      }
      throw err;
    }
    recordUsage(state, 'benchlm', nowMs, 1, serverRemaining);
    saveBudget(budgetFile, state);
    if (!isRecord(payload)) {
      throw new RankingFetchError(
        'benchlm',
        'malformed_payload',
        'BenchLM response is not a JSON object',
      );
    }
    methodology = payload.methodology ?? methodology;
    const items =
      payload.items ?? payload.data ?? payload.rankings ?? payload.results;
    if (!Array.isArray(items)) {
      throw new RankingFetchError(
        'benchlm',
        'malformed_payload',
        'BenchLM response has no row array (`items` / `data` / `rankings` / `results`)',
      );
    }
    allItems.push(...items);
    const pg = isRecord(payload.pagination) ? payload.pagination : undefined;
    const next = pg?.nextOffset;
    if (
      next === null ||
      next === undefined ||
      typeof next !== 'number' ||
      next <= offset
    ) {
      if (typeof pg?.total === 'number' && allItems.length < pg.total)
        partial = true;
      break;
    }
    // Advance by the SERVER's nextOffset, not our requested limit: Free
    // tier silently serves 25 rows/read even when limit=100 is asked.
    offset = next;
  }
  const payload = {
    items: allItems,
    methodology,
    pagination: { has_more: partial },
  };
  const cachePath = opts.cachePath ?? defaultPaths().cacheBenchlm;
  writeCache(cachePath, { source: 'benchlm', fetchedAt, payload });
  const result = parseBenchlmResponse(payload, map, fetchedAt);
  result.partial = partial;
  return result;
}

/** Parse a previously cached raw snapshot (see writeCache) without
 *  touching the network or the budget. Used by --offline. */
export function fetchFromCache(
  source: RankingSource,
  cachePath: string,
  map: ModelMap,
): SourceResult | null {
  if (!fs.existsSync(cachePath)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as unknown;
  } catch (err) {
    throw new RankingFetchError(
      source,
      'malformed_payload',
      `ranking cache at ${cachePath} is not valid JSON: ${(err as Error).message}`,
    );
  }
  if (!isRecord(parsed) || !('payload' in parsed)) {
    throw new RankingFetchError(
      source,
      'malformed_payload',
      `ranking cache at ${cachePath} has no "payload"`,
    );
  }
  const fetchedAt =
    typeof parsed.fetchedAt === 'string'
      ? parsed.fetchedAt
      : new Date().toISOString();
  let droppedCategories = 0;
  const result =
    source === 'aa'
      ? parseAaResponse(parsed.payload, map, fetchedAt)
      : source === 'benchlm'
        ? parseBenchlmResponse(parsed.payload, map, fetchedAt)
        : (() => {
            // #1130: a cache written before the per-category guard shipped can
            // still hold an HTTP 200 error envelope (no `models` array).
            // Drop those categories here too instead of failing the whole
            // source, so --offline recovers rather than throwing.
            // A non-record payload (null, an array, a truncated hand-edit) is
            // structurally invalid, not an empty ranking set: reject it
            // instead of coercing it to `{}`.
            if (!isRecord(parsed.payload)) {
              throw new RankingFetchError(
                'llmstats',
                'malformed_payload',
                `ranking cache at ${cachePath} payload is not an object`,
              );
            }
            const kept: Record<string, unknown> = {};
            for (const [category, payload] of Object.entries(parsed.payload)) {
              if (!isRecord(payload) || !Array.isArray(payload.models)) {
                droppedCategories += 1;
                continue;
              }
              kept[category] = payload;
            }
            const minCategories = Math.ceil(LLMSTATS_CATEGORIES.length / 2);
            if (Object.keys(kept).length < minCategories) {
              throw new RankingFetchError(
                'llmstats',
                'malformed_payload',
                `ranking cache at ${cachePath} has only ${Object.keys(kept).length}/${LLMSTATS_CATEGORIES.length} usable categories (need >= ${minCategories})`,
              );
            }
            if (droppedCategories > 0) {
              console.warn(
                `warning: dropped ${droppedCategories} malformed LLM Stats categories from the ranking cache at ${cachePath} — re-run online to refresh it`,
              );
            }
            return parseLlmStatsRankings(kept, map, fetchedAt);
          })();
  result.fromCache = true;
  if (droppedCategories > 0) result.partial = true;
  return result;
}

// ---------------------------------------------------------------------------
// Merge — seed round-trips unchanged except benchmarks / sourceDate
// ---------------------------------------------------------------------------

export interface MergeResult {
  seed: SeedCatalog;
  /** Catalog keys whose `benchmarks` changed (new or different values). */
  changed: string[];
  /** Catalog keys that received at least one score this run. */
  matched: string[];
  /** Per-source coverage: matched catalog keys / unmatched source rows. */
  coverage: Record<
    RankingSource,
    { matched: number; unmatched: string[]; unscored: string[] }
  >;
}

export function mergeBenchmarks(
  seed: SeedCatalog,
  results: SourceResult[],
): MergeResult {
  const byKey = new Map<string, BenchmarkInputs>();
  const coverage: MergeResult['coverage'] = {
    aa: { matched: 0, unmatched: [], unscored: [] },
    benchlm: { matched: 0, unmatched: [], unscored: [] },
    llmstats: { matched: 0, unmatched: [], unscored: [] },
  };
  for (const result of results) {
    coverage[result.source] = {
      matched: result.matchedCount,
      unmatched: [...result.unmatched],
      unscored: [...result.unscored],
    };
    for (const [key, inputs] of result.scores) {
      const prev = byKey.get(key) ?? {};
      const next: BenchmarkInputs = { ...prev };
      // Only overwrite a source's score when this run has a value for it;
      // every other source's score (and its date) is preserved.
      if (inputs.aa !== undefined && inputs.aa !== null) next.aa = inputs.aa;
      if (inputs.llmstats !== undefined && inputs.llmstats !== null)
        next.llmstats = inputs.llmstats;
      if (inputs.benchlm !== undefined && inputs.benchlm !== null)
        next.benchlm = inputs.benchlm;
      if (inputs.benchlmQuality !== undefined)
        next.benchlmQuality = inputs.benchlmQuality;
      // sourceDate = the newest contributing fetch for this model.
      const prevDate = prev.sourceDate ? Date.parse(prev.sourceDate) : NaN;
      const newDate = inputs.sourceDate ? Date.parse(inputs.sourceDate) : NaN;
      if (
        !Number.isNaN(newDate) &&
        (Number.isNaN(prevDate) || newDate >= prevDate)
      ) {
        next.sourceDate = inputs.sourceDate;
      } else if (prev.sourceDate) {
        next.sourceDate = prev.sourceDate;
      }
      byKey.set(key, next);
    }
  }

  const changed: string[] = [];
  const matched: string[] = [];
  const models = seed.models.map((model) => {
    const key = `${model.platform}:${model.modelId}`;
    const incoming = byKey.get(key);
    if (!incoming) return model;
    matched.push(key);
    const merged: BenchmarkInputs = {
      ...(model.benchmarks ?? {}),
      ...incoming,
    };
    // sourceDate is per-model, not per-source: keep the NEWEST date the
    // model has ever carried, so an older run for one source can never
    // rewind a newer date earned from another source.
    const existingDate = model.benchmarks?.sourceDate
      ? Date.parse(model.benchmarks.sourceDate)
      : NaN;
    const mergedDate = merged.sourceDate ? Date.parse(merged.sourceDate) : NaN;
    if (
      !Number.isNaN(existingDate) &&
      (Number.isNaN(mergedDate) || existingDate > mergedDate)
    ) {
      merged.sourceDate = model.benchmarks!.sourceDate;
    }
    if (benchmarksEqual(model.benchmarks, merged)) return model;
    changed.push(key);
    return { ...model, benchmarks: merged };
  });

  return { seed: { ...seed, models }, changed, matched, coverage };
}

// Shared strictly-increasing version bump (also used by scraper apply).
export { nextSeedVersion } from './seed-version.ts';

function benchmarksEqual(
  a: BenchmarkInputs | undefined,
  b: BenchmarkInputs,
): boolean {
  return (
    (a?.aa ?? null) === (b.aa ?? null) &&
    (a?.llmstats ?? null) === (b.llmstats ?? null) &&
    (a?.benchlm ?? null) === (b.benchlm ?? null) &&
    (a?.benchlmQuality ?? null) === (b.benchlmQuality ?? null) &&
    (a?.sourceDate ?? null) === (b.sourceDate ?? null)
  );
}
