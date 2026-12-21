// #240: every non-chat `requests` writer must update request_hourly and the
// lifetime counters in settings, so analytics summary/timeline, MCP usage and
// Wrapped agree with the raw request rows (and survive raw-row pruning).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { registerCustomMediaModel } from '../../services/custom-media-register.js';
import { runImageGeneration } from '../../services/media.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { stubPublicDns } from '../helpers/dns.js';
import { seedSearchEngines } from '../helpers/search-engines.js';

const realFetch = globalThis.fetch;
let app: Express;
let dashToken = '';

async function call(path: string, init: RequestInit = {}, auth: 'api' | 'dash' = 'api') {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const token = auth === 'dash' ? dashToken : getUnifiedApiKey();
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(init.headers ?? {}),
    },
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

function addKey(platform: string, baseUrl: string | null = null): number {
  const { encrypted, iv, authTag } = encrypt(`${platform}-agg-key`);
  const row = baseUrl === null
    ? getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, 'agg', ?, ?, ?, 'healthy', 1)
      `).run(platform, encrypted, iv, authTag)
    : getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
        VALUES (?, 'agg', ?, ?, ?, 'healthy', 1, ?)
      `).run(platform, encrypted, iv, authTag, baseUrl);
  return Number(row.lastInsertRowid);
}

function rpcPayload(body: any): any {
  expect(body.result?.content?.[0]?.type).toBe('text');
  return JSON.parse(body.result.content[0].text);
}

function rawTotals() {
  return getDb().prepare(`
    SELECT COUNT(*) AS requests,
           COALESCE(SUM(input_tokens), 0) AS inputTokens,
           COALESCE(SUM(output_tokens), 0) AS outputTokens
    FROM requests
  `).get() as { requests: number; inputTokens: number; outputTokens: number };
}

