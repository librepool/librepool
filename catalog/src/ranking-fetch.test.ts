import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CatalogStore, loadSeed } from './catalog-store.ts';
import {
  AA_DAILY_LIMIT,
  BENCHLM_MONTHLY_LIMIT,
  RankingFetchError,
  applyEnvFiles,
  benchlmFreeWindow,
  candidateKeys,
  budgetStatus,
  buildCanonicalModelMap,
  canonicalize,
  emptyBudget,
  fetchAa,
  fetchBenchlm,
  fetchFromCache,
  fetchLlmStats,
  LLMSTATS_CATEGORIES,
  loadBudget,
  loadModelMap,
  mergeBenchmarks,
  nextSeedVersion,
  parseAaResponse,
  parseBenchlmResponse,
  parseLlmStatsRankings,
  recordUsage,
  resolveModel,
  saveBudget,
  validateModelMapTargets,
  type FetchFn,
  type MinimalResponse,
  type ModelMap,
} from './ranking-fetch.ts';
import type { BenchmarkInputs, SeedCatalog } from './types.ts';

const FETCHED_AT = '2026-11-08T00:00:00.000Z';
const NOW_MS = Date.parse(FETCHED_AT);

const TEST_MAP: ModelMap = {
  version: 'test',
  aa: {
    'Llama 3.3 70B Instruct': [
      'groq:llama-3.3-70b-versatile',
      'openrouter:meta-llama/llama-3.3-70b-instruct:free',
    ],
    'llama-3-1-8b-instruct': 'groq:llama-3.1-8b-instant',
  },
  benchlm: {
    'Llama 3.3 70B Instruct': 'groq:llama-3.3-70b-versatile',
    'Llama 3.1 8B Instruct': 'groq:llama-3.1-8b-instant',
  },
  llmstats: {
    'DeepSeek V4.1 Flash': [
      'zro:deepseek-v4.1-flash',
      'tokenharbor:deepseek-v4.1-flash:free',
    ],
  },
};

/** Minimal stub Response. `headers` is a plain record. */
function stubResponse(
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): MinimalResponse {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  const lower: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
  };
}

function stubFetch(
  res: MinimalResponse,
  seen: { url?: string; headers?: unknown },
): FetchFn {
  return (async (url: string, init?: Record<string, unknown>) => {
    seen.url = url;
    seen.headers = init?.headers;
    return res;
  }) as FetchFn;
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ranking-fetch-test-'));
}

const AA_FIXTURE = {
  tier: 'free',
  intelligence_index_version: 5,
  pagination: { page: 1, page_size: 2, total_pages: 1, has_more: false },
  data: [
    {
      id: 'llama-3-3-70b',
      name: 'Llama 3.3 70B Instruct',
      slug: 'llama-3-3-70b-instruct',
      evaluations: { artificial_analysis_intelligence_index: 45 },
    },
    {
      id: 'llama-3-1-8b',
      name: 'Llama 3.1 8B Instruct',
      slug: 'llama-3-1-8b-instruct',
      evaluations: { artificial_analysis_intelligence_index: 30 },
    },
    {
      id: 'unmapped',
      name: 'Unmapped Model',
      slug: 'unmapped-model',
      evaluations: { artificial_analysis_intelligence_index: 30 },
    },
    {
      id: 'noscores',
      name: 'No Score Model',
      slug: 'no-score-model',
      evaluations: {},
    },
  ],
};

// ---------------------------------------------------------------------------
// AA parsing
// ---------------------------------------------------------------------------

test('AA: parses the documented envelope, maps by display name, unmatched stays unmatched', () => {
  const r = parseAaResponse(AA_FIXTURE, TEST_MAP, FETCHED_AT);
  assert.equal(r.version, 'aa-v5');
  assert.equal(r.rawCount, 4);
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.aa, 45);
  assert.equal(
    r.scores.get('openrouter:meta-llama/llama-3.3-70b-instruct:free')?.aa,
    45,
  );
  assert.equal(
    r.scores.get('groq:llama-3.3-70b-versatile')?.sourceDate,
    FETCHED_AT,
  );
  assert.equal(r.matchedCount, 3);
  assert.deepEqual(r.unmatched, ['unmapped-model']);
  assert.deepEqual(r.unscored, ['no-score-model']);
  assert.equal(r.partial, false);
});

test('AA: accepts the index as a nested { value } object', () => {
  const r = parseAaResponse(
    {
      intelligence_index_version: 5,
      data: [
        {
          slug: 'llama-3-3-70b-instruct',
          name: 'Llama 3.3 70B Instruct',
          evaluations: {
            artificial_analysis_intelligence_index: { value: 50 },
          },
        },
      ],
    },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.aa, 50);
});

test('AA: performance_v3 rows still parse (Dec 10 2026 migration) — performance fields are never read', () => {
  const r = parseAaResponse(
    {
      intelligence_index_version: 5,
      data: [
        {
          slug: 'llama-3-3-70b-instruct',
          name: 'Llama 3.3 70B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 45 },
          // Post-migration shape: performance_v3 present, legacy performance emptied.
          performance_v3: { output_speed: 120, time_to_first_token: 0.4 },
          performance: {},
        },
        {
          slug: 'llama-3-1-8b-instruct',
          name: 'Llama 3.1 8B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 30 },
          performance: null,
        },
      ],
    },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.aa, 45);
  assert.equal(r.scores.get('groq:llama-3.1-8b-instant')?.aa, 30);
  assert.equal(r.matchedCount, 3);
  assert.deepEqual(r.unscored, []);
});

test('AA: version mismatch (v4) refuses to parse — never mix versions', () => {
  assert.throws(
    () =>
      parseAaResponse(
        { intelligence_index_version: 4, data: [] },
        TEST_MAP,
        FETCHED_AT,
      ),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'version_mismatch',
  );
});

test('AA: string-typed intelligence_index_version is validated and normalized (#413)', () => {
  for (const bad of ['4', '4.0', 'v5', '']) {
    assert.throws(
      () =>
        parseAaResponse(
          { intelligence_index_version: bad, data: [] },
          TEST_MAP,
          FETCHED_AT,
        ),
      (err: unknown) =>
        err instanceof RankingFetchError && err.code === 'version_mismatch',
      `expected ${JSON.stringify(bad)} to be rejected`,
    );
  }
  const ok = parseAaResponse(
    { intelligence_index_version: '5', data: [] },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(ok.version, 'aa-v5');
  const okDecimal = parseAaResponse(
    { intelligence_index_version: '5.0', data: [] },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(okDecimal.version, 'aa-v5');
});

test('AA client: mid-pagination version change rejects without writing a merged cache (#413)', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const cachePath = path.join(dir, 'cache-aa.json');
  const pages: Record<string, unknown> = {
    'https://artificialanalysis.ai/api/v2/language/models/free?page=1': {
      intelligence_index_version: 4,
      pagination: { page: 1, total_pages: 2, has_more: true },
      data: [
        {
          slug: 'llama-3-3-70b-instruct',
          name: 'Llama 3.3 70B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 40 },
        },
      ],
    },
    'https://artificialanalysis.ai/api/v2/language/models/free?page=2': {
      intelligence_index_version: 5,
      pagination: { page: 2, total_pages: 2, has_more: false },
      data: [
        {
          slug: 'llama-3-1-8b-instruct',
          name: 'Llama 3.1 8B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 30 },
        },
      ],
    },
  };
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    return stubResponse(200, pages[url]);
  }) as FetchFn;
  await assert.rejects(
    () =>
      fetchAa('test-key', TEST_MAP, {
        fetchFn,
        budgetPath,
        cachePath,
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'version_mismatch',
  );
  assert.equal(urls.length, 2);
  assert.equal(fs.existsSync(cachePath), false);
});

test('AA client: a later page omitting the version keeps the first page version (#413)', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const cachePath = path.join(dir, 'cache-aa.json');
  const pages: Record<string, unknown> = {
    'https://artificialanalysis.ai/api/v2/language/models/free?page=1': {
      intelligence_index_version: 5,
      pagination: { page: 1, total_pages: 2, has_more: true },
      data: [
        {
          slug: 'llama-3-3-70b-instruct',
          name: 'Llama 3.3 70B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 45 },
        },
      ],
    },
    'https://artificialanalysis.ai/api/v2/language/models/free?page=2': {
      pagination: { page: 2, total_pages: 2, has_more: false },
      data: [
        {
          slug: 'llama-3-1-8b-instruct',
          name: 'Llama 3.1 8B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 30 },
        },
      ],
    },
  };
  const fetchFn: FetchFn = (async (url: string) =>
    stubResponse(200, pages[url])) as FetchFn;
  const r = await fetchAa('test-key', TEST_MAP, {
    fetchFn,
    budgetPath,
    cachePath,
    nowMs: NOW_MS,
  });
  assert.equal(r.version, 'aa-v5');
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.aa, 45);
  assert.equal(r.scores.get('groq:llama-3.1-8b-instant')?.aa, 30);
});

