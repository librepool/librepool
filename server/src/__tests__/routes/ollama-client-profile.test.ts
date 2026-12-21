import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { hashClientProfileKey, mintClientProfileKey } from '../../lib/system-prompt.js';

// #563: Ollama emulation must authenticate the same inference credentials as
// every other surface — unified key or an enabled client-profile key
// (sk-cp-…) — and apply the profile's server-enforced system prompt first,
// ahead of any caller-supplied system message.

const PROMPT = 'STRICT PROFILE PROMPT #563';

async function request(
  app: Express,
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method,
      headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let json: any;
    try { json = JSON.parse(text); } catch { json = null; }
    return { status: response.status, text, body: json };
  } finally {
    server.close();
  }
}

function seedProfile(token: string, opts: { enabled?: number; systemPrompt?: string | null } = {}) {
  const enc = encrypt(token);
  getDb().prepare(`
    INSERT INTO client_profiles (name, token_hash, encrypted_key, iv, auth_tag, system_prompt, enabled)
    VALUES ('ollama-client', ?, ?, ?, ?, ?, ?)
  `).run(
    hashClientProfileKey(token),
    enc.encrypted,
    enc.iv,
    enc.authTag,
    opts.systemPrompt === undefined ? PROMPT : opts.systemPrompt,
    opts.enabled ?? 1,
  );
}

function seedGroq() {
  const key = encrypt('gsk_ollama_client_profile_test');
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'ollama-client-profile', ?, ?, ?, 'healthy', 1)
  `).run(key.encrypted, key.iv, key.authTag);
}

describe('Ollama emulation client-profile authentication (#563)', () => {
  let app: Express;
  let originalFetch: typeof globalThis.fetch;
  let upstream: any[];

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    upstream = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        upstream.push(JSON.parse(String(init?.body)));
        return new Response(JSON.stringify({
          id: 'x', object: 'chat.completion', created: 1, model: 'x',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 1 },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return originalFetch(url, init);
    });
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare('DELETE FROM client_profiles').run();
    setSetting('ollama_emulation', 'key-required');
    seedGroq();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    setSetting('ollama_emulation', 'off');
  });

  it('accepts an enabled client-profile key on Ollama read endpoints', async () => {
    const token = mintClientProfileKey();
    seedProfile(token);
    const tags = await request(app, 'GET', '/api/tags', undefined, { Authorization: `Bearer ${token}` });
    expect(tags.status).toBe(200);
    expect(tags.body.models.length).toBeGreaterThan(0);
  });

  it('prepends the profile system prompt on /api/chat', async () => {
    const token = mintClientProfileKey();
    seedProfile(token);
    const response = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      stream: false,
      messages: [
        { role: 'system', content: 'caller system' },
        { role: 'user', content: 'hello' },
      ],
    }, { Authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    expect(upstream).toHaveLength(1);
    expect(upstream[0].messages[0]).toEqual({ role: 'system', content: PROMPT });
    expect(upstream[0].messages[1]).toEqual({ role: 'system', content: 'caller system' });
    expect(upstream[0].messages[2]).toMatchObject({ role: 'user', content: 'hello' });
  });

  it('prepends the profile system prompt on /api/generate', async () => {
    const token = mintClientProfileKey();
    seedProfile(token);
    const response = await request(app, 'POST', '/api/generate', {
      model: 'auto',
      stream: false,
      system: 'caller system',
      prompt: 'hello',
    }, { Authorization: `Bearer ${token}` });
    expect(response.status).toBe(200);
    expect(upstream).toHaveLength(1);
    expect(upstream[0].messages[0]).toEqual({ role: 'system', content: PROMPT });
    expect(upstream[0].messages[1]).toEqual({ role: 'system', content: 'caller system' });
    expect(upstream[0].messages[2]).toMatchObject({ role: 'user', content: 'hello' });
  });

  it('still rejects a disabled profile key', async () => {
    const token = mintClientProfileKey();
    seedProfile(token, { enabled: 0 });
    const tags = await request(app, 'GET', '/api/tags', undefined, { Authorization: `Bearer ${token}` });
    expect(tags.status).toBe(401);
    const chat = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }],
    }, { Authorization: `Bearer ${token}` });
    expect(chat.status).toBe(401);
    expect(upstream).toHaveLength(0);
  });

  it('returns the licence-key diagnosis for a rejected lp_ key', async () => {
    const response = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      stream: false,
      messages: [{ role: 'user', content: 'hello' }],
    }, { Authorization: 'Bearer lp_not-an-api-key' });
    expect(response.status).toBe(401);
    expect(response.body.error).toMatch(/licence key/);
  });
});