async function driveAllNonChatLoggers() {
  // Embeddings and rerank share one healthy custom endpoint; media uses a
  // registered custom image model on the same key.
  const customKeyId = addKey('custom', 'http://agg.test/v1');
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES ('agg-embed', 'custom', 'agg-embed', 'Agg Embed', 2, 1, 1, '', ?)
  `).run(customKeyId);
  registerCustomMediaModel(getDb(), customKeyId, {
    modelId: 'agg-image', displayName: 'Agg Image', modality: 'image',
  });
  // Search engine catalog row + key.
  seedSearchEngines();
  addKey('tavily');
  // Moderation key.
  addKey('openai');
  // Specialist text catalog row (routed through OVH's chat endpoint).
  applyCatalog(getDb(), {
    version: '2099.01.01', generatedAt: new Date().toISOString(), tier: 'live', models: [], quirks: [],
    specialistTextModels: [{
      platform: 'ovh', modelId: 'Olala-v1.0-translate',
      displayName: 'Olala translate', enabled: true, task: 'translation',
    }],
  });

  globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.includes('agg.test/v1/embeddings')) {
      return Response.json({ data: [{ index: 0, embedding: [0.1, 0.2] }], usage: { prompt_tokens: 11 } });
    }
    if (url.includes('agg.test/v1/rerank')) {
      return Response.json({ results: [{ index: 0, relevance_score: 0.9 }] });
    }
    if (url.includes('agg.test/v1/images/generations')) {
      return Response.json({ data: [{ url: 'https://example.test/image.png' }] });
    }
    if (url.endsWith('/search')) {
      return Response.json({ results: [{ title: 'T', url: 'https://t.example', content: 'c', score: 0.5 }] });
    }
    if (url.includes('/moderations')) {
      return Response.json({ id: 'modr-agg', model: 'omni-moderation-latest', results: [{ flagged: false }] });
    }
    if (url.includes('ovh.net')) {
      const body = JSON.parse(String(init?.body ?? '{}'));
      return Response.json({ model: body.model, choices: [{ message: { content: 'Bonjour' } }] });
    }
    throw new Error(`unexpected upstream URL: ${url}`);
  }) as unknown as typeof fetch;

  expect((await call('/v1/embeddings', {
    method: 'POST', body: JSON.stringify({ model: 'agg-embed', input: 'hello world' }),
  })).status).toBe(200);
  expect((await call('/v1/search', {
    method: 'POST', body: JSON.stringify({ query: 'hello world' }),
  })).status).toBe(200);
  expect((await call('/v1/rerank', {
    method: 'POST', body: JSON.stringify({ query: 'hello', documents: ['a', 'b'], top_n: 1 }),
  })).status).toBe(200);
  expect((await call('/v1/moderations', {
    method: 'POST', body: JSON.stringify({ input: 'hello' }),
  })).status).toBe(200);
  const image = await runImageGeneration('agg-image', { prompt: 'a cat' });
  expect(image.images).toHaveLength(1);
  expect((await call('/v1/text/translate', {
    method: 'POST',
    body: JSON.stringify({
      model: 'Olala-v1.0-translate', input: 'Hello', source_language: 'en', target_language: 'fr',
    }),
  })).status).toBe(200);
}

describe('non-chat request loggers update analytics aggregates (#240)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    stubPublicDns('93.184.216.34');
    app = createApp();
    dashToken = mintDashboardToken();
    setSetting('enable_mcp', '1');
    process.env.WRAPPED_ENABLED = 'true';
    process.env.WRAPPED_START = '2026-01-01';
    process.env.WRAPPED_END = '2026-12-31';
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
    delete process.env.WRAPPED_ENABLED;
    delete process.env.WRAPPED_START;
    delete process.env.WRAPPED_END;
  });

  it('summary, timeline, MCP usage and Wrapped equal the raw non-chat request sums', async () => {
    await driveAllNonChatLoggers();

    const rows = getDb().prepare('SELECT request_type FROM requests ORDER BY id').all() as Array<{ request_type: string }>;
    expect(rows.map(r => r.request_type).sort()).toEqual(['embedding', 'image', 'moderation', 'rerank', 'search', 'translation']);
    const raw = rawTotals();
    expect(raw.requests).toBe(6);
    expect(raw.inputTokens).toBeGreaterThan(0);

    for (const range of ['24h', 'all']) {
      const summary = await call(`/api/analytics/summary?range=${range}`, {}, 'dash');
      expect(summary.status).toBe(200);
      expect(summary.body.totalRequests, `summary ${range}`).toBe(raw.requests);
      expect(summary.body.totalInputTokens, `summary ${range}`).toBe(raw.inputTokens);
      expect(summary.body.totalOutputTokens, `summary ${range}`).toBe(raw.outputTokens);
    }

    const timeline = await call('/api/analytics/timeline?range=24h', {}, 'dash');
    expect(timeline.status).toBe(200);
    expect(timeline.body.reduce((sum: number, b: any) => sum + b.requests, 0)).toBe(raw.requests);
    expect(timeline.body.reduce((sum: number, b: any) => sum + b.inputTokens, 0)).toBe(raw.inputTokens);
    expect(timeline.body.reduce((sum: number, b: any) => sum + b.outputTokens, 0)).toBe(raw.outputTokens);

    const mcp = await call('/mcp', {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'usage_summary', arguments: { range: '24h' } },
      }),
    });
    const usage = rpcPayload(mcp.body);
    expect(usage.requests).toBe(raw.requests);
    expect(usage.input_tokens).toBe(raw.inputTokens);
    expect(usage.output_tokens).toBe(raw.outputTokens);

    const wrapped = await call('/api/analytics/wrapped/video/preview?locale=en', {}, 'dash');
    expect(wrapped.status).toBe(200);
    expect(wrapped.body.payload.totals).toMatchObject({
      requests: raw.requests,
      inputTokens: raw.inputTokens,
      outputTokens: raw.outputTokens,
    });
  });

  it('aggregates for non-chat traffic survive raw-row pruning', async () => {
    await driveAllNonChatLoggers();
    const raw = rawTotals();
    getDb().prepare('DELETE FROM requests').run();
    expect(rawTotals().requests).toBe(0);

    for (const range of ['24h', 'all']) {
      const summary = await call(`/api/analytics/summary?range=${range}`, {}, 'dash');
      expect(summary.body.totalRequests, `summary ${range}`).toBe(raw.requests);
      expect(summary.body.totalInputTokens, `summary ${range}`).toBe(raw.inputTokens);
      expect(summary.body.totalOutputTokens, `summary ${range}`).toBe(raw.outputTokens);
    }

    const timeline = await call('/api/analytics/timeline?range=24h', {}, 'dash');
    expect(timeline.body.reduce((sum: number, b: any) => sum + b.requests, 0)).toBe(raw.requests);
    expect(timeline.body.reduce((sum: number, b: any) => sum + b.inputTokens, 0)).toBe(raw.inputTokens);
    expect(timeline.body.reduce((sum: number, b: any) => sum + b.outputTokens, 0)).toBe(raw.outputTokens);

    const mcp = await call('/mcp', {
      method: 'POST',
      body: JSON.stringify({
        jsonrpc: '2.0', id: 2, method: 'tools/call',
        params: { name: 'usage_summary', arguments: { range: '24h' } },
      }),
    });
    const usage = rpcPayload(mcp.body);
    expect(usage.requests).toBe(raw.requests);
    expect(usage.input_tokens).toBe(raw.inputTokens);
    expect(usage.output_tokens).toBe(raw.outputTokens);
    // Wrapped's per-model detail intentionally needs raw rows (it returns null
    // once the raw log is pruned to nothing), so its totals are checked above
    // before pruning; the hourly rollup it reads survived here.
  });
});