test('AA: malformed payloads throw malformed_payload', () => {
  assert.throws(
    () => parseAaResponse(null, TEST_MAP, FETCHED_AT),
    /not a JSON object/,
  );
  assert.throws(
    () => parseAaResponse({ data: 'nope' }, TEST_MAP, FETCHED_AT),
    /no `data` array/,
  );
});

test('AA: non-numeric score is unscored, never 0', () => {
  const r = parseAaResponse(
    {
      intelligence_index_version: 5,
      data: [
        {
          slug: 'llama-3-3-70b-instruct',
          name: 'Llama 3.3 70B Instruct',
          evaluations: { artificial_analysis_intelligence_index: 'high' },
        },
      ],
    },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(r.scores.size, 0);
  assert.deepEqual(r.unscored, ['llama-3-3-70b-instruct']);
});

test('AA: has_more flags the result partial (one request per run)', () => {
  const r = parseAaResponse(
    {
      intelligence_index_version: 5,
      pagination: { page: 1, has_more: true },
      data: [],
    },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(r.partial, true);
});

// ---------------------------------------------------------------------------
// BenchLM parsing
// ---------------------------------------------------------------------------

const BENCHLM_FIXTURE = {
  data: [
    {
      model: 'Llama 3.3 70B Instruct',
      score: 70,
      evidence: 'Supported',
      scoring_date: '2026-11-07',
    },
    {
      model: 'Llama 3.1 8B Instruct',
      score: 60,
      evidence: 'Estimated',
      scoring_date: '2026-11-07',
    },
    { model: 'Unmapped Model', score: 55, evidence: 'Supported' },
    { model: 'No Score Model', evidence: 'Supported' },
  ],
};

test('BenchLM: parses rows, maps evidence labels to benchlmQuality', () => {
  const r = parseBenchlmResponse(BENCHLM_FIXTURE, TEST_MAP, FETCHED_AT);
  assert.equal(r.version, 'benchlm-v5.8');
  assert.equal(r.rawCount, 4);
  assert.deepEqual(r.scores.get('groq:llama-3.3-70b-versatile'), {
    benchlm: 70,
    benchlmQuality: 'supported',
    sourceDate: FETCHED_AT,
  });
  assert.deepEqual(r.scores.get('groq:llama-3.1-8b-instant'), {
    benchlm: 60,
    benchlmQuality: 'estimated',
    sourceDate: FETCHED_AT,
  });
  assert.deepEqual(r.unmatched, ['Unmapped Model']);
  assert.deepEqual(r.unscored, ['No Score Model']);
});

test('BenchLM: accepts the alternate envelope/row spellings defensively', () => {
  const r = parseBenchlmResponse(
    {
      rankings: [
        {
          model_name: 'Llama 3.3 70B Instruct',
          final_score: 71,
          evidence_label: 'supported',
        },
      ],
    },
    TEST_MAP,
    FETCHED_AT,
  );
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.benchlm, 71);
  assert.equal(
    r.scores.get('groq:llama-3.3-70b-versatile')?.benchlmQuality,
    'supported',
  );
});

test('BenchLM: malformed payload throws', () => {
  assert.throws(
    () => parseBenchlmResponse({ nope: true }, TEST_MAP, FETCHED_AT),
    /no row array/,
  );
  assert.throws(
    () => parseBenchlmResponse('text', TEST_MAP, FETCHED_AT),
    /no row array/,
  );
});

// ---------------------------------------------------------------------------
// LLM Stats rankings parsing
// ---------------------------------------------------------------------------

const LLMSTATS_FIXTURE = {
  general: {
    category: 'general',
    ranked_at: '2026-12-13T00:00:00.000Z',
    models: [
      {
        model_id: 'deepseek-v4-1-flash',
        model_name: 'DeepSeek V4.1 Flash',
        conservative_rating: 40,
      },
      {
        model_id: 'llama-3-3-70b-versatile',
        model_name: 'Llama 3.3 70B Instruct',
        conservative_rating: 20,
      },
      {
        model_id: 'unmapped-model',
        model_name: 'Unmapped Model',
        conservative_rating: 10,
      },
      {
        model_id: 'no-rating',
        model_name: 'No Rating',
        conservative_rating: 'high',
      },
    ],
  },
  reasoning: {
    category: 'reasoning',
    ranked_at: '2026-12-13T00:00:00.000Z',
    models: [
      {
        model_id: 'deepseek-v4-1-flash',
        model_name: 'DeepSeek V4.1 Flash',
        conservative_rating: 60,
      },
    ],
  },
};

test('LLM Stats rankings: mean conservative_rating across categories, maps to several rows', () => {
  const r = parseLlmStatsRankings(LLMSTATS_FIXTURE, TEST_MAP, FETCHED_AT);
  assert.equal(r.version, 'llmstats-rankings-2026-12-13');
  // DeepSeek ranks in general (40) and reasoning (60) -> mean 50, both catalog rows.
  assert.equal(r.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
  assert.equal(
    r.scores.get('tokenharbor:deepseek-v4.1-flash:free')?.llmstats,
    50,
  );
  assert.equal(
    r.scores.get('zro:deepseek-v4.1-flash')?.sourceDate,
    '2026-12-13T00:00:00.000Z',
  );
  assert.deepEqual(r.unmatched, ['llama-3-3-70b-versatile', 'unmapped-model']);
  assert.deepEqual(r.unscored, ['no-rating']);
});

test('LLM Stats rankings: malformed category payload throws', () => {
  assert.throws(
    () =>
      parseLlmStatsRankings({ general: { nope: true } }, TEST_MAP, FETCHED_AT),
    /no models array/,
  );
});

// ---------------------------------------------------------------------------
// Model map: exact matches only
// ---------------------------------------------------------------------------

test('model map: exact match only — slug, name, case, near-misses', () => {
  // Slug key present in the map wins.
  assert.deepEqual(resolveModel(TEST_MAP, 'aa', ['llama-3-1-8b-instruct']), [
    'groq:llama-3.1-8b-instant',
  ]);
  // Display-name key wins when the slug is absent from the map.
  assert.deepEqual(
    resolveModel(TEST_MAP, 'aa', [
      'llama-3-3-70b-instruct',
      'Llama 3.3 70B Instruct',
    ]),
    [
      'groq:llama-3.3-70b-versatile',
      'openrouter:meta-llama/llama-3.3-70b-instruct:free',
    ],
  );
  // No fuzzy matching: wrong case, partial name, and slug-without-key all miss.
  assert.deepEqual(
    resolveModel(TEST_MAP, 'aa', ['llama 3.3 70b instruct']),
    [],
  );
  assert.deepEqual(resolveModel(TEST_MAP, 'aa', ['Llama 3.3 70B']), []);
  assert.deepEqual(
    resolveModel(TEST_MAP, 'aa', ['llama-3-3-70b-instruct']),
    [],
  );
});

test('shipped model map loads and every target exists in the real seed catalog', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const map = loadModelMap(path.join(root, 'data', 'ranking-model-map.json'));
  const seed = loadSeed(path.join(root, 'data', 'seed-catalog.json'));
  const keys = new Set(seed.models.map((m) => `${m.platform}:${m.modelId}`));
  assert.deepEqual(validateModelMapTargets(map, keys), []);
  // The seeded LLM Stats entries are the published 2.0 names.
  assert.deepEqual(resolveModel(map, 'llmstats', ['DeepSeek V4.1 Flash']), [
    'zro:deepseek-v4.1-flash',
    'tokenharbor:deepseek-v4.1-flash:free',
  ]);
});

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

test('budget: AA 100/day fixed window — exhausted refuses, expired window resets', () => {
  const state = emptyBudget(NOW_MS);
  state.aa = { used: 100, windowStartMs: NOW_MS - 60 * 60 * 1000 };
  const status = budgetStatus(state, 'aa', NOW_MS);
  assert.equal(status.allowed, false);
  assert.equal(status.remaining, 0);
  assert.equal(status.used, 100);
  assert.equal(status.limit, AA_DAILY_LIMIT);

  const old = emptyBudget(NOW_MS);
  old.aa = { used: 100, windowStartMs: NOW_MS - 25 * 60 * 60 * 1000 };
  assert.equal(budgetStatus(old, 'aa', NOW_MS).allowed, true);
  assert.equal(budgetStatus(old, 'aa', NOW_MS).used, 0);
  recordUsage(old, 'aa', NOW_MS);
  assert.equal(old.aa.used, 1);
  assert.equal(old.aa.windowStartMs, NOW_MS);
});

test('budget: BenchLM 250/month UTC calendar month — exhausted refuses, new month resets', () => {
  const state = emptyBudget(NOW_MS);
  state.benchlm = { used: 250, month: '2026-11' };
  assert.equal(budgetStatus(state, 'benchlm', NOW_MS).allowed, false);
  assert.equal(
    budgetStatus(state, 'benchlm', NOW_MS).limit,
    BENCHLM_MONTHLY_LIMIT,
  );

  const old = emptyBudget(NOW_MS);
  old.benchlm = { used: 250, month: '2026-10' };
  assert.equal(budgetStatus(old, 'benchlm', NOW_MS).allowed, true);
  recordUsage(old, 'benchlm', NOW_MS);
  assert.equal(old.benchlm.used, 1);
  assert.equal(old.benchlm.month, '2026-11');
});

test('budget: persists to disk and reloads', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'budget.json');
  const state = emptyBudget(NOW_MS);
  recordUsage(state, 'aa', NOW_MS, 3);
  saveBudget(file, state);
  const reloaded = loadBudget(file, NOW_MS);
  assert.equal(reloaded.aa.used, 3);
  assert.equal(reloaded.aa.windowStartMs, NOW_MS);
});

