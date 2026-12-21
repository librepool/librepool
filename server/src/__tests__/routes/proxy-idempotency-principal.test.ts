import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { hashClientProfileKey, mintClientProfileKey } from '../../lib/system-prompt.js';

let app: Express;

async function request(app: Express, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON */ }
  return { status: res.status, body: json, headers: res.headers, raw };
}

function addKey(platform: string): void {
  const secret = encrypt(`${platform}-idempotency-test-key`);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'idem-test', ?, ?, ?, 'healthy', 1)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag);
}

function makeProfile(name: string): string {
  const key = mintClientProfileKey();
  const enc = encrypt(key);
  getDb().prepare(`
    INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, enabled)
    VALUES (?, ?, ?, ?, ?, 1)
  `).run(name, hashClientProfileKey(key), enc.encrypted, enc.iv, enc.authTag);
  return key;
}

function addKadoModel(): void {
  const db = getDb();
  const inserted = db.prepare(`
    INSERT INTO models (
      platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
      context_window, enabled, supports_vision, supports_tools
    )
    VALUES ('kado', 'kado', 'Kado', 1, 1, 'Small', 8192, 1, 0, 1)
  `).run();
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 0, 1)')
    .run(Number(inserted.lastInsertRowid));
}

function mockUpstream() {
  const origFetch = global.fetch;
  const calls = { groq: 0, kado: 0 };
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    const u = typeof url === 'string' ? url : url.toString();
    const countKey = u.includes('api.groq.com') ? 'groq' : u.includes('api.kado.so') ? 'kado' : null;
    if (!countKey) return origFetch(url, init);
    calls[countKey]++;
    const reqBody = JSON.parse(String((init as RequestInit).body));
    const body = {
      id: `chatcmpl-${countKey}-${calls[countKey]}`,
      object: 'chat.completion',
      created: 1,
      model: reqBody.model ?? (countKey === 'kado' ? 'kado' : 'llama-3.3-70b-versatile'),
      choices: [{
        index: 0,
        message: { role: 'assistant', content: `${countKey}-answer-${calls[countKey]}` },
        finish_reason: 'stop',
      }],
      usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 },
    };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  });
  return calls;
}

function chatHeaders(token: string, idemKey: string): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Idempotency-Key': idemKey,
    'X-LibrePool-Cache': 'off',
  };
}

const prompt = (content: string) => ({ model: 'auto', messages: [{ role: 'user', content }] });

