import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { applyFetchRelayToken, applyProxyMode, applyProxyUrl } from '../../lib/proxy.js';

// #200: malformed/missing JSON bodies on admin routes must return a 400
// invalid_request_error, never a 500 TypeError or a silent 200.

async function send(
  app: Express,
  method: string,
  path: string,
  body: { kind: 'none' } | { kind: 'json'; value: unknown },
  token: string,
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      ...(body.kind === 'json' ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body.kind === 'json' ? JSON.stringify(body.value) : undefined,
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch {}
  return { status: res.status, body: json };
}

const json = (value: unknown) => ({ kind: 'json' as const, value });
const none = { kind: 'none' as const };

describe('admin route body validation (#200)', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  afterAll(() => {
    applyProxyMode('forward');
    applyProxyUrl('');
    applyFetchRelayToken('');
  });

  describe('PATCH /api/keys/platform/:platform', () => {
    it('returns 400 invalid_request_error for a missing body instead of 500', async () => {
      const res = await send(app, 'PATCH', '/api/keys/platform/groq', none, token);
      expect(res.status).toBe(400);
      expect(res.body?.error?.type).toBe('invalid_request_error');
      expect(res.body?.error?.message).toBe('enabled must be a boolean');
    });

    it.each([
      ['null', json(null)],
      ['array', json([])],
      ['array of booleans', json([true])],
      ['string', json('yes')],
      ['number', json(1)],
      ['boolean', json(true)],
      ['non-boolean enabled', json({ enabled: 'yes' })],
      ['numeric enabled', json({ enabled: 1 })],
      ['null enabled', json({ enabled: null })],
    ])('returns 400 invalid_request_error for %s body', async (_name, body) => {
      const res = await send(app, 'PATCH', '/api/keys/platform/groq', body, token);
      expect(res.status).toBe(400);
      expect(res.body?.error?.type).toBe('invalid_request_error');
    });

    it('rejects a non-string group and leaves keys unchanged', async () => {
      const db = getDb();
      const { encrypted, iv, authTag } = (await import('../../lib/crypto.js')).encrypt('gsk_test');
      db.prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES ('groq', 'k', ?, ?, ?, 'healthy', 1)
      `).run(encrypted, iv, authTag);
      const bad = await send(app, 'PATCH', '/api/keys/platform/groq', json({ enabled: false, group: 5 }), token);
      expect(bad.status).toBe(400);
      expect(bad.body?.error?.type).toBe('invalid_request_error');
      const row = db.prepare("SELECT enabled FROM api_keys WHERE platform = 'groq'").get() as { enabled: number };
      expect(row.enabled).toBe(1);
    });

    it('still accepts a valid toggle body', async () => {
      const res = await send(app, 'PATCH', '/api/keys/platform/groq', json({ enabled: false }), token);
      expect(res.status).toBe(200);
      expect(res.body.enabled).toBe(false);
    });
  });

  describe('proxy settings routes', () => {
    it('PUT /api/settings/proxy returns 400 for a JSON null body', async () => {
      const res = await send(app, 'PUT', '/api/settings/proxy', json(null), token);
      expect(res.status).toBe(400);
      expect(res.body?.error?.type).toBe('invalid_request_error');
    });

    it.each([
      ['array', json([])],
      ['string', json('nope')],
      ['number', json(3)],
      ['boolean', json(false)],
      ['bypass element not string', json({ bypassPlatforms: [1] })],
      ['proxyUrl object', json({ proxyUrl: { href: 'x' } })],
      ['proxyMode number', json({ proxyMode: 5 })],
      ['enabled string', json({ enabled: 'yes' })],
    ])('PUT /api/settings/proxy returns 400 for %s', async (_name, body) => {
      const res = await send(app, 'PUT', '/api/settings/proxy', body, token);
      expect(res.status).toBe(400);
      expect(res.body?.error?.type).toBe('invalid_request_error');
    });

    it('POST /api/settings/proxy/test returns 400 for a JSON null body', async () => {
      const res = await send(app, 'POST', '/api/settings/proxy/test', json(null), token);
      expect(res.status).toBe(400);
      expect(res.body?.error?.type).toBe('invalid_request_error');
    });

    it.each([
      ['array', json([])],
      ['string', json('nope')],
      ['number', json(4)],
      ['proxyUrl number', json({ proxyUrl: 5 })],
      ['proxyUrl object', json({ proxyUrl: {} })],
      ['proxyMode number', json({ proxyMode: 5 })],
    ])('POST /api/settings/proxy/test returns 400 for %s', async (_name, body) => {
      const res = await send(app, 'POST', '/api/settings/proxy/test', body, token);
      expect(res.status).toBe(400);
      expect(res.body?.error?.type).toBe('invalid_request_error');
    });
  });
});
