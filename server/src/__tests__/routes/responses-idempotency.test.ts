// #299: Idempotency-Key was honoured only on non-streaming
// /v1/chat/completions, so retries against /v1/responses called the provider
// again and double-spent free-tier quota.
const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { hashClientProfileKey, mintClientProfileKey } from '../../lib/system-prompt.js';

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

function authHeaders(key = getUnifiedApiKey()) {
  return { Authorization: `Bearer ${key}` };
}

function installProvider(answer = 'hello once') {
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

function makeProfile(name: string) {
  const db = getDb();
  const key = mintClientProfileKey();
  const enc = encrypt(key);
  db.prepare(`
    INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, enabled)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(name, hashClientProfileKey(key), enc.encrypted, enc.iv, enc.authTag);
  return key;
}

describe('/v1/responses Idempotency-Key (#299)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM idempotency_claims').run();
    db.prepare('DELETE FROM client_profiles').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    mockRouteRequest.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('replays an identical non-streaming retry without another provider call', async () => {
    const state = installProvider('answer one');
    const body = { model: 'auto', input: 'hello', stream: false };
    const headers = { ...authHeaders(), 'Idempotency-Key': 'resp-idem-1' };

    const first = await post('/v1/responses', body, headers);
    expect(first.status).toBe(200);
    expect(first.body.output_text).toBe('answer one');
    expect(state.calls).toBe(1);

    const replay = await post('/v1/responses', body, headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body).toEqual(first.body);
    expect(state.calls).toBe(1);
  });

  it('returns 409 when the same key is reused with different content', async () => {
    const state = installProvider();
    const headers = { ...authHeaders(), 'Idempotency-Key': 'resp-idem-conflict' };

    expect((await post('/v1/responses', { model: 'auto', input: 'first' }, headers)).status).toBe(200);
    const conflict = await post('/v1/responses', { model: 'auto', input: 'second' }, headers);
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toBe('idempotency_key_conflict');
    expect(state.calls).toBe(1);
  });

  it('does not deduplicate requests without an Idempotency-Key', async () => {
    const state = installProvider();
    const body = { model: 'auto', input: 'hello' };
    expect((await post('/v1/responses', body, authHeaders())).status).toBe(200);
    expect((await post('/v1/responses', body, authHeaders())).status).toBe(200);
    expect(state.calls).toBe(2);
  });

  it('ignores Idempotency-Key on streaming requests rather than buffering', async () => {
    const state = installProvider('streamed');
    const body = { model: 'auto', input: 'hello', stream: true };
    const headers = { ...authHeaders(), 'Idempotency-Key': 'resp-idem-stream' };

    const first = await post('/v1/responses', body, headers);
    expect(first.status).toBe(200);
    const second = await post('/v1/responses', body, headers);
    expect(second.status).toBe(200);
    expect(second.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(state.streamCalls).toBe(2);
  });

  it('scopes claims to the authenticated caller so profiles cannot replay each other', async () => {
    const state = installProvider('scoped');
    const profileKey = makeProfile('idem-profile');
    const body = { model: 'auto', input: 'hello' };
    const headers = { 'Idempotency-Key': 'resp-idem-shared' };

    const first = await post('/v1/responses', body, { ...authHeaders(), ...headers });
    expect(first.status).toBe(200);
    const otherPrincipal = await post('/v1/responses', body, { ...authHeaders(profileKey), ...headers });
    expect(otherPrincipal.status).toBe(200);
    expect(otherPrincipal.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(state.calls).toBe(2);

    const profileReplay = await post('/v1/responses', body, { ...authHeaders(profileKey), ...headers });
    expect(profileReplay.status).toBe(200);
    expect(profileReplay.headers.get('x-routed-via')).toBe('idempotency');
    expect(state.calls).toBe(2);
  });

  it('fingerprints nested option objects canonically across key order', async () => {
    const state = installProvider('{"ok":true}');
    const headers = { ...authHeaders(), 'Idempotency-Key': 'resp-idem-order' };
    const firstBody = {
      model: 'auto',
      input: 'json please',
      text: {
        format: {
          type: 'json_schema',
          name: 'answer',
          schema: { type: 'object', properties: { alpha: { type: 'string' }, beta: { type: 'number' } } },
        },
      },
    };
    const reorderedBody = {
      text: {
        format: {
          schema: { properties: { beta: { type: 'number' }, alpha: { type: 'string' } }, type: 'object' },
          name: 'answer',
          type: 'json_schema',
        },
      },
      input: 'json please',
      model: 'auto',
    };

    const first = await post('/v1/responses', firstBody, headers);
    expect(first.status).toBe(200);
    const replay = await post('/v1/responses', reorderedBody, headers);
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(state.calls).toBe(1);
  });
});
