import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, getUnifiedApiKey, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { stubPublicDns } from '../helpers/dns.js';
import { mintUrlToken, revokeUrlToken, validateUrlToken } from '../../services/url-tokens.js';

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
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  server.close();
  let json: any;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, body: json };
}

describe('revocable URL-token aliases', () => {
  let app: Express;
  let dashboardToken: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashboardToken = mintDashboardToken();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM url_tokens').run();
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare('DELETE FROM requests').run();
    getDb().prepare('DELETE FROM rate_limit_usage').run();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    const key = encrypt('gsk_url_token_test');
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'url-token-test', ?, ?, ?, 'healthy', 1)
    `).run(key.encrypted, key.iv, key.authTag);
  });

  afterEach(() => vi.restoreAllMocks());

  it('mints once, authenticates a headerless alias, and revokes immediately', async () => {
    const minted = await request(app, 'POST', '/api/settings/url-tokens', { label: 'VS Code' }, {
      Authorization: `Bearer ${dashboardToken}`,
    });
    expect(minted.status).toBe(201);
    expect(minted.body.token).toMatch(/^flmurl_/);

    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        return {
          ok: true,
          headers: new Headers(),
          json: async () => ({
            id: 'chatcmpl-url-token',
            object: 'chat.completion',
            created: 1,
            model: 'openai/gpt-oss-120b',
            choices: [{
              index: 0,
              message: { role: 'assistant', content: 'headerless response' },
              finish_reason: 'stop',
            }],
            usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
          }),
        } as any;
      }
      return originalFetch(url, init);
    });

    const models = await request(app, 'GET', `/v1/t/${minted.body.token}/models`);
    expect(models.status).toBe(200);
    expect(models.body.data[0].id).toBe('auto');

    const chat = await request(app, 'POST', `/v1/t/${minted.body.token}/chat/completions`, {
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(chat.status).toBe(200);
    expect(chat.body.choices[0].message.content).toBe('headerless response');

    const responses = await request(app, 'POST', `/v1/t/${minted.body.token}/responses`, {
      input: 'hello',
      stream: false,
    });
    expect(responses.status).toBe(200);
    expect(responses.body.object).toBe('response');
    expect(responses.body.output_text).toBe('headerless response');

    const ollamaTags = await request(app, 'GET', `/v1/t/${minted.body.token}/api/tags`);
    expect(ollamaTags.status).toBe(200);
    expect(ollamaTags.body.models.length).toBeGreaterThan(0);

    const revoked = await request(app, 'DELETE', `/api/settings/url-tokens/${minted.body.id}`, undefined, {
      Authorization: `Bearer ${dashboardToken}`,
    });
    expect(revoked.status).toBe(204);
    expect((await request(app, 'GET', `/v1/t/${minted.body.token}/models`)).status).toBe(401);
  });

  describe('last_used_at throttling (#181)', () => {
    function stamp(id: number): string | null {
      return (getDb().prepare('SELECT last_used_at FROM url_tokens WHERE id = ?').get(id) as { last_used_at: string | null }).last_used_at;
    }

    it('leaves a fresh stamp unchanged when the token validates', () => {
      const minted = mintUrlToken('fresh');
      getDb().prepare("UPDATE url_tokens SET last_used_at = datetime('now', '-30 seconds') WHERE id = ?").run(minted.id);
      const before = stamp(minted.id);
      expect(validateUrlToken(minted.token)).toBe(true);
      expect(stamp(minted.id)).toBe(before);
    });

    it('advances stale and NULL stamps when the token validates', () => {
      const stale = mintUrlToken('stale');
      getDb().prepare("UPDATE url_tokens SET last_used_at = datetime('now', '-2 hours') WHERE id = ?").run(stale.id);
      const old = stamp(stale.id);
      expect(validateUrlToken(stale.token)).toBe(true);
      const fresh = stamp(stale.id);
      expect(fresh).not.toBeNull();
      expect(fresh).not.toBe(old);

      const neverUsed = mintUrlToken('never-used');
      expect(stamp(neverUsed.id)).toBeNull();
      expect(validateUrlToken(neverUsed.token)).toBe(true);
      expect(stamp(neverUsed.id)).not.toBeNull();
    });

    it('rejects unknown and revoked tokens without writing a stamp', () => {
      expect(validateUrlToken('flmurl_not-a-real-token')).toBe(false);
      const revoked = mintUrlToken('revoked');
      expect(revokeUrlToken(revoked.id)).toBe(true);
      expect(stamp(revoked.id)).toBeNull();
      expect(validateUrlToken(revoked.token)).toBe(false);
      expect(stamp(revoked.id)).toBeNull();
    });
  });

  it('never accepts the unified API key as a URL credential', async () => {
    const response = await request(app, 'GET', `/v1/t/${getUnifiedApiKey()}/models`);
    expect(response.status).toBe(401);
  });

  it('serves legacy /api/embeddings through a URL token in every emulation mode (#625)', async () => {
    stubPublicDns();
    const minted = await request(app, 'POST', '/api/settings/url-tokens', { label: 'Legacy embeddings' }, {
      Authorization: `Bearer ${dashboardToken}`,
    });
    expect(minted.status).toBe(201);
    const db = getDb();
    const key = encrypt('url-token-embed-key');
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'url-token-embed', ?, ?, ?, 'healthy', 1, 'http://url-token-embed.test/v1')
    `).run(key.encrypted, key.iv, key.authTag).lastInsertRowid);
    db.prepare(`
      INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
      VALUES ('url-token-embed', 'custom', 'url-token-embed', 'URL token embed', 2, 1, 1, '', ?)
    `).run(keyId);
    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('url-token-embed.test')) {
        return new Response(JSON.stringify({
          data: [{ index: 0, embedding: [0.1, 0.2] }],
          usage: { prompt_tokens: 3 },
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      return originalFetch(url as any, init as any);
    });
    const { setSetting } = await import('../../db/index.js');
    for (const mode of ['off', 'open-loopback']) {
      setSetting('ollama_emulation', mode);
      const res = await request(app, 'POST', `/v1/t/${minted.body.token}/api/embeddings`, {
        model: 'url-token-embed', prompt: 'hello',
      });
      expect(res.status, mode).toBe(200);
      expect(res.body.embedding).toEqual([0.1, 0.2]);
    }
    setSetting('ollama_emulation', 'off');
  });

  it('keeps rejecting a stale dashboard bearer on /api/embeddings with 401', async () => {
    const { setSetting } = await import('../../db/index.js');
    setSetting('ollama_emulation', 'off');
    const stale = await request(app, 'POST', '/api/embeddings', { model: 'x', prompt: 'hi' }, {
      Authorization: 'Bearer stale-dashboard-token',
    });
    expect(stale.status).toBe(401);
    expect(stale.body.error.type).toBe('authentication_error');
  });

  it('does not let a URL token read the unified-only /v1/usage ledger', async () => {
    const minted = await request(app, 'POST', '/api/settings/url-tokens', { label: 'widget' }, {
      Authorization: `Bearer ${dashboardToken}`,
    });
    expect(minted.status).toBe(201);

    // The middleware injects the unified key for headerless clients — the
    // usage route must not treat that injection as the real unified key.
    const viaToken = await request(app, 'GET', `/v1/t/${minted.body.token}/usage`);
    expect(viaToken.status).toBe(403);
    expect(viaToken.body.error?.type).toBe('permission_error');

    // The genuine unified key keeps its read.
    const viaUnified = await request(app, 'GET', '/v1/usage', undefined, {
      Authorization: `Bearer ${getUnifiedApiKey()}`,
    });
    expect(viaUnified.status).toBe(200);
    expect(typeof viaUnified.body.requests).toBe('number');
  });

  describe('bare /v1/t paths (#1092)', () => {
    async function rawPost(app: Express, path: string, body: string) {
      const server = app.listen(0, '127.0.0.1');
      if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
      const address = server.address() as { port: number };
      try {
        const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
        });
        const text = await response.text();
        let json: any = null;
        try { json = JSON.parse(text); } catch {}
        return { status: response.status, body: json };
      } finally {
        // fetch (undici) keeps the HTTP/1.1 socket alive, and server.close()
        // waits for every connection to end, so drop idle sockets first.
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    }

    it('authenticates bare /v1/t and /v1/t/ before the body parser', async () => {
      const { loadConfig } = await import('../../lib/config.js');
      const limited = createApp({ ...loadConfig(), requestBodyLimitBytes: 1024 });
      const oversized = JSON.stringify({ messages: [{ role: 'user', content: 'A'.repeat(2048) }] });
      for (const path of ['/v1/t', '/v1/t/']) {
        const big = await rawPost(limited, path, oversized);
        expect(big.status, `${path} oversized`).toBe(401);
        const malformed = await rawPost(limited, path, '{not json');
        expect(malformed.status, `${path} malformed`).toBe(401);
      }
    });

    it('applies the per-IP rate limit to bare /v1/t and /v1/t/', async () => {
      const { loadConfig } = await import('../../lib/config.js');
      getDb().prepare('DELETE FROM rate_limit_usage').run();
      const throttled = createApp({ ...loadConfig(), proxyRateLimitRpm: 1 });
      const statuses: number[] = [];
      for (const path of ['/v1/t', '/v1/t', '/v1/t/', '/v1/t/']) {
        statuses.push((await request(throttled, 'POST', path, { messages: [] })).status);
      }
      expect(statuses).not.toContain(404);
      expect(statuses).toContain(401);
      expect(statuses).toContain(429);
    });
  });
});
