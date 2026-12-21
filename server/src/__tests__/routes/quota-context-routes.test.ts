import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { encrypt } from '../../lib/crypto.js';
import { getDb, getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';
import { recordQuotaObservation } from '../../services/provider-quota.js';

async function post(app: Express, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await response.text();
  server.close();
  return { status: response.status, text, headers: response.headers };
}

function insertKey(platform: string, secret = `key-${platform}`): number {
  const { encrypted, iv, authTag } = encrypt(secret);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'quota-context-test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag).lastInsertRowid);
}

function quotaHeaders(remaining = 99): Record<string, string> {
  return {
    'x-ratelimit-limit-requests': '100',
    'x-ratelimit-remaining-requests': String(remaining),
    'x-ratelimit-reset-requests': '60s',
  };
}

function completionJson(content: string): string {
  return JSON.stringify({
    id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
    choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
  });
}

function streamBody(content: string): string {
  return [
    `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: { content }, finish_reason: null }] })}`,
    `data: ${JSON.stringify({ id: 'x', object: 'chat.completion.chunk', created: 1, model: 'm', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}`,
    'data: [DONE]',
    '',
  ].join('\n\n');
}

function mockUpstream(handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>) {
  const originalFetch = global.fetch;
  vi.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    const url = typeof input === 'string' ? input : input.toString();
    if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
      return originalFetch(input, init);
    }
    return handler(url, init);
  });
}

function mockGroq(mode: 'json' | 'stream', remaining = 99) {
  mockUpstream(() => mode === 'stream'
    ? new Response(streamBody('Hello'), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', ...quotaHeaders(remaining) },
      })
    : new Response(completionJson('Hello'), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...quotaHeaders(remaining) },
      }));
}

function quotaStateRows() {
  return getDb().prepare(`
    SELECT platform, key_id, quota_pool_key, metric, limit_value, remaining_value
      FROM provider_quota_state
     ORDER BY platform, metric
  `).all() as Array<{
    platform: string; key_id: number; quota_pool_key: string; metric: string;
    limit_value: number | null; remaining_value: number | null;
  }>;
}

function quotaObservationKeyIds() {
  return getDb().prepare('SELECT key_id FROM provider_quota_observations ORDER BY id')
    .all() as Array<{ key_id: number }>;
}