describe('Idempotency-Key caller scoping (#209)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.RESPONSE_CACHE;
    initDb(':memory:');
    app = createApp();
    addKey('groq');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('does not replay one principal response to another principal with the same key + body', async () => {
    const calls = mockUpstream();
    const unified = getUnifiedApiKey();
    const profileA = makeProfile('idem-a');
    const profileB = makeProfile('idem-b');
    const key = 'shared-key-same-body';
    const body = prompt('what is 2+2?');

    const first = await request(app, '/v1/chat/completions', body, chatHeaders(unified, key));
    expect(first.status).toBe(200);
    expect(first.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(first.body.choices[0].message.content).toBe('groq-answer-1');
    expect(calls.groq).toBe(1);

    // A different principal reusing the key + identical body must execute, not replay.
    const second = await request(app, '/v1/chat/completions', body, chatHeaders(profileA, key));
    expect(second.status).toBe(200);
    expect(second.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(second.body.choices[0].message.content).toBe('groq-answer-2');
    expect(calls.groq).toBe(2);

    // Profile-to-profile reuse is also independent.
    const third = await request(app, '/v1/chat/completions', body, chatHeaders(profileB, key));
    expect(third.status).toBe(200);
    expect(third.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(third.body.choices[0].message.content).toBe('groq-answer-3');
    expect(calls.groq).toBe(3);

    // The original principal's own retry still replays its stored answer.
    const replay = await request(app, '/v1/chat/completions', body, chatHeaders(unified, key));
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body.choices[0].message.content).toBe('groq-answer-1');
    expect(calls.groq).toBe(3);
  });

  it('does not let one principal wedge another principal 409 on a reused key with different content', async () => {
    const calls = mockUpstream();
    const unified = getUnifiedApiKey();
    const profile = makeProfile('idem-wedge');
    const key = 'shared-key-different-body';

    const first = await request(app, '/v1/chat/completions', prompt('question A'), chatHeaders(unified, key));
    expect(first.status).toBe(200);
    expect(calls.groq).toBe(1);

    // Different principal, same key, different content: must execute (not 409).
    const second = await request(app, '/v1/chat/completions', prompt('question B'), chatHeaders(profile, key));
    expect(second.status).toBe(200);
    expect(second.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(second.body.choices[0].message.content).toBe('groq-answer-2');
    expect(calls.groq).toBe(2);

    // Both principals keep their own replay/conflict semantics.
    const profileReplay = await request(app, '/v1/chat/completions', prompt('question B'), chatHeaders(profile, key));
    expect(profileReplay.status).toBe(200);
    expect(profileReplay.headers.get('x-routed-via')).toBe('idempotency');
    expect(profileReplay.body.choices[0].message.content).toBe('groq-answer-2');

    const unifiedReplay = await request(app, '/v1/chat/completions', prompt('question A'), chatHeaders(unified, key));
    expect(unifiedReplay.status).toBe(200);
    expect(unifiedReplay.headers.get('x-routed-via')).toBe('idempotency');
    expect(unifiedReplay.body.choices[0].message.content).toBe('groq-answer-1');

    // And a principal reusing its own key with changed content still conflicts.
    const conflict = await request(app, '/v1/chat/completions', prompt('question C'), chatHeaders(profile, key));
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.message).toBe('idempotency_key_conflict');
    expect(calls.groq).toBe(2);
  });

  it('does not replay a fusion response across principals with the same key + body', async () => {
    const calls = mockUpstream();
    const model = getDb().prepare("SELECT model_id FROM models WHERE platform = 'groq' AND enabled = 1 ORDER BY id LIMIT 1").get() as { model_id: string };
    const unified = getUnifiedApiKey();
    const profile = makeProfile('idem-fusion');
    const key = 'fusion-shared-key';
    const body = {
      model: 'fusion',
      messages: [{ role: 'user', content: 'fusion question' }],
      fusion: { models: [model.model_id], strategy: 'best_of' },
    };

    const first = await request(app, '/v1/chat/completions', body, chatHeaders(unified, key));
    expect(first.status).toBe(200);
    expect(first.headers.get('x-routed-via')).not.toBe('idempotency');
    const firstCalls = calls.groq;
    expect(firstCalls).toBeGreaterThan(0);

    const second = await request(app, '/v1/chat/completions', body, chatHeaders(profile, key));
    expect(second.status).toBe(200);
    expect(second.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(calls.groq).toBeGreaterThan(firstCalls);
    const secondCalls = calls.groq;

    // Same-principal retry still replays its stored fusion response.
    const replay = await request(app, '/v1/chat/completions', body, chatHeaders(unified, key));
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body.choices[0].message.content).toBe(first.body.choices[0].message.content);
    expect(calls.groq).toBe(secondCalls);
  });

  it('does not replay a kado response across principals with the same key + body', async () => {
    addKey('kado');
    addKadoModel();
    const calls = mockUpstream();
    const unified = getUnifiedApiKey();
    const profile = makeProfile('idem-kado');
    const key = 'kado-shared-key';
    const body = { model: 'kado', messages: [{ role: 'user', content: 'hello kado' }] };

    const first = await request(app, '/v1/chat/completions', body, chatHeaders(unified, key));
    expect(first.status).toBe(200);
    expect(first.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(first.body.choices[0].message.content).toBe('kado-answer-1');
    expect(calls.kado).toBe(1);

    const second = await request(app, '/v1/chat/completions', body, chatHeaders(profile, key));
    expect(second.status).toBe(200);
    expect(second.headers.get('x-routed-via')).not.toBe('idempotency');
    expect(second.body.choices[0].message.content).toBe('kado-answer-2');
    expect(calls.kado).toBe(2);

    // Same-principal retry still replays its own sponsored answer.
    const replay = await request(app, '/v1/chat/completions', body, chatHeaders(unified, key));
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-routed-via')).toBe('idempotency');
    expect(replay.body.choices[0].message.content).toBe('kado-answer-1');
    expect(calls.kado).toBe(2);
  });
});
