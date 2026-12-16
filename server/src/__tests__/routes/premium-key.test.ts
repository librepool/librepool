import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initDb } from '../../db/index.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { premiumRouter } from '../../routes/premium.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #411: validateLicenseKey must treat a non-2xx error body as unreachable
// rather than as a rejected key.
describe('POST /api/premium/key against a failing license service (#411)', () => {
  let server: Server;
  let url: string;
  let token: string;
  let realFetch: typeof fetch;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    token = mintDashboardToken();
    realFetch = globalThis.fetch;
    const app = express();
    app.use(express.json());
    app.use('/api/premium', requireAuth, premiumRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports 502 on a 500 or 404 JSON body instead of rejecting the key', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const status of [500, 404, 502]) {
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const target = input instanceof Request ? input.url : String(input);
        if (target.startsWith('http://127.0.0.1')) return realFetch(input, init);
        return new Response(JSON.stringify({ error: status === 500 ? 'internal_error' : 'not_found' }), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      const res = await fetch(`${url}/api/premium/key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ key: 'flk_TEST_KEY_123456' }),
      });
      expect(res.status, String(status)).toBe(502);
      const body = await res.json() as { error: string };
      expect(body.error).toContain('Could not reach the license service');
    }
    expect(warn.mock.calls.some(c => String(c[0]).includes('license activation failed: HTTP 500'))).toBe(true);
  });

  it('still rejects a documented 200 expired and 400 missing_key answer as 400', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target.startsWith('http://127.0.0.1')) return realFetch(input, init);
      return new Response(JSON.stringify({ valid: false, plan: null, status: 'expired', expiresAt: null, reason: 'expired' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const expired = await fetch(`${url}/api/premium/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ key: 'flk_TEST_KEY_123456' }),
    });
    expect(expired.status).toBe(400);

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target.startsWith('http://127.0.0.1')) return realFetch(input, init);
      return new Response(JSON.stringify({ valid: false, plan: null, status: null, expiresAt: null, reason: 'missing_key' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const missing = await fetch(`${url}/api/premium/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ key: 'flk_TEST_KEY_123456' }),
    });
    expect(missing.status).toBe(400);
  });
});