describe('provider quota observations use the serving key on every inference surface (#158)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    for (const table of [
      'api_keys', 'requests', 'provider_quota_state', 'provider_quota_observations',
      'rate_limit_usage', 'rate_limit_cooldowns',
    ]) {
      db.prepare(`DELETE FROM ${table}`).run();
    }
    setSetting('ollama_emulation', 'open-loopback');
  });

  afterEach(() => vi.restoreAllMocks());

  it('/v1/messages non-stream records quota observations under the real key', async () => {
    const keyId = insertKey('groq');
    mockGroq('json', 99);

    const { status } = await post(app, '/v1/messages', {
      model: 'claude-3-5-sonnet-20241022', max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' });
    expect(status).toBe(200);

    expect(quotaStateRows()).toEqual([{
      platform: 'groq', key_id: keyId, quota_pool_key: 'groq::account',
      metric: 'requests', limit_value: 100, remaining_value: 99,
    }]);
    expect(quotaObservationKeyIds().length).toBeGreaterThan(0);
    expect(quotaObservationKeyIds().every(row => row.key_id === keyId)).toBe(true);
  });

  it('/v1/messages streaming records quota observations under the real key', async () => {
    const keyId = insertKey('groq');
    mockGroq('stream', 98);

    const { status } = await post(app, '/v1/messages', {
      model: 'claude-3-5-sonnet-20241022', max_tokens: 64, stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    }, { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' });
    expect(status).toBe(200);

    expect(quotaStateRows()).toEqual([{
      platform: 'groq', key_id: keyId, quota_pool_key: 'groq::account',
      metric: 'requests', limit_value: 100, remaining_value: 98,
    }]);
  });

  it('Ollama /api/chat non-stream and streaming record observations under the real key', async () => {
    const keyId = insertKey('groq');

    mockGroq('json', 97);
    const nonStream = await post(app, '/api/chat', {
      model: 'auto', stream: false,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(nonStream.status).toBe(200);
    expect(quotaStateRows()).toEqual([{
      platform: 'groq', key_id: keyId, quota_pool_key: 'groq::account',
      metric: 'requests', limit_value: 100, remaining_value: 97,
    }]);

    vi.restoreAllMocks();
    mockGroq('stream', 96);
    const streaming = await post(app, '/api/chat', {
      model: 'auto', stream: true,
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(streaming.status).toBe(200);
    expect(quotaStateRows()).toEqual([{
      platform: 'groq', key_id: keyId, quota_pool_key: 'groq::account',
      metric: 'requests', limit_value: 100, remaining_value: 96,
    }]);
  });

  it('Gemini generateContent and streamGenerateContent record observations under the real key', async () => {
    const keyId = insertKey('groq');
    const headers = { 'x-goog-api-key': getUnifiedApiKey() };
    const body = { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] };

    mockGroq('json', 95);
    const nonStream = await post(app, '/v1beta/models/gemini-2.5-flash:generateContent', body, headers);
    expect(nonStream.status).toBe(200);
    expect(quotaStateRows()).toEqual([{
      platform: 'groq', key_id: keyId, quota_pool_key: 'groq::account',
      metric: 'requests', limit_value: 100, remaining_value: 95,
    }]);

    vi.restoreAllMocks();
    mockGroq('stream', 94);
    const streaming = await post(app, '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse', body, headers);
    expect(streaming.status).toBe(200);
    expect(quotaStateRows()).toEqual([{
      platform: 'groq', key_id: keyId, quota_pool_key: 'groq::account',
      metric: 'requests', limit_value: 100, remaining_value: 94,
    }]);
  });

  it('refuses to write quota observations without a real key id', () => {
    expect(recordQuotaObservation({
      platform: 'groq', limit: 100, remaining: 99, source: 'header',
    })).toBeNull();
    expect(recordQuotaObservation({
      platform: 'groq', keyId: 0, limit: 100, remaining: 99, source: 'header',
    })).toBeNull();
    expect(quotaStateRows()).toEqual([]);
    expect(quotaObservationKeyIds()).toEqual([]);
  });

  it('fusion panel and judge calls never record quota observations under key_id = 0', async () => {
    const db = getDb();
    const pick = (platform: string) => (db.prepare(
      `SELECT model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank LIMIT 1`,
    ).get(platform) as { model_id: string }).model_id;
    const groqModel = pick('groq');
    const cerebrasModel = pick('cerebras');
    const openrouterModel = pick('openrouter');
    const keyIds = {
      groq: insertKey('groq'),
      cerebras: insertKey('cerebras'),
      openrouter: insertKey('openrouter'),
    };

    mockUpstream((url) => {
      const content = url.includes('api.groq.com') ? 'groq answer'
        : url.includes('api.cerebras.ai') ? 'cerebras answer'
          : 'JUDGE FINAL';
      return new Response(completionJson(content), {
        status: 200,
        headers: { 'Content-Type': 'application/json', ...quotaHeaders(99) },
      });
    });

    const { status } = await post(app, '/v1/chat/completions', {
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groqModel, cerebrasModel], judge: openrouterModel, expose_panel: true },
    }, { Authorization: `Bearer ${getUnifiedApiKey()}` });
    expect(status).toBe(200);

    const rows = quotaStateRows();
    expect(rows.every(row => row.key_id > 0)).toBe(true);
    expect(rows.find(row => row.platform === 'groq')?.key_id).toBe(keyIds.groq);
    expect(rows.find(row => row.platform === 'cerebras')?.key_id).toBe(keyIds.cerebras);
    expect(rows.find(row => row.platform === 'openrouter')?.key_id).toBe(keyIds.openrouter);
    const observations = quotaObservationKeyIds();
    expect(observations.length).toBeGreaterThan(0);
    expect(observations.every(row => row.key_id > 0)).toBe(true);
  });
});
