import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { mintUrlToken, validateUrlToken } from '../../services/url-tokens.js';

let app: Express;
let token = '';

async function request(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json: any = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: res.status, body: json };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  token = mintDashboardToken();
});

beforeEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare('DELETE FROM requests').run();
  db.prepare('DELETE FROM url_tokens').run();
  db.prepare("DELETE FROM profiles WHERE type = 'custom'").run();
});

describe('strict route id parsing rejects trailing garbage (#140)', () => {
  it('returns 400 for non-decimal ids across keys, health, profiles, analytics and url tokens', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO requests (id, platform, model_id, status, input_tokens, output_tokens, latency_ms)
      VALUES (5, 'groq', 'test-model', 'success', 1, 1, 1)
    `).run();

    const cases: Array<[string, string, unknown?, Record<string, string>?]> = [
      ['POST', '/api/keys/1abc/reveal', undefined, { 'x-reauth-password': 'password123' }],
      ['DELETE', '/api/keys/1abc'],
      ['PATCH', '/api/keys/1abc', { label: 'changed' }],
      ['POST', '/api/health/check/1abc'],
      ['POST', '/api/health/quota/1abc'],
      ['GET', '/api/profiles/1abc/models'],
      ['PUT', '/api/profiles/999abc', { name: 'changed' }],
      ['PUT', '/api/profiles/999abc/reorder', []],
      ['POST', '/api/profiles/999abc/reset'],
      ['DELETE', '/api/profiles/999abc'],
      ['POST', '/api/profiles/999abc/sort/alpha'],
      ['GET', '/api/analytics/requests/5.9'],
      ['DELETE', '/api/settings/url-tokens/999abc'],
    ];

    for (const [method, path, body, headers] of cases) {
      const { status } = await request(method, path, body, headers);
      expect(status, `${method} ${path}`).toBe(400);
    }
  });

  it('rejects malformed ids without mutating the numerical prefix row', async () => {
    const db = getDb();
    const enc = encrypt('gsk_keep_this_key');
    const keyId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'original-label', ?, ?, ?, 'healthy', 1)
    `).run(enc.encrypted, enc.iv, enc.authTag).lastInsertRowid);

    const profileId = Number(db.prepare(`
      INSERT INTO profiles (name, type) VALUES ('original-profile', 'custom')
    `).run().lastInsertRowid);

    const urlToken = mintUrlToken('original-token');

    expect((await request('DELETE', `/api/keys/${keyId}abc`)).status).toBe(400);
    const keyAfterDelete = db.prepare('SELECT label FROM api_keys WHERE id = ?').get(keyId) as { label: string } | undefined;
    expect(keyAfterDelete?.label).toBe('original-label');

    expect((await request('PATCH', `/api/keys/${keyId}abc`, { label: 'changed' })).status).toBe(400);
    const keyAfterPatch = db.prepare('SELECT label FROM api_keys WHERE id = ?').get(keyId) as { label: string } | undefined;
    expect(keyAfterPatch?.label).toBe('original-label');

    expect((await request('PUT', `/api/profiles/${profileId}abc`, { name: 'changed' })).status).toBe(400);
    const profileAfter = db.prepare('SELECT name FROM profiles WHERE id = ?').get(profileId) as { name: string } | undefined;
    expect(profileAfter?.name).toBe('original-profile');

    expect((await request('DELETE', `/api/settings/url-tokens/${urlToken.id}abc`)).status).toBe(400);
    expect(validateUrlToken(urlToken.token)).toBe(true);
  });
});