test('budget: corrupt budget file fails loudly instead of granting quota', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'budget.json');
  fs.writeFileSync(file, '{not json');
  assert.throws(() => loadBudget(file, NOW_MS), /not valid JSON/);
});

// ---------------------------------------------------------------------------
// Live clients with mocked fetch
// ---------------------------------------------------------------------------

test('AA client: success uses the /free endpoint with x-api-key and records 1 usage', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const cachePath = path.join(dir, 'cache-aa.json');
  const seen: { url?: string; headers?: unknown } = {};
  const r = await fetchAa('test-key', TEST_MAP, {
    fetchFn: stubFetch(stubResponse(200, AA_FIXTURE), seen),
    budgetPath,
    cachePath,
    nowMs: NOW_MS,
  });
  assert.equal(
    seen.url,
    'https://artificialanalysis.ai/api/v2/language/models/free?page=1',
  );
  assert.equal(
    (seen.headers as Record<string, string>)['x-api-key'],
    'test-key',
  );
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.aa, 45);
  assert.equal(loadBudget(budgetPath, NOW_MS).aa.used, 1);
  // Raw snapshot cached with its fetch date.
  const cached = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
    fetchedAt: string;
    payload: unknown;
  };
  assert.equal(cached.fetchedAt, FETCHED_AT);
  assert.equal(
    (cached.payload as typeof AA_FIXTURE).data.length,
    AA_FIXTURE.data.length,
  );
});

test('AA client: budget exhaustion refuses WITHOUT calling fetch', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const state = emptyBudget(NOW_MS);
  state.aa = { used: 100, windowStartMs: NOW_MS };
  saveBudget(budgetPath, state);
  let called = false;
  const fetchFn: FetchFn = (async () => {
    called = true;
    return stubResponse(200, AA_FIXTURE);
  }) as FetchFn;
  await assert.rejects(
    () => fetchAa('test-key', TEST_MAP, { fetchFn, budgetPath, nowMs: NOW_MS }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'budget_exhausted',
  );
  assert.equal(called, false);
  assert.equal(loadBudget(budgetPath, NOW_MS).aa.used, 100);
});

