// #299: the Anthropic /v1/messages surface had the same missing idempotency
// handling as /v1/responses.
const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';

let app: Express;

async function post(path: string, body: any, headers: Record<string, string>) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { /* SSE */ }
    return { status: res.status, body: json, text, headers: res.headers };
  } finally {
    server.close();
  }
}

function installProvider(answer = 'anthropic answer') {
  const state = { calls: 0, streamCalls: 0 };
  mockRouteRequest.mockImplementation(() => ({
    provider: {
      async chatCompletion() {
        state.calls++;
        return {
          id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
          choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        };
      },
      async *streamChatCompletion() {
        state.streamCalls++;
        yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: { role: 'assistant', content: answer }, finish_reason: 'stop' }] };
      },
    },
    modelId: 'fake-model', modelDbId: 9999, apiKey: 'k', keyId: 1,
    platform: 'fake', displayName: 'Fake Model', rpdLimit: null, tpdLimit: null,
  }));
  return state;
}

describe('/v1/messages Idempotency-Key (#299)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM idempotency_claims').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    mockRouteRequest.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  const headers = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });

  it('replays an identical non-streaming retry without another provider call', async () => {
    const state = installProvider('answer one');
    const body = { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] };
    const h = { ...headers(), 'Idempotency-Key': 'anth-idem-1' };

    const first = await post('/v1/messages', body, h);
    expect(first.status).toBe(200);
    expect(first.body.content[0].text).toBe('answer one');
    expect(state.calls).toBe(1);

    const replay = await post('/v1/messages', body, h);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body).toEqual(first.body);
    expect(state.calls).toBe(1);
  });

  it('returns 409 when the same key is reused with different content', async () => {
    const state = installProvider();
    const h = { ...headers(), 'Idempotency-Key': 'anth-idem-conflict' };
    expect((await post('/v1/messages', { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'first' }] }, h)).status).toBe(200);
    const conflict = await post('/v1/messages', { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'second' }] }, h);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toBe('idempotency_key_conflict');
    expect(state.calls).toBe(1);
  });

  it('does not deduplicate without an Idempotency-Key and ignores it on streams', async () => {
    const state = installProvider();
    const body = { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] };
    expect((await post('/v1/messages', body, headers())).status).toBe(200);
    expect((await post('/v1/messages', body, headers())).status).toBe(200);
    expect(state.calls).toBe(2);

    const streamBody = { ...body, stream: true };
    const h = { ...headers(), 'Idempotency-Key': 'anth-idem-stream' };
    expect((await post('/v1/messages', streamBody, h)).status).toBe(200);
    expect((await post('/v1/messages', streamBody, h)).status).toBe(200);
    expect(state.streamCalls).toBe(2);
  });

  it('uses a separate claim space from /v1/responses for the same key', async () => {
    const state = installProvider('shared key');
    const h = { ...headers(), 'Idempotency-Key': 'cross-surface-key' };
    const r = await post('/v1/responses', { model: 'auto', input: 'hello' }, h);
    expect(r.status).toBe(200);
    const a = await post('/v1/messages', { model: 'auto', max_tokens: 100, messages: [{ role: 'user', content: 'hello' }] }, h);
    expect(a.status).toBe(200);
    expect(a.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(state.calls).toBe(2);
  });
});
