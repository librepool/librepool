import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

async function postRaw(
  app: Express,
  path: string,
  raw: string,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: raw,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}

describe('admin body parsing runs after auth and rate limits (#363)', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  it('unauthenticated oversized admin request gets 401, not a 10 MB parse or 413', async () => {
    const raw = JSON.stringify({ platform: 'groq', key: 'x', label: 'y'.repeat(11_500_000) });
    const { status } = await postRaw(app, '/api/keys', raw);
    expect(status).toBe(401);
  }, 30_000);

  it('unauthenticated malformed JSON gets 401, not 400', async () => {
    const { status } = await postRaw(app, '/api/keys', '{not json');
    expect(status).toBe(401);
  });

  it('oversized /api/auth/login body is rejected at the small auth limit with 413', async () => {
    const raw = JSON.stringify({ email: 'a'.repeat(70_000), password: 'x' });
    const { status } = await postRaw(app, '/api/auth/login', raw);
    expect(status).toBe(413);
  });

  it('unlisted /api path rejects an unauthenticated oversized body with 401 before parsing', async () => {
    const raw = JSON.stringify({ platform: 'groq', key: 'x', label: 'y'.repeat(11_500_000) });
    const { status } = await postRaw(app, '/api/does-not-exist', raw);
    expect(status).toBe(401);
  }, 30_000);

  it('authenticated well-formed admin JSON still parses and succeeds', async () => {
    const raw = JSON.stringify({ platform: 'groq', key: 'gsk_test1234567890abcdef', label: 'body-order' });
    const { status, body } = await postRaw(app, '/api/keys', raw, { Authorization: `Bearer ${token}` });
    expect(status).toBe(201);
    expect(body?.id).toBeGreaterThan(0);
  });
});