test('AA client: 401 is unauthorized; the (consumed) request is still counted', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  await assert.rejects(
    () =>
      fetchAa('bad-key', TEST_MAP, {
        fetchFn: stubFetch(stubResponse(401, { error: 'bad key' }), {}),
        budgetPath,
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError &&
      err.code === 'unauthorized' &&
      err.status === 401,
  );
  assert.equal(loadBudget(budgetPath, NOW_MS).aa.used, 1);
});

test('AA client: 429 surfaces retry-after; 403 is forbidden', async () => {
  const dir = tmpDir();
  await assert.rejects(
    () =>
      fetchAa('k', TEST_MAP, {
        fetchFn: stubFetch(
          stubResponse(429, { error: 'slow down' }, { 'Retry-After': '120' }),
          {},
        ),
        budgetPath: path.join(dir, 'b.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError &&
      err.code === 'rate_limited' &&
      err.retryAfterSeconds === 120,
  );
  await assert.rejects(
    () =>
      fetchAa('k', TEST_MAP, {
        fetchFn: stubFetch(stubResponse(403, { error: 'tier' }), {}),
        budgetPath: path.join(dir, 'b2.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'forbidden',
  );
});

test('AA client: network error is not counted against the budget', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const fetchFn: FetchFn = (async () => {
    throw new Error('socket hang up');
  }) as FetchFn;
  await assert.rejects(
    () => fetchAa('k', TEST_MAP, { fetchFn, budgetPath, nowMs: NOW_MS }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'network_error',
  );
  assert.equal(loadBudget(budgetPath, NOW_MS).aa.used, 0);
});

test('AA client: missing key throws before any budget or network use', async () => {
  await assert.rejects(
    () =>
      fetchAa('', TEST_MAP, {
        budgetPath: path.join(tmpDir(), 'b.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'missing_key',
  );
});

test('BenchLM client: success uses Bearer auth on the Overall surface and records 1 read', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const seen: { url?: string; headers?: unknown } = {};
  const r = await fetchBenchlm('test-key', TEST_MAP, {
    fetchFn: stubFetch(stubResponse(200, BENCHLM_FIXTURE), seen),
    budgetPath,
    cachePath: path.join(dir, 'cache-benchlm.json'),
    nowMs: NOW_MS,
  });
  assert.equal(
    seen.url,
    'https://data.benchlm.ai/v1/rankings/current?surface=overall&limit=100&offset=0',
  );
  assert.equal(
    (seen.headers as Record<string, string>).Authorization,
    'Bearer test-key',
  );
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.benchlm, 70);
  assert.equal(loadBudget(budgetPath, NOW_MS).benchlm.used, 1);
});

test('BenchLM client: budget exhaustion refuses without calling fetch; 401/429 handled', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const state = emptyBudget(NOW_MS);
  state.benchlm = { used: 250, month: '2026-11' };
  saveBudget(budgetPath, state);
  let called = false;
  const fetchFn: FetchFn = (async () => {
    called = true;
    return stubResponse(200, BENCHLM_FIXTURE);
  }) as FetchFn;
  await assert.rejects(
    () => fetchBenchlm('k', TEST_MAP, { fetchFn, budgetPath, nowMs: NOW_MS }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'budget_exhausted',
  );
  assert.equal(called, false);

  await assert.rejects(
    () =>
      fetchBenchlm('bad', TEST_MAP, {
        fetchFn: stubFetch(stubResponse(401, { error: 'bad key' }), {}),
        budgetPath: path.join(dir, 'b2.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'unauthorized',
  );
  await assert.rejects(
    () =>
      fetchBenchlm('k', TEST_MAP, {
        fetchFn: stubFetch(stubResponse(429, { error: 'slow' }), {}),
        budgetPath: path.join(dir, 'b3.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'rate_limited',
  );
});

test('AA client: paginates the /free list until has_more is false, one budget unit per page', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    const page = url.endsWith('page=1')
      ? {
          intelligence_index_version: 5,
          pagination: { page: 1, total_pages: 2, has_more: true },
          data: [AA_FIXTURE.data[0]],
        }
      : {
          intelligence_index_version: 5,
          pagination: { page: 2, total_pages: 2, has_more: false },
          data: [AA_FIXTURE.data[1]],
        };
    return stubResponse(200, page);
  }) as FetchFn;
  const r = await fetchAa('k', TEST_MAP, {
    fetchFn,
    budgetPath,
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.deepEqual(urls, [
    'https://artificialanalysis.ai/api/v2/language/models/free?page=1',
    'https://artificialanalysis.ai/api/v2/language/models/free?page=2',
  ]);
  assert.equal(r.rawCount, 2);
  assert.equal(r.partial, false);
  assert.equal(loadBudget(budgetPath, NOW_MS).aa.used, 2);
});

// #630: a missing or non-numeric total_pages must not end pagination on
// page 1 while has_more is still true — rows past page 1 were silently
// dropped and the result was recorded as complete.
test('AA client: keeps paging while has_more is true when total_pages is missing (#630)', async () => {
  const dir = tmpDir();
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    if (url.endsWith('page=1')) {
      return stubResponse(200, {
        intelligence_index_version: 5,
        pagination: { page: 1, has_more: true },
        data: [AA_FIXTURE.data[0]],
      });
    }
    return stubResponse(200, {
      intelligence_index_version: 5,
      pagination: { page: 2, has_more: false },
      data: [AA_FIXTURE.data[1]],
    });
  }) as FetchFn;
  const r = await fetchAa('k', TEST_MAP, {
    fetchFn,
    budgetPath: path.join(dir, 'b.json'),
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.deepEqual(urls, [
    'https://artificialanalysis.ai/api/v2/language/models/free?page=1',
    'https://artificialanalysis.ai/api/v2/language/models/free?page=2',
  ]);
  assert.equal(r.rawCount, 2);
  assert.equal(r.partial, false);
});

test('AA client: a string total_pages does not stop pagination while has_more is true (#630)', async () => {
  const dir = tmpDir();
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    const page = Number(url.at(-1));
    return stubResponse(200, {
      intelligence_index_version: 5,
      pagination: { page, total_pages: '2', has_more: page < 2 },
      data: [AA_FIXTURE.data[page - 1]],
    });
  }) as FetchFn;
  const r = await fetchAa('k', TEST_MAP, {
    fetchFn,
    budgetPath: path.join(dir, 'b.json'),
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.deepEqual(urls, [
    'https://artificialanalysis.ai/api/v2/language/models/free?page=1',
    'https://artificialanalysis.ai/api/v2/language/models/free?page=2',
  ]);
  assert.equal(r.rawCount, 2);
  assert.equal(r.partial, false);
});

test('BenchLM client: paginates limit=100 offsets on pagination.nextOffset (live shape)', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    const body = url.includes('offset=0')
      ? {
          items: [
            {
              slug: 'llama-3-3-70b-versatile',
              name: 'Llama 3.3 70B Instruct',
              score: 70,
            },
          ],
          methodology: { version: 'bench-align-v6.0-2026-11-19' },
          dataAsOf: '2026-12-03',
          pagination: { total: 2, nextOffset: 100 },
        }
      : {
          items: [
            {
              slug: 'llama-3-1-8b-instant',
              name: 'Llama 3.1 8B Instruct',
              score: 60,
            },
          ],
          methodology: { version: 'bench-align-v6.0-2026-11-19' },
          pagination: { total: 2, nextOffset: null },
        };
    return stubResponse(200, body);
  }) as FetchFn;
  const r = await fetchBenchlm('k', TEST_MAP, {
    fetchFn,
    budgetPath,
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(urls.length, 2);
  assert.match(urls[1], /offset=100$/);
  assert.equal(r.version, 'benchlm-bench-align-v6.0-2026-11-19');
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.benchlm, 70);
  assert.equal(loadBudget(budgetPath, NOW_MS).benchlm.used, 2);
});

test('canonicalize: freellmapi join rules (versions, org, :free, dates, claude)', () => {
  assert.equal(canonicalize('deepseek-v4.1-flash-1017'), 'deepseek-v4-1-flash');
  assert.equal(
    canonicalize('@cf/meta/Llama-3.3-70B-Instruct (CF)'),
    'meta-llama-3-3-70b-instruct',
  );
  assert.equal(canonicalize('openai:gpt-5'), 'openai-gpt-5');
  assert.equal(canonicalize('claude-5.5-haiku'), 'claude-haiku-5-5');
  assert.notEqual(
    canonicalize('deepseek-v4-flash'),
    canonicalize('deepseek-v4.1-flash'),
  );
});

test('canonical map: builds the seed join automatically, hand map still wins exactly', () => {
  const empty: ModelMap = { aa: {}, benchlm: {}, llmstats: {} };
  const map = buildCanonicalModelMap(empty, [
    {
      platform: 'openrouter',
      modelId: 'meta-llama/llama-3.3-70b-instruct:free',
      displayName: 'Llama 3.3 70B Instruct',
    },
    {
      platform: 'zro',
      modelId: 'deepseek-v4.1-flash-1017',
      displayName: 'DeepSeek V4.1 Flash 1017',
    },
  ]);
  assert.deepEqual(resolveModel(map, 'aa', ['llama-3-3-70b-instruct']), [
    'openrouter:meta-llama/llama-3.3-70b-instruct:free',
  ]);
  assert.deepEqual(resolveModel(map, 'llmstats', ['DeepSeek V4.1 Flash']), [
    'zro:deepseek-v4.1-flash-1017',
  ]);
  // Different variant stays unmatched (v4 ≠ v4.1).
  assert.deepEqual(resolveModel(map, 'llmstats', ['DeepSeek V4 Flash']), []);
});

test('LLM Stats client: one rankings request per category with Bearer + Idempotency-Key, mean score', async () => {
  const urls: string[] = [];
  const seenHeaders: Record<string, unknown>[] = [];
  const fetchFn: FetchFn = (async (
    url: string,
    init?: Record<string, unknown>,
  ) => {
    urls.push(url);
    seenHeaders.push(init?.headers as Record<string, unknown>);
    const category = /category=([a-z_]+)/.exec(url)?.[1] ?? '';
    const body = (LLMSTATS_FIXTURE as Record<string, unknown>)[category] ?? {
      category,
      ranked_at: '2026-12-13T00:00:00.000Z',
      models: [],
    };
    return stubResponse(200, body);
  }) as FetchFn;
  const r = await fetchLlmStats('test-key', TEST_MAP, {
    fetchFn,
    cachePath: path.join(tmpDir(), 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(urls.length, LLMSTATS_CATEGORIES.length);
  assert.match(
    urls[0],
    /^https:\/\/api\.llm-stats\.com\/stats\/v1\/rankings\?category=general&limit=50$/,
  );
  assert.equal(seenHeaders[0].Authorization, 'Bearer test-key');
  assert.equal(
    seenHeaders[0]['Idempotency-Key'],
    'librepool-rankings-2026-11-08-general',
  );
  assert.equal(r.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
  assert.equal(r.partial, false);
});

test('LLM Stats client: missing key throws before any network use', async () => {
  await assert.rejects(
    () =>
      fetchLlmStats('', TEST_MAP, { cachePath: path.join(tmpDir(), 'c.json') }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'missing_key',
  );
});

test('cache: fetchFromCache replays a cached snapshot with no network or budget use', () => {
  const dir = tmpDir();
  const cachePath = path.join(dir, 'cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      source: 'aa',
      fetchedAt: FETCHED_AT,
      payload: AA_FIXTURE,
    }),
  );
  const r = fetchFromCache('aa', cachePath, TEST_MAP)!;
  assert.equal(r.fromCache, true);
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.aa, 45);
  assert.equal(
    fetchFromCache('aa', path.join(dir, 'missing.json'), TEST_MAP),
    null,
  );
});

// ---------------------------------------------------------------------------
// Merge + the served-document invariant
// ---------------------------------------------------------------------------

function fixtureSeed(): SeedCatalog {
  const limits = { rpm: null, rpd: null, tpm: null, tpd: null };
  return {
    version: '2026.11.10',
    models: [
      {
        platform: 'groq',
        modelId: 'llama-3.3-70b-versatile',
        displayName: 'Llama 3.3 70B Versatile',
        intelligenceRank: 120,
        speedRank: 2,
        sizeLabel: 'Large',
        limits,
        monthlyTokenBudget: null,
        contextWindow: 131072,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
        premiumSince: '2026-09-01T00:00:00.000Z',
        benchmarks: {
          aa: 45,
          benchlm: 70,
          benchlmQuality: 'supported',
          llmstats: 55,
          sourceDate: '2026-11-06T00:00:00.000Z',
        },
      },
      {
        platform: 'groq',
        modelId: 'llama-3.1-8b-instant',
        displayName: 'Llama 3.1 8B Instant',
        intelligenceRank: 300,
        speedRank: 1,
        sizeLabel: 'Small',
        limits,
        monthlyTokenBudget: null,
        contextWindow: 131072,
        enabled: true,
        supportsVision: false,
        supportsTools: true,
        premiumSince: '2026-10-01T00:00:00.000Z',
      },
      {
        platform: 'pollinations',
        modelId: 'flux',
        displayName: 'FLUX.1 [schnell]',
        intelligenceRank: 1,
        speedRank: 1,
        sizeLabel: 'Large',
        limits,
        monthlyTokenBudget: null,
        contextWindow: null,
        enabled: true,
        supportsVision: false,
        supportsTools: false,
        modality: 'image',
        premiumSince: '2026-09-01T00:00:00.000Z',
      },
    ],
    quirks: [],
  };
}

test('merge: seed round-trips unchanged except benchmarks/sourceDate; other sources preserved', () => {
  const seed = fixtureSeed();
  const before = JSON.parse(JSON.stringify(seed)) as SeedCatalog;
  const aa = parseAaResponse(AA_FIXTURE, TEST_MAP, FETCHED_AT);
  const benchlm = parseBenchlmResponse(BENCHLM_FIXTURE, TEST_MAP, FETCHED_AT);
  const { seed: merged, changed } = mergeBenchmarks(seed, [aa, benchlm]);

  // Only the two groq rows change; the image model is untouched.
  assert.deepEqual(changed.sort(), [
    'groq:llama-3.1-8b-instant',
    'groq:llama-3.3-70b-versatile',
  ]);
  const untouched = merged.models.find((m) => m.modelId === 'flux')!;
  assert.deepEqual(
    untouched,
    before.models.find((m) => m.modelId === 'flux')!,
  );

  // 3.3-70b: AA 45 (same) + BenchLM 70 (same) — values unchanged, but the
  // sourceDate moves to the newer fetch, so it counts as changed.
  const best = merged.models.find(
    (m) => m.modelId === 'llama-3.3-70b-versatile',
  )!;
  assert.deepEqual(best.benchmarks, {
    aa: 45,
    benchlm: 70,
    benchlmQuality: 'supported',
    llmstats: 55,
    sourceDate: FETCHED_AT,
  });
  // 3.1-8b: fresh AA (slug key) + BenchLM; no prior benchmarks to preserve.
  const small = merged.models.find(
    (m) => m.modelId === 'llama-3.1-8b-instant',
  )!;
  assert.deepEqual(small.benchmarks, {
    aa: 30,
    benchlm: 60,
    benchlmQuality: 'estimated',
    sourceDate: FETCHED_AT,
  });
  // Every non-benchmark field is identical to before.
  for (const m of merged.models) {
    const orig = before.models.find((x) => x.modelId === m.modelId)!;
    const { benchmarks: _a, ...rest } = m;
    const { benchmarks: _b, ...origRest } = orig;
    assert.deepEqual(rest, origRest);
  }
  // The input seed was not mutated.
  assert.deepEqual(seed, before);
});

test('merge: an older incoming sourceDate never rewinds a newer stored date', () => {
  const seed = fixtureSeed();
  const oldFetch: BenchmarkInputs = {
    aa: 46,
    sourceDate: '2026-11-01T00:00:00.000Z',
  };
  const { seed: merged } = mergeBenchmarks(seed, [
    {
      source: 'aa',
      fetchedAt: '2026-11-01T00:00:00.000Z',
      version: 'aa-v5',
      scores: new Map([['groq:llama-3.3-70b-versatile', oldFetch]]),
      unmatched: [],
      unscored: [],
      rawCount: 1,
      matchedCount: 1,
      partial: false,
    },
  ]);
  const m = merged.models.find((x) => x.modelId === 'llama-3.3-70b-versatile')!;
  assert.equal(m.benchmarks?.aa, 46);
  assert.equal(m.benchmarks?.sourceDate, '2026-11-06T00:00:00.000Z');
});

test('merge: identical values produce no change (idempotent re-run)', () => {
  const seed = fixtureSeed();
  const same: BenchmarkInputs = {
    aa: 45,
    benchlm: 70,
    benchlmQuality: 'supported',
    llmstats: 55,
    sourceDate: '2026-11-06T00:00:00.000Z',
  };
  const { changed } = mergeBenchmarks(seed, [
    {
      source: 'aa',
      fetchedAt: '2026-11-06T00:00:00.000Z',
      version: 'aa-v5',
      scores: new Map([['groq:llama-3.3-70b-versatile', same]]),
      unmatched: [],
      unscored: [],
      rawCount: 1,
      matchedCount: 1,
      partial: false,
    },
  ]);
  assert.deepEqual(changed, []);
});

test('served documents contain no benchmarks field after a merge (hard invariant)', () => {
  const seed = fixtureSeed();
  const aa = parseAaResponse(AA_FIXTURE, TEST_MAP, FETCHED_AT);
  const benchlm = parseBenchlmResponse(BENCHLM_FIXTURE, TEST_MAP, FETCHED_AT);
  const llmstats = parseLlmStatsRankings(
    {
      general: {
        ranked_at: FETCHED_AT,
        models: [
          {
            model_id: 'deepseek-v4-1-flash',
            model_name: 'DeepSeek V4.1 Flash',
            conservative_rating: 79.2,
          },
        ],
      },
    },
    TEST_MAP,
    FETCHED_AT,
  );
  const { seed: merged } = mergeBenchmarks(seed, [aa, benchlm, llmstats]);
  const store = new CatalogStore(merged);
  const liveJson = JSON.stringify(
    store.liveDocument(Date.parse('2026-11-08T00:00:00.000Z')),
  );
  const monthlyJson = JSON.stringify(
    store.monthlyDocument(Date.parse('2026-11-08T00:00:00.000Z')),
  );
  for (const json of [liveJson, monthlyJson]) {
    assert.equal(json.includes('benchmarks'), false);
    assert.equal(json.includes('"aa"'), false);
    assert.equal(json.includes('"llmstats"'), false);
    assert.equal(json.includes('"benchlm"'), false);
  }
  // …and the aggregate still folded in: the scored model moved off its seed rank.
  const live = store.liveDocument(Date.parse('2026-11-08T00:00:00.000Z'));
  const ranked = live.models.find(
    (m) => m.modelId === 'llama-3.3-70b-versatile',
  )!;
  assert.notEqual(ranked.intelligenceRank, 120);
});

test('nextSeedVersion: date bump, same-day suffix, always lexicographically greater', () => {
  const t1 = Date.parse('2026-12-13T04:17:00.000Z');
  assert.equal(nextSeedVersion('2026.12.12', t1), '2026.12.13');
  assert.equal(nextSeedVersion('2026.12.13', t1), '2026.12.13.041700');
  const t2 = Date.parse('2026-12-13T09:30:05.000Z');
  assert.equal(nextSeedVersion('2026.12.13.041700', t2), '2026.12.13.093005');
  assert.ok(nextSeedVersion('2026.12.13.041700', t2) > '2026.12.13.041700');
  assert.ok(
    nextSeedVersion(
      '2026.12.13.235959',
      Date.parse('2026-12-14T00:00:01.000Z'),
    ) > '2026.12.13.235959',
  );
});

test('benchlmFreeWindow: parses the Free-tier 403 body (rowsPerRead/rowWindow), ignores other errors', () => {
  assert.deepEqual(
    benchlmFreeWindow(
      'benchlm: HTTP 403 {"code":"data_pro_required","rowsPerRead":25,"rowWindow":100,"total":221}',
    ),
    { limit: 25, maxRows: 100 },
  );
  assert.equal(benchlmFreeWindow('benchlm: HTTP 401 bad key'), null);
});

test('BenchLM client: Free-tier 403 restarts at 25-row pages within the window', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    if (url.includes('limit=100')) {
      return stubResponse(403, {
        error: { code: 'data_pro_required' },
        rowsPerRead: 25,
        rowWindow: 50,
        total: 221,
      });
    }
    const offset = Number(/offset=(\d+)/.exec(url)?.[1] ?? 0);
    const items = [
      {
        slug: 'llama-3-3-70b-versatile',
        name: 'Llama 3.3 70B Instruct',
        score: 70,
      },
    ];
    return stubResponse(200, {
      items,
      pagination: { total: 221, nextOffset: offset + 25 },
    });
  }) as FetchFn;
  const r = await fetchBenchlm('k', TEST_MAP, {
    fetchFn,
    budgetPath,
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.ok(urls[1].includes('limit=25&offset=0'));
  assert.equal(r.partial, true);
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.benchlm, 70);
  // 1 rejected + 2 page requests (offsets 0, 25; window 50 stops the third).
  assert.equal(loadBudget(budgetPath, NOW_MS).benchlm.used, 3);
});

test('BenchLM client: Free-tier restart is not partial when the full listing fits the window', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const fetchFn: FetchFn = (async (url: string) => {
    if (url.includes('limit=100')) {
      return stubResponse(403, {
        code: 'data_pro_required',
        rowsPerRead: 25,
        rowWindow: 100,
        total: 30,
      });
    }
    const offset = Number(/offset=(\d+)/.exec(url)?.[1] ?? 0);
    const count = offset === 0 ? 25 : 5;
    const items = Array.from({ length: count }, (_, i) => ({
      slug: i === 0 ? 'llama-3-3-70b-versatile' : `model-${offset + i}`,
      name: i === 0 ? 'Llama 3.3 70B Instruct' : `Model ${offset + i}`,
      score: 70,
    }));
    return stubResponse(200, {
      items,
      pagination: { total: 30, ...(offset === 0 ? { nextOffset: 25 } : {}) },
    });
  }) as FetchFn;
  const r = await fetchBenchlm('k', TEST_MAP, {
    fetchFn,
    budgetPath,
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(r.partial, false);
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.benchlm, 70);
});

test('BenchLM client: Free window overflow mid-pagination keeps the rows already fetched', async () => {
  const dir = tmpDir();
  const fetchFn: FetchFn = (async (url: string) => {
    if (url.includes('offset=100')) {
      return stubResponse(403, {
        error: { code: 'data_pro_required' },
        rowsPerRead: 25,
        rowWindow: 100,
        total: 221,
      });
    }
    return stubResponse(200, {
      items: [
        {
          slug: 'llama-3-3-70b-versatile',
          name: 'Llama 3.3 70B Instruct',
          score: 70,
        },
      ],
      pagination: { total: 221, nextOffset: 100 },
    });
  }) as FetchFn;
  const r = await fetchBenchlm('k', TEST_MAP, {
    fetchFn,
    budgetPath: path.join(dir, 'b.json'),
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(r.partial, true);
  assert.equal(r.scores.get('groq:llama-3.3-70b-versatile')?.benchlm, 70);
});

test('AA: exact-slug (Max) score is not overwritten by a later canonical variant (Low)', () => {
  const map: ModelMap = {
    aa: { 'gpt-6-luna': 'x:gpt-6-luna' },
    benchlm: {},
    llmstats: {},
  };
  const row = (slug: string, name: string, aa: number) => ({
    slug,
    name,
    evaluations: { artificial_analysis_intelligence_index: aa },
  });
  const maxThenLow = parseAaResponse(
    {
      intelligence_index_version: 5,
      data: [
        row('gpt-6-luna', 'GPT-6 Luna (Max)', 28),
        row('gpt-6-luna-low', 'GPT-6 Luna (Low)', 10),
      ],
    },
    map,
    FETCHED_AT,
  );
  assert.equal(maxThenLow.scores.get('x:gpt-6-luna')?.aa, 28);
  const lowThenMax = parseAaResponse(
    {
      intelligence_index_version: 5,
      data: [
        row('gpt-6-luna-low', 'GPT-6 Luna (Low)', 10),
        row('gpt-6-luna', 'GPT-6 Luna (Max)', 28),
      ],
    },
    map,
    FETCHED_AT,
  );
  assert.equal(lowThenMax.scores.get('x:gpt-6-luna')?.aa, 28);
});

test('candidateKeys: no poison generic keys from :free / /auto remainders', () => {
  const keys = candidateKeys(
    'meta-llama/llama-3.1-8b-instruct:free',
    'Llama 3.1 8B Instruct',
  );
  assert.ok(!keys.includes('free'), keys.join(','));
  assert.ok(keys.includes('llama-3-1-8b-instruct'));
  assert.ok(!candidateKeys('kilo-auto/free').includes('free'));
  assert.ok(!candidateKeys('auto').includes('auto'));
  // provider:model prefix strip still works when the colon precedes any slash.
  assert.ok(candidateKeys('openai:gpt-5').includes('gpt-5'));
});

test('applyEnvFiles: loads BOTH env files, earlier file and shell win per key', () => {
  const dir = tmpDir();
  const a = path.join(dir, 'a.env');
  const b = path.join(dir, 'b.env');
  fs.writeFileSync(a, 'ONLY_A=1\nSHARED=from-a\n');
  fs.writeFileSync(b, 'ONLY_B=2\nSHARED=from-b\nSHELL_ONLY=from-file\n');
  const env: Record<string, string | undefined> = { SHELL_ONLY: 'from-shell' };
  applyEnvFiles([a, b, path.join(dir, 'missing.env')], env);
  assert.equal(env.ONLY_A, '1');
  assert.equal(env.ONLY_B, '2');
  assert.equal(env.SHARED, 'from-a');
  assert.equal(env.SHELL_ONLY, 'from-shell');
  // Empty values never shadow a real value in a later file.
  const c = path.join(dir, 'c.env');
  const d = path.join(dir, 'd.env');
  fs.writeFileSync(c, 'EMPTY=\n');
  fs.writeFileSync(d, 'EMPTY=real\n');
  const env2: Record<string, string | undefined> = {};
  applyEnvFiles([c, d], env2);
  assert.equal(env2.EMPTY, 'real');
});

test('nextSeedVersion: fallback stays strictly greater (same second, earlier clock)', () => {
  const t = Date.parse('2026-12-13T04:17:00.000Z');
  const v1 = nextSeedVersion('2026.12.13.041700', t);
  assert.ok(v1 > '2026.12.13.041700');
  assert.ok(nextSeedVersion(v1, t) > v1);
  assert.ok(nextSeedVersion('2026.12.13.235959', t) > '2026.12.13.235959');
});

test('LLM Stats client: below half the categories fails the source instead of merging a skewed mean', async () => {
  const dir = tmpDir();
  const fetchFn: FetchFn = (async (url: string) => {
    if (url.includes('category=general'))
      return stubResponse(200, LLMSTATS_FIXTURE.general);
    return stubResponse(503, { error: 'down' });
  }) as FetchFn;
  await assert.rejects(
    () =>
      fetchLlmStats('k', TEST_MAP, {
        fetchFn,
        cachePath: path.join(dir, 'c.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError &&
      err.code === 'network_error' &&
      /only 1\/7 categories/.test(err.message),
  );
});

test('LLM Stats client: minority category failures still merge with partial=true', async () => {
  const dir = tmpDir();
  const fetchFn: FetchFn = (async (url: string) => {
    if (url.includes('category=knowledge') || url.includes('category=science'))
      return stubResponse(503, { error: 'down' });
    const category = /category=([a-z_]+)/.exec(url)?.[1] ?? '';
    const body = (LLMSTATS_FIXTURE as Record<string, unknown>)[category] ?? {
      category,
      ranked_at: '2026-12-13T00:00:00.000Z',
      models: [],
    };
    return stubResponse(200, body);
  }) as FetchFn;
  const r = await fetchLlmStats('k', TEST_MAP, {
    fetchFn,
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(r.partial, true);
  assert.equal(r.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
});

// #1130: one category answering HTTP 200 with an error envelope (no `models`
// array) is a failed category, not a poisoned source: the rest still merge and
// the cache never holds the malformed category.
test('LLM Stats client: one malformed 200 category is partial, not fatal, and never cached (#1130)', async () => {
  const dir = tmpDir();
  const cachePath = path.join(dir, 'c.json');
  const fetchFn: FetchFn = (async (url: string) => {
    const category = /category=([a-z_]+)/.exec(url)?.[1] ?? '';
    if (category === 'math')
      return stubResponse(200, { error: 'rate_limited' });
    const body = (LLMSTATS_FIXTURE as Record<string, unknown>)[category] ?? {
      category,
      ranked_at: '2026-12-13T00:00:00.000Z',
      models: [],
    };
    return stubResponse(200, body);
  }) as FetchFn;
  const r = await fetchLlmStats('k', TEST_MAP, {
    fetchFn,
    cachePath,
    nowMs: NOW_MS,
  });
  // Survivors still score the mean they always did (general 40 + reasoning 60).
  assert.equal(r.partial, true);
  assert.equal(r.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as {
    payload: Record<string, unknown>;
  };
  assert.ok(!('math' in cache.payload), Object.keys(cache.payload).join(','));
  // The written cache replays offline without throwing.
  const offline = fetchFromCache('llmstats', cachePath, TEST_MAP)!;
  assert.equal(offline.fromCache, true);
  assert.equal(offline.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
});

test('cache: fetchFromCache drops a malformed LLM Stats category in a pre-fix cache (#1130)', () => {
  const dir = tmpDir();
  const cachePath = path.join(dir, 'cache.json');
  fs.writeFileSync(
    cachePath,
    JSON.stringify({
      source: 'llmstats',
      fetchedAt: FETCHED_AT,
      payload: {
        ...LLMSTATS_FIXTURE,
        math: { error: 'rate_limited' },
        science: { category: 'science', ranked_at: FETCHED_AT, models: [] },
        coding: { category: 'coding', ranked_at: FETCHED_AT, models: [] },
        knowledge: { category: 'knowledge', ranked_at: FETCHED_AT, models: [] },
        writing: { category: 'writing', ranked_at: FETCHED_AT, models: [] },
      },
    }),
  );
  const r = fetchFromCache('llmstats', cachePath, TEST_MAP)!;
  assert.equal(r.fromCache, true);
  assert.equal(r.partial, true);
  // The four empty-but-valid categories contribute nothing; the two good ones
  // still average to the same mean as a clean cache.
  assert.equal(r.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
  // A cache too broken to yield half the categories still fails loudly.
  const badPath = path.join(dir, 'bad.json');
  fs.writeFileSync(
    badPath,
    JSON.stringify({
      source: 'llmstats',
      fetchedAt: FETCHED_AT,
      payload: { general: { error: 'rate_limited' }, math: { nope: true } },
    }),
  );
  assert.throws(
    () => fetchFromCache('llmstats', badPath, TEST_MAP),
    (err: unknown) =>
      err instanceof RankingFetchError &&
      err.code === 'malformed_payload' &&
      /only 0\/7 usable categories/.test(err.message),
  );
});

test('nextSeedVersion: future-dated / nonstandard current versions still strictly increase (no hang)', () => {
  const t = Date.parse('2026-12-13T04:17:00.000Z');
  for (const cur of [
    '2027.01.01',
    '2026.12.14',
    '2026.12.13.99999',
    '2026.12.13~',
    '2026.12.14.041700',
    '2026.12.14.041700~',
  ]) {
    const v = nextSeedVersion(cur, t);
    assert.ok(v > cur, `${cur} -> ${v}`);
  }
});

// T46 / #84: an upstream that always reports has_more: true must not keep the
// AA pagination loop fetching forever; the absolute page cap stops it with a
// partial result.
test('AA client: caps pagination when upstream always reports has_more true (#84)', async () => {
  const dir = tmpDir();
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    return stubResponse(200, {
      intelligence_index_version: 5,
      pagination: { page: Number(url.at(-1)), has_more: true },
      data: [AA_FIXTURE.data[0]],
    });
  }) as FetchFn;
  const budgetPath = path.join(dir, 'b.json');
  const r = await fetchAa('k', TEST_MAP, {
    fetchFn,
    budgetPath,
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(urls.length, 50);
  assert.equal(r.rawCount, 50);
  assert.equal(r.partial, true);
  assert.ok(urls[0].endsWith('page=1'));
  assert.ok(urls[49].endsWith('page=50'));
});

test('AA client: a normal three-page payload fetches three pages and is not partial (#84)', async () => {
  const dir = tmpDir();
  const urls: string[] = [];
  const fetchFn: FetchFn = (async (url: string) => {
    urls.push(url);
    const page = Number(url.at(-1));
    return stubResponse(200, {
      intelligence_index_version: 5,
      pagination: { page, total_pages: 3, has_more: page < 3 },
      data: [AA_FIXTURE.data[page - 1]],
    });
  }) as FetchFn;
  const r = await fetchAa('k', TEST_MAP, {
    fetchFn,
    budgetPath: path.join(dir, 'b.json'),
    cachePath: path.join(dir, 'c.json'),
    nowMs: NOW_MS,
  });
  assert.equal(urls.length, 3);
  assert.equal(r.rawCount, 3);
  assert.equal(r.partial, false);
});

// ---------------------------------------------------------------------------
// Atomic state writes (#256)
// ---------------------------------------------------------------------------

test('budget: an interrupted save keeps the previous loadable budget and cleans the temp file (#256)', (t) => {
  const dir = tmpDir();
  const file = path.join(dir, 'budget.json');
  const oldState = emptyBudget(NOW_MS);
  recordUsage(oldState, 'aa', NOW_MS, 2);
  saveBudget(file, oldState);
  const before = fs.readFileSync(file, 'utf8');

  const next = emptyBudget(NOW_MS);
  recordUsage(next, 'aa', NOW_MS, 9);
  const realWrite = fs.writeFileSync.bind(fs);
  const mock = t.mock.method(fs, 'writeFileSync', ((
    target: fs.PathLike,
    data: string | Uint8Array,
    options?: fs.WriteFileOptions,
  ) => {
    realWrite(
      target,
      typeof data === 'string' ? data.slice(0, 12) : data,
      options,
    );
    throw new Error('injected disk full');
  }) as typeof fs.writeFileSync);
  try {
    assert.throws(() => saveBudget(file, next), /injected disk full/);
  } finally {
    mock.mock.restore();
  }

  assert.equal(fs.readFileSync(file, 'utf8'), before);
  assert.equal(loadBudget(file, NOW_MS).aa.used, 2);
  assert.deepEqual(fs.readdirSync(dir), ['budget.json']);
});

test('cache: an interrupted cache write keeps the old cache, cleans up, and does not fail the fetch (#256)', async (t) => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const cachePath = path.join(dir, 'cache-aa.json');
  const oldCache =
    JSON.stringify({
      source: 'aa',
      fetchedAt: FETCHED_AT,
      payload: { old: true },
    }) + '\n';
  fs.writeFileSync(cachePath, oldCache);

  const realWrite = fs.writeFileSync.bind(fs);
  const mock = t.mock.method(fs, 'writeFileSync', ((
    target: fs.PathLike,
    data: string | Uint8Array,
    options?: fs.WriteFileOptions,
  ) => {
    if (String(target).includes('cache-aa.json')) {
      realWrite(
        target,
        typeof data === 'string' ? data.slice(0, 20) : data,
        options,
      );
      throw new Error('injected disk full');
    }
    return realWrite(target, data, options);
  }) as typeof fs.writeFileSync);
  let result;
  try {
    result = await fetchAa('test-key', TEST_MAP, {
      fetchFn: stubFetch(stubResponse(200, AA_FIXTURE), {}),
      budgetPath,
      cachePath,
      nowMs: NOW_MS,
    });
  } finally {
    mock.mock.restore();
  }

  assert.equal(result.scores.get('groq:llama-3.3-70b-versatile')?.aa, 45);
  assert.equal(fs.readFileSync(cachePath, 'utf8'), oldCache);
  assert.deepEqual(
    fs.readdirSync(dir).filter((name) => name.includes('cache-aa.json')),
    ['cache-aa.json'],
  );
});

test('ranking-fetch: default fetch is bounded by an AbortSignal timeout and classifies it as network_error', async () => {
  const dir = tmpDir();
  const budgetPath = path.join(dir, 'budget.json');
  const originalFetch = globalThis.fetch;
  let sawSignal = false;
  globalThis.fetch = (async (
    _url: string | URL | Request,
    init?: RequestInit,
  ) => {
    const signal = init?.signal;
    if (!(signal instanceof AbortSignal)) {
      throw new Error('fetch was called without a signal');
    }
    sawSignal = true;
    signal.throwIfAborted();
    return await new Promise<Response>((_resolve, reject) => {
      signal.addEventListener(
        'abort',
        () => reject(signal.reason ?? new Error('aborted')),
        { once: true },
      );
    });
  }) as typeof fetch;
  const startedAt = Date.now();
  try {
    await assert.rejects(
      () =>
        fetchAa('test-key', TEST_MAP, {
          budgetPath,
          timeoutMs: 25,
          nowMs: NOW_MS,
        }),
      (err: unknown) =>
        err instanceof RankingFetchError &&
        err.code === 'network_error' &&
        /timeout|abort/i.test(err.message),
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert.equal(sawSignal, true);
  assert.ok(Date.now() - startedAt < 2_000, 'timeout bound fired promptly');
  // A timeout never reached AA, so no request quota unit is consumed.
  assert.equal(fs.existsSync(budgetPath), false);
});
