// Repro for issue #1130: one malformed category payload (HTTP 200, error
// envelope without `models`) fails the whole source even though 6/7 >= min.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  fetchLlmStats,
  LLMSTATS_CATEGORIES,
  type FetchFn,
  type MinimalResponse,
  type ModelMap,
} from './ranking-fetch.ts';

const FETCHED_AT = '2026-11-08T00:00:00.000Z';
const NOW_MS = Date.parse(FETCHED_AT);

const TEST_MAP: ModelMap = {
  version: 'test',
  aa: {},
  benchlm: {},
  llmstats: {
    'DeepSeek V4.1 Flash': ['zro:deepseek-v4.1-flash'],
  },
};

const goodCategory = {
  category: 'x',
  ranked_at: '2026-12-13T00:00:00.000Z',
  models: [
    {
      model_id: 'deepseek-v4-1-flash',
      model_name: 'DeepSeek V4.1 Flash',
      conservative_rating: 50,
    },
  ],
};

function stubResponse(status: number, body: unknown): MinimalResponse {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => JSON.parse(text) as unknown,
    text: async () => text,
  };
}

const fetchFn: FetchFn = (async (url: string) => {
  const category = /category=([a-z_]+)/.exec(url)?.[1] ?? '';
  if (category === 'math') return stubResponse(200, { error: 'rate_limited' });
  return stubResponse(200, { ...goodCategory, category });
}) as FetchFn;

const cachePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'repro-')), 'c.json');
try {
  const r = await fetchLlmStats('k', TEST_MAP, { fetchFn, cachePath, nowMs: NOW_MS });
  console.log('NO THROW: partial =', r.partial, 'scores =', r.scores.size);
  assert.equal(r.partial, true);
  assert.equal(r.scores.get('zro:deepseek-v4.1-flash')?.llmstats, 50);
  const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  assert.ok(!('math' in cache.payload));
  console.log('cache categories:', Object.keys(cache.payload).join(','));
  console.log('PASS: malformed category treated like a failed fetch');
} catch (err) {
  console.log('THREW:', (err as Error).message);
  if (fs.existsSync(cachePath)) {
    const cache = JSON.parse(fs.readFileSync(cachePath, 'utf8'));
    console.log('cache written with categories:', Object.keys(cache.payload).join(','));
  }
  process.exitCode = 1;
}
void LLMSTATS_CATEGORIES;
