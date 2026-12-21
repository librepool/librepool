// #669: Idempotency-Key was ignored on the model="fusion" branch of
// /v1/chat/completions — retries re-ran the whole panel and reused keys never
// conflicted.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { clearIdempotencyResult, hashScopedIdempotencyKey } from '../../services/idempotency.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...(path.startsWith('/api/') ? { Authorization: `Bearer ${dashToken}` } : {}),
        ...headers,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* SSE/plain */ }
    return { status: res.status, body: json, headers: res.headers };
  } finally {
    server.close();
  }
}

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

// Return a fixed answer for every upstream chat call, counting calls.
function mockUpstreams(answers: Record<string, string>) {
  const origFetch = global.fetch;
  const calls: string[] = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    if (u.includes('127.0.0.1')) return origFetch(url as any, init as any);
    calls.push(u);
    const host = Object.keys(answers).find(h => u.includes(h));
    if (!host) {
      return { ok: false, status: 500, headers: new Headers(), text: async () => 'unexpected upstream', json: async () => ({ error: { message: 'unexpected upstream' } }) } as any;
    }
    return {
      ok: true,
      status: 200,
      json: async () => ({
        id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: answers[host] }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
      }),
    } as any;
  });
  return calls;
}

describe('fusion Idempotency-Key (#669)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_usage').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM idempotency_claims').run();
    db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('replays an identical fusion retry, 409s on a changed prompt or panel, and runs without a key', async () => {
    // One healthy groq key gives at least one servable model for fusion.
    const addKey = await request('POST', '/api/keys', { platform: 'groq', key: 'gsk_fusion_idem', label: 'fusion' });
    expect(addKey.status).toBe(201);
    const model = getDb().prepare("SELECT model_id FROM models WHERE platform = 'groq' AND enabled = 1 ORDER BY id LIMIT 1").get() as { model_id: string };
    expect(model.model_id).toBeTruthy();

    const calls = mockUpstreams({ 'api.groq.com': 'panel answer' });
    const body = {
      model: 'fusion',
      stream: false,
      messages: [{ role: 'user', content: 'question one' }],
      fusion: { models: [model.model_id], strategy: 'best_of', expose_panel: true },
    };
    const headers = { ...authHeaders(), 'Idempotency-Key': 'fusion-idem-1' };

    const first = await request('POST', '/v1/chat/completions', body, headers);
    expect(first.status).toBe(200);
    const firstCalls = calls.length;
    expect(firstCalls).toBeGreaterThan(0);
    expect(first.body.choices[0].message.content).toContain('panel answer');

    const replay = await request('POST', '/v1/chat/completions', body, headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body.choices[0].message.content).toBe(first.body.choices[0].message.content);
    // Each response (including the replay) carries THIS request's execution id.
    expect(first.body.execution_id).toBeTruthy();
    expect(replay.body.execution_id).toBeTruthy();
    expect(replay.body.execution_id).not.toBe(first.body.execution_id);
    expect(calls.length).toBe(firstCalls);

    const changedPrompt = await request('POST', '/v1/chat/completions', {
      ...body,
      messages: [{ role: 'user', content: 'different question' }],
    }, headers);
    expect(changedPrompt.status).toBe(409);
    expect(changedPrompt.body.error.message).toBe('idempotency_key_conflict');
    expect(calls.length).toBe(firstCalls);

    const changedPanel = await request('POST', '/v1/chat/completions', {
      ...body,
      fusion: { models: [model.model_id], strategy: 'synthesize', expose_panel: true },
    }, headers);
    expect(changedPanel.status).toBe(409);
    expect(calls.length).toBe(firstCalls);

    // No key: the panel runs again as before.
    await clearIdempotencyResult(hashScopedIdempotencyKey('chat-completions', 'unified', 'fusion-idem-1'));
    const noKey = await request('POST', '/v1/chat/completions', body, authHeaders());
    expect(noKey.status).toBe(200);
    expect(calls.length).toBeGreaterThan(firstCalls);
  });

  it('conflicts when the raw fusion request changes even if it resolves to the same effective config (#669 review)', async () => {
    const addKey = await request('POST', '/api/keys', { platform: 'groq', key: 'gsk_fusion_idem_raw', label: 'fusion-raw' });
    expect(addKey.status).toBe(201);
    const model = getDb().prepare("SELECT model_id FROM models WHERE platform = 'groq' AND enabled = 1 ORDER BY id LIMIT 1").get() as { model_id: string };
    const db = getDb();
    // Saved default matches the explicit strategy/expose_panel below so the
    // omitted and explicit raw fusion objects resolve identically — the raw
    // request still changed, so it must conflict rather than replay.
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fusion_config', ?)").run(JSON.stringify({
      mode: 'auto', models: [], judge: null, k: 2, strategy: 'synthesize', expose_panel: true,
    }));

    const calls = mockUpstreams({ 'api.groq.com': 'panel answer' });
    const headers = { ...authHeaders(), 'Idempotency-Key': 'fusion-idem-raw-1' };
    const base = {
      model: 'fusion',
      stream: false,
      messages: [{ role: 'user', content: 'raw fusion question' }],
    };
    const first = await request('POST', '/v1/chat/completions', {
      ...base,
      fusion: { models: [model.model_id], expose_panel: true },
    }, headers);
    expect(first.status).toBe(200);
    const firstCalls = calls.length;

    const conflict = await request('POST', '/v1/chat/completions', {
      ...base,
      fusion: { models: [model.model_id], strategy: 'synthesize', expose_panel: true },
    }, headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toBe('idempotency_key_conflict');
    expect(calls.length).toBe(firstCalls);
  });

  it('deduplicates concurrent identical fusion requests sharing an Idempotency-Key', async () => {
    // Review fix: lookup/store race allowed two concurrent identical fusion
    // requests to both dispatch a full panel+judge run. The second must wait
    // for the in-flight first and replay its stored response.
    const addKey = await request('POST', '/api/keys', { platform: 'groq', key: 'gsk_fusion_idem_race', label: 'fusion-race' });
    expect(addKey.status).toBe(201);
    const model = getDb().prepare("SELECT model_id FROM models WHERE platform = 'groq' AND enabled = 1 ORDER BY id LIMIT 1").get() as { model_id: string };
    expect(model.model_id).toBeTruthy();

    const origFetch = global.fetch;
    const calls: string[] = [];
    let releaseUpstream!: () => void;
    const gate = new Promise<void>((resolve) => { releaseUpstream = resolve; });
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const u = typeof url === 'string' ? url : url.toString();
      if (u.includes('127.0.0.1')) return origFetch(url as any, init as any);
      calls.push(u);
      await gate;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: 'chatcmpl-race', object: 'chat.completion', created: 1, model: 'm',
          choices: [{ index: 0, message: { role: 'assistant', content: 'panel answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
        }),
      } as any;
    });

    const body = {
      model: 'fusion',
      stream: false,
      messages: [{ role: 'user', content: 'race question' }],
      fusion: { models: [model.model_id], strategy: 'best_of', expose_panel: true },
    };
    const headers = { ...authHeaders(), 'Idempotency-Key': 'fusion-idem-race-1' };

    const firstP = request('POST', '/v1/chat/completions', body, headers);
    while (calls.length === 0) await new Promise(r => setTimeout(r, 5));
    const secondP = request('POST', '/v1/chat/completions', body, headers);
    // Give the second request time to reach the in-flight wait.
    await new Promise(r => setTimeout(r, 100));
    releaseUpstream();
    const [first, second] = await Promise.all([firstP, secondP]);

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(calls.length).toBe(1);
    expect(second.headers.get('x-routed-via')).toBe('idempotency');
    expect(second.body.choices[0].message.content).toBe(first.body.choices[0].message.content);
  });

  it('conflicts when a saved dashboard fusion default changes between requests (#669 review)', async () => {
    const addKey = await request('POST', '/api/keys', { platform: 'groq', key: 'gsk_fusion_idem_saved', label: 'fusion-saved' });
    expect(addKey.status).toBe(201);
    const model = getDb().prepare("SELECT model_id FROM models WHERE platform = 'groq' AND enabled = 1 ORDER BY id LIMIT 1").get() as { model_id: string };
    const db = getDb();
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('fusion_config', ?)").run(JSON.stringify({
      mode: 'explicit', models: [model.model_id], judge: null, k: 1, strategy: 'best_of', expose_panel: false,
    }));

    const calls = mockUpstreams({ 'api.groq.com': 'panel answer' });
    const body = {
      model: 'fusion',
      stream: false,
      messages: [{ role: 'user', content: 'saved default question' }],
    };
    const headers = { ...authHeaders(), 'Idempotency-Key': 'fusion-idem-saved-1' };
    const first = await request('POST', '/v1/chat/completions', body, headers);
    expect(first.status).toBe(200);
    const firstCalls = calls.length;

    // Same key + same request body, but the dashboard default now resolves to
    // a different effective fusion config -> conflict, not a stale replay.
    db.prepare("UPDATE settings SET value = ? WHERE key = 'fusion_config'").run(JSON.stringify({
      mode: 'explicit', models: [model.model_id], judge: null, k: 1, strategy: 'synthesize', expose_panel: false,
    }));
    const conflict = await request('POST', '/v1/chat/completions', body, headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toBe('idempotency_key_conflict');
    expect(calls.length).toBe(firstCalls);

    // expose_panel and judge are part of the effective config fingerprint.
    for (const change of [
      { judge: null, k: 1, strategy: 'best_of', expose_panel: true },
      { judge: model.model_id, k: 1, strategy: 'best_of', expose_panel: false },
    ]) {
      db.prepare("UPDATE settings SET value = ? WHERE key = 'fusion_config'").run(JSON.stringify({
        mode: 'explicit', models: [model.model_id], ...change,
      }));
      const changed = await request('POST', '/v1/chat/completions', body, headers);
      expect(changed.status).toBe(409);
      expect(changed.body.error.message).toBe('idempotency_key_conflict');
      expect(calls.length).toBe(firstCalls);
    }
  });
});

