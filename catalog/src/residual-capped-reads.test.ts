import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  fetchAa,
  RankingFetchError,
  type FetchFn,
  type MinimalResponse,
  type ModelMap,
} from './ranking-fetch.ts';
import { probeServing } from './scraper.ts';
import { OpenAICompatibleScraper } from './scrapers/openai-compatible.ts';

const NOW_MS = Date.parse('2026-11-08T00:00:00.000Z');
const TEST_MAP: ModelMap = {
  version: 'test',
  aa: {},
  benchlm: {},
  llmstats: {},
};

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'residual-capped-reads-'));
}

interface StreamedResponse {
  response: Response;
  pulled: () => number;
  cancelled: () => boolean;
}

function streamedJsonResponse(
  prefix: string,
  chunks: number,
  chunkSize: number,
  status = 200,
): StreamedResponse {
  const encoder = new TextEncoder();
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(prefix));
    },
    pull(controller) {
      if (pulled >= chunks) {
        controller.enqueue(encoder.encode('"}'));
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(encoder.encode('a'.repeat(chunkSize)));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
    pulled: () => pulled,
    cancelled: () => cancelled,
  };
}

test('ranking fetch: oversized success JSON throws malformed_payload and cancels the stream (#131)', async () => {
  const stream = streamedJsonResponse(
    '{"intelligence_index_version":5,"pagination":{"page":1,"total_pages":1,"has_more":false},"data":[],"padding":"',
    12,
    1024 * 1024,
  );
  const fetchFn: FetchFn = (async () =>
    stream.response as unknown as MinimalResponse) as FetchFn;

  await assert.rejects(
    () =>
      fetchAa('test-key', TEST_MAP, {
        fetchFn,
        budgetPath: path.join(tmpDir(), 'budget.json'),
        cachePath: path.join(tmpDir(), 'cache.json'),
        nowMs: NOW_MS,
      }),
    (err: unknown) =>
      err instanceof RankingFetchError && err.code === 'malformed_payload',
  );
  assert.equal(stream.cancelled(), true);
  assert.ok(
    stream.pulled() < 12,
    `expected early cancel, pulled ${stream.pulled()} chunks`,
  );
});

test('ranking fetch: streamed under-cap success parses identically (#131)', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        encoder.encode('{"intelligence_index_version":5,"pagination":'),
      );
      controller.enqueue(
        encoder.encode(
          '{"page":1,"total_pages":1,"has_more":false},"data":[]}',
        ),
      );
      controller.close();
    },
  });
  const response = new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
  const fetchFn: FetchFn = (async () =>
    response as unknown as MinimalResponse) as FetchFn;

  const result = await fetchAa('test-key', TEST_MAP, {
    fetchFn,
    budgetPath: path.join(tmpDir(), 'budget.json'),
    nowMs: NOW_MS,
  });
  assert.equal(result.version, 'aa-v5');
});

test('ranking fetch: oversized error body is truncated to the prefix and cancelled (#131)', async () => {
  const encoder = new TextEncoder();
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('error-start '));
    },
    pull(controller) {
      if (pulled >= 20) {
        controller.close();
        return;
      }
      pulled += 1;
      controller.enqueue(encoder.encode('e'.repeat(4096)));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(body, { status: 500 });
  const fetchFn: FetchFn = (async () =>
    response as unknown as MinimalResponse) as FetchFn;

  let caught: unknown;
  try {
    await fetchAa('test-key', TEST_MAP, {
      fetchFn,
      budgetPath: path.join(tmpDir(), 'budget.json'),
      nowMs: NOW_MS,
    });
  } catch (err) {
    caught = err;
  }

  assert.ok(caught instanceof RankingFetchError);
  assert.equal(caught.code, 'http_error');
  assert.match(caught.message, /error-start /);
  assert.ok(caught.message.length < 2000, 'error message must stay bounded');
  assert.equal(cancelled, true);
  assert.ok(pulled < 20, `expected early prefix read, pulled ${pulled} chunks`);
});

test('serving probe: oversized 2xx body becomes unverified and cancels the stream (#131)', async () => {
  const stream = streamedJsonResponse(
    '{"choices":[{"message":{"content":"hi"}}],"padding":"',
    12,
    256 * 1024,
  );
  const fetchImpl = (async () => stream.response) as unknown as typeof fetch;

  const result = await probeServing(
    'https://example.com/v1',
    'x:free',
    'sk-test-key',
    fetchImpl,
  );

  assert.equal(result.level, 'unverified');
  assert.match(result.detail, /no choices/);
  assert.equal(stream.cancelled(), true);
  assert.ok(
    stream.pulled() < 12,
    `expected early cancel, pulled ${stream.pulled()} chunks`,
  );
});

test('openai-compatible scraper: oversized model list fails as no usable data and cancels (#131)', async () => {
  const stream = streamedJsonResponse(
    '{"data":[{"id":"free-model","padding":"',
    12,
    1024 * 1024,
  );
  const fetchImpl = (async () => stream.response) as unknown as typeof fetch;
  const scraper = new OpenAICompatibleScraper({
    platform: 'test',
    baseUrl: 'https://example.com/v1',
    freeFilter: () => true,
    fetchImpl,
    robotsCheck: false,
  });

  await assert.rejects(
    () => (scraper as unknown as OpenAICompatibleScraper).fetchFreeList(),
    /no usable "data" array/,
  );
  assert.equal(stream.cancelled(), true);
  assert.ok(
    stream.pulled() < 12,
    `expected early cancel, pulled ${stream.pulled()} chunks`,
  );
});

test('openai-compatible scraper: under-cap streamed model list still parses (#131)', async () => {
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('{"data":[{"id":"free-model"}]}'));
      controller.close();
    },
  });
  const fetchImpl = (async () =>
    new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as unknown as typeof fetch;
  const scraper = new OpenAICompatibleScraper({
    platform: 'test',
    baseUrl: 'https://example.com/v1',
    freeFilter: () => true,
    fetchImpl,
    robotsCheck: false,
  });

  const { freeIds } = await (
    scraper as unknown as OpenAICompatibleScraper
  ).fetchFreeList();
  assert.deepEqual(freeIds, ['free-model']);
});
