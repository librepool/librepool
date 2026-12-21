import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { runImageGeneration } from '../../services/media.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runRerank } from '../../services/rerank.js';
import { runModerations } from '../../services/moderation.js';
import { runSearch } from '../../services/search.js';
import { seedSearchEngines } from '../helpers/search-engines.js';
import { stubPublicDns } from '../helpers/dns.js';

// Characterization of the five auxiliary request loggers (media, embeddings,
// rerank, moderation, search) before they share logAuxRequest(). Each writes
// one `requests` row with the same shape (plus media_model_db_id for media)
// and, unlike logRequest(), must not touch request_hourly.

const realFetch = globalThis.fetch;

function addKey(platform: string, baseUrl: string | null = null): number {
  const { encrypted, iv, authTag } = encrypt(`${platform}-test-key`);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1, ?)
  `).run(platform, encrypted, iv, authTag, baseUrl);
  return Number(row.lastInsertRowid);
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

function onlyRequestRow(): Record<string, unknown> {
  const rows = getDb().prepare('SELECT * FROM requests ORDER BY id').all() as Record<string, unknown>[];
  expect(rows).toHaveLength(1);
  return rows[0];
}

function hourlyRows(): number {
  return (getDb().prepare('SELECT COUNT(*) AS n FROM request_hourly').get() as { n: number }).n;
}

describe('auxiliary request logging', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    stubPublicDns('93.184.216.34');
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('media writes media_model_db_id and does not update request_hourly', async () => {
    const keyId = addKey('nvidia');
    getDb().prepare(`
      INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label)
      VALUES ('nvidia', 'black-forest-labs/flux.1-schnell', 'FLUX', 'image', 1, 1, '')
    `).run();
    const mediaModelId = (getDb().prepare(
      "SELECT id FROM media_models WHERE platform = 'nvidia' AND model_id = 'black-forest-labs/flux.1-schnell'",
    ).get() as { id: number }).id;
    globalThis.fetch = vi.fn(async () => jsonResponse({ artifacts: [{ base64: 'AAAA' }] })) as unknown as typeof fetch;

    const out = await runImageGeneration('black-forest-labs/flux.1-schnell', { prompt: 'a cat' });
    expect(out.platform).toBe('nvidia');

    const row = onlyRequestRow();
    expect(row).toEqual({
      id: expect.any(Number),
      platform: 'nvidia',
      model_id: 'black-forest-labs/flux.1-schnell',
      key_id: keyId,
      status: 'success',
      input_tokens: 0,
      output_tokens: 0,
      latency_ms: expect.any(Number),
      error: null,
      created_at: expect.any(String),
      requested_model: null,
      ttfb_ms: null,
      request_type: 'image',
      client_ip: null,
      client_user_agent: null,
      served_model: null,
      client_agent: null,
      caller: null,
      model_db_id: null,
      failure_attribution: null,
      media_model_db_id: mediaModelId,
      attempts_request_id: null,
    });
    expect(hourlyRows()).toBe(0);
  });

  it('embeddings writes provider-reported input tokens and does not update request_hourly', async () => {
    const keyId = addKey('custom', 'https://embeddings.example/v1');
    getDb().prepare(`
      INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
      VALUES ('aux-embed', 'custom', 'aux-embed', 'Aux Embed', 2, 1, 1, '', ?)
    `).run(keyId);
    globalThis.fetch = vi.fn(async () => jsonResponse({
      data: [{ index: 0, embedding: [0.1, 0.2] }],
      usage: { prompt_tokens: 3 },
    })) as unknown as typeof fetch;

    const out = await runEmbeddings('aux-embed', ['hello']);
    expect(out.platform).toBe('custom');

    const row = onlyRequestRow();
    expect(row).toEqual({
      id: expect.any(Number),
      platform: 'custom',
      model_id: 'aux-embed',
      key_id: keyId,
      status: 'success',
      input_tokens: 3,
      output_tokens: 0,
      latency_ms: expect.any(Number),
      error: null,
      created_at: expect.any(String),
      requested_model: null,
      ttfb_ms: null,
      request_type: 'embedding',
      client_ip: null,
      client_user_agent: null,
      served_model: null,
      client_agent: null,
      caller: null,
      model_db_id: null,
      failure_attribution: null,
      media_model_db_id: null,
      attempts_request_id: null,
    });
    expect(hourlyRows()).toBe(0);
  });

  it('rerank writes estimated input tokens and does not update request_hourly', async () => {
    const keyId = addKey('cohere');
    globalThis.fetch = vi.fn(async () => jsonResponse({
      results: [{ index: 0, relevance_score: 1 }],
    })) as unknown as typeof fetch;

    const out = await runRerank('rerank-v3.5', 'query', ['a', 'b']);
    expect(out.platform).toBe('cohere');

    const row = onlyRequestRow();
    expect(row).toEqual({
      id: expect.any(Number),
      platform: 'cohere',
      model_id: 'rerank-v3.5',
      key_id: keyId,
      status: 'success',
      input_tokens: Math.ceil(('query' + 'a' + 'b').length / 4),
      output_tokens: 0,
      latency_ms: expect.any(Number),
      error: null,
      created_at: expect.any(String),
      requested_model: null,
      ttfb_ms: null,
      request_type: 'rerank',
      client_ip: null,
      client_user_agent: null,
      served_model: null,
      client_agent: null,
      caller: null,
      model_db_id: null,
      failure_attribution: null,
      media_model_db_id: null,
      attempts_request_id: null,
    });
    expect(hourlyRows()).toBe(0);
  });

  it('moderation writes a zero-token row and does not update request_hourly', async () => {
    const keyId = addKey('openai');
    globalThis.fetch = vi.fn(async () => jsonResponse({
      id: 'modr-test',
      model: 'omni-moderation-latest',
      results: [{ flagged: false }],
    })) as unknown as typeof fetch;

    const out = await runModerations('omni-moderation-latest', ['hello']);
    expect(out.provider).toBe('openai');

    const row = onlyRequestRow();
    expect(row).toEqual({
      id: expect.any(Number),
      platform: 'openai',
      model_id: 'omni-moderation-latest',
      key_id: keyId,
      status: 'success',
      input_tokens: 0,
      output_tokens: 0,
      latency_ms: expect.any(Number),
      error: null,
      created_at: expect.any(String),
      requested_model: null,
      ttfb_ms: null,
      request_type: 'moderation',
      client_ip: null,
      client_user_agent: null,
      served_model: null,
      client_agent: null,
      caller: null,
      model_db_id: null,
      failure_attribution: null,
      media_model_db_id: null,
      attempts_request_id: null,
    });
    expect(hourlyRows()).toBe(0);
  });

  it('search maps ok to success, falls back to clientAgent, writes search_requests, and does not update request_hourly', async () => {
    const keyId = addKey('exa');
    seedSearchEngines();
    globalThis.fetch = vi.fn(async () => jsonResponse({
      results: [{ title: 'A', url: 'https://a.example', text: 'alpha' }],
    })) as unknown as typeof fetch;

    const query = 'what is the weather';
    const out = await runSearch(query, { clientAgent: 'dashboard' });
    expect(out.provider).toBe('exa');

    const row = onlyRequestRow();
    expect(row).toEqual({
      id: expect.any(Number),
      platform: 'exa',
      model_id: 'exa-search',
      key_id: keyId,
      status: 'success',
      input_tokens: Math.ceil(query.length / 4),
      output_tokens: 0,
      latency_ms: expect.any(Number),
      error: null,
      created_at: expect.any(String),
      requested_model: null,
      ttfb_ms: null,
      request_type: 'search',
      client_ip: null,
      client_user_agent: null,
      served_model: null,
      client_agent: 'dashboard',
      caller: null,
      model_db_id: null,
      failure_attribution: null,
      media_model_db_id: null,
      attempts_request_id: null,
    });
    const searchRow = getDb().prepare('SELECT * FROM search_requests').get() as Record<string, unknown>;
    expect(searchRow).toEqual({
      id: expect.any(Number),
      engine_id: 'exa-search',
      platform: 'exa',
      key_id: keyId,
      status: 'ok',
      latency_ms: expect.any(Number),
      result_count: 1,
      client_agent: 'dashboard',
      error: null,
      created_at: expect.any(String),
    });
    expect(hourlyRows()).toBe(0);
  });
});
