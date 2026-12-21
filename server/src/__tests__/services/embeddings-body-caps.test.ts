import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { stubPublicDns } from '../helpers/dns.js';

const realFetch = globalThis.fetch;

// One shared 8 MiB chunk keeps the streaming mid-stream cap test fast: the
// reader counts bytes without copying until it aborts.
const OVERSIZED_CHUNK = new Uint8Array(8 * 1024 * 1024).fill(32);

function addKey(platform: string, raw = 'test-key'): number {
  const { encrypted, iv, authTag } = encrypt(raw);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
  return Number(row.lastInsertRowid);
}

function addCustomKey(baseUrl: string): number {
  const { encrypted, iv, authTag } = encrypt('test-key');
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', 'test', ?, ?, ?, 'healthy', 1, ?)
  `).run(encrypted, iv, authTag, baseUrl);
  return Number(row.lastInsertRowid);
}

const vector = (dims: number) => Array(dims).fill(0.1);

interface AdapterCase {
  name: string;
  platform: string;
  modelId: string;
  family: string;
  dimensions: number;
  key?: string;
  custom?: boolean;
  body: unknown;
}

const CASES: AdapterCase[] = [
  {
    name: 'openAiStyleEmbed',
    platform: 'custom',
    modelId: 'cap-embed-v1',
    family: 'cap-openai-style',
    dimensions: 2,
    custom: true,
    body: { data: [{ index: 0, embedding: vector(2) }], usage: { prompt_tokens: 3 } },
  },
  {
    name: 'freeInferenceEmbed',
    platform: 'freeinference',
    modelId: 'bge-m3',
    family: 'cap-freeinference',
    dimensions: 1024,
    body: { model: 'bge-m3', data: [{ index: 0, embedding: vector(1024) }], usage: { prompt_tokens: 3 } },
  },
  {
    name: 'cloudflareEmbeddingGemma2',
    platform: 'cloudflare',
    modelId: '@cf/google/embeddinggemma-2',
    family: 'cap-cloudflare-gemma2',
    dimensions: 768,
    key: 'acct-123:cf-token',
    body: {
      success: true,
      result: { model: '@cf/google/embeddinggemma-2', data: [{ index: 0, embedding: vector(768) }], usage: { prompt_tokens: 3 } },
    },
  },
  {
    name: 'Roboflow CLIP',
    platform: 'roboflow',
    modelId: 'clip/RN50',
    family: 'cap-roboflow',
    dimensions: 1024,
    body: { resolved_model: { model_id: 'clip/RN50' }, embeddings: [vector(1024)] },
  },
  {
    name: 'FreeAI',
    platform: 'freeai',
    modelId: 'bge-m3',
    family: 'cap-freeai',
    dimensions: 1024,
    body: { model: 'bge-m3', dimensions: 1024, count: 1, embeddings: [vector(1024)], tokens_used: 3 },
  },
  {
    name: 'huggingface raw vectors',
    platform: 'huggingface',
    modelId: 'cap/hf-model',
    family: 'cap-huggingface',
    dimensions: 2,
    body: [vector(2)],
  },
  {
    name: 'Cohere',
    platform: 'cohere',
    modelId: 'embed-cap-v1',
    family: 'cap-cohere',
    dimensions: 2,
    body: { embeddings: { float: [vector(2)] }, meta: { billed_units: { input_tokens: 3 } } },
  },
];

function seedCase(c: AdapterCase): void {
  const keyId = c.custom ? addCustomKey('http://127.0.0.1:8184/v1') : addKey(c.platform, c.key ?? 'test-key');
  getDb().prepare(`
    INSERT INTO embedding_models
      (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES (?, ?, ?, ?, ?, 1, 1, '', ?)
  `).run(c.family, c.platform, c.modelId, c.name, c.dimensions, c.custom ? keyId : null);
}

function oversizedDeclaredResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'content-length': String(300 * 1024 * 1024),
    },
  });
}

function oversizedStreamResponse(body: unknown) {
  let pulls = 0;
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > 40) {
        controller.close();
        return;
      }
      controller.enqueue(OVERSIZED_CHUNK);
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = new Response(stream, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  // Simulate the old uncapped success path: on unmodified code this rejects
  // immediately instead of buffering hundreds of megabytes in the test.
  Object.defineProperty(response, 'json', {
    value: async () => { throw new Error('uncapped json read'); },
  });
  return {
    response,
    body,
    pulls: () => pulls,
    cancelled: () => cancelled,
  };
}

describe('embeddings response body ceilings (#353)', () => {
  beforeEach(() => {
    stubPublicDns();
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
    getDb().close();
  });

  it.each(CASES)('$name rejects an oversized declared body before parsing', async (c) => {
    seedCase(c);
    globalThis.fetch = vi.fn(async () => oversizedDeclaredResponse(c.body)) as unknown as typeof fetch;

    const err = await runEmbeddings(c.family, ['hello']).catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toMatch(/too large/i);
  });

  it.each(CASES)('$name cancels an oversized streamed body and returns a typed 502', async (c) => {
    seedCase(c);
    const streamed = oversizedStreamResponse(c.body);
    globalThis.fetch = vi.fn(async () => streamed.response) as unknown as typeof fetch;

    const err = await runEmbeddings(c.family, ['hello']).catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toMatch(/too large/i);
    expect(streamed.cancelled()).toBe(true);
    expect(streamed.pulls()).toBeLessThanOrEqual(30);
  });

  it.each(CASES)('$name still accepts a within-cap success body', async (c) => {
    seedCase(c);
    globalThis.fetch = vi.fn(async () => Response.json(c.body)) as unknown as typeof fetch;

    const out = await runEmbeddings(c.family, ['hello']);

    expect(out.platform).toBe(c.platform);
    expect(out.dimensions).toBe(c.dimensions);
  });

  it('cancels an oversized upstream error body and keeps its message prefix (#93)', async () => {
    const c = CASES.find(entry => entry.platform === 'huggingface')!;
    seedCase(c);
    const chunk = new Uint8Array(16 * 1024).fill(69);
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 20) { controller.close(); return; }
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    globalThis.fetch = vi.fn(async () => new Response(stream, { status: 500, headers: { 'content-type': 'text/plain' } })) as unknown as typeof fetch;

    const err = await runEmbeddings(c.family, ['hello']).catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toMatch(/EEEE/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(5);
  });

  it('propagates an abort during a capped body read instead of reporting malformed embeddings', async () => {
    const c = CASES.find(entry => entry.platform === 'freeinference')!;
    seedCase(c);
    const abort = new Error('The operation was aborted');
    abort.name = 'AbortError';
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(abort);
      },
    });
    globalThis.fetch = vi.fn(async () => new Response(stream, { status: 200 })) as unknown as typeof fetch;

    const err = await runEmbeddings(c.family, ['hello']).catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toMatch(/aborted/i);
    expect(err.message).not.toMatch(/malformed|too large/i);
  });

  describe('non-JSON 200 success bodies (#85)', () => {
    const PARSED_CASES = CASES.filter(c => [
      'openAiStyleEmbed', 'cloudflareEmbeddingGemma2', 'huggingface raw vectors', 'Cohere',
    ].includes(c.name));

    it.each(PARSED_CASES.flatMap(c => [
      [`${c.name} HTML`, c, '<!DOCTYPE html><html><body>gateway error</body></html>'] as const,
      [`${c.name} truncated JSON`, c, '{"data":[{"index":0'] as const,
    ]))('%s rejects as a typed 502 naming the platform', async (_label, c, body) => {
      seedCase(c);
      globalThis.fetch = vi.fn(async () => new Response(body, {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

      const err = await runEmbeddings(c.family, ['hello']).catch(e => e);

      expect(err).not.toBeInstanceOf(SyntaxError);
      expect(err).toMatchObject({ status: 502 });
      expect(err.message).toMatch(new RegExp(c.platform, 'i'));
      expect(err.message).toMatch(/non-JSON/i);
      expect(err.message).not.toMatch(/Unexpected token|Unexpected end of JSON|JSON at position/);
    });
  });
});
