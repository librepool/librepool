import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initDb, setSetting } from '../../db/index.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { premiumRouter } from '../../routes/premium.js';
import { SETTING_LICENSE_KEY } from '../../services/catalog-sync.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #112: a non-JSON or oversized 200 from the billing portal endpoint must not
// be reported as a connectivity failure.
describe('POST /api/premium/portal body classification and caps (#112)', () => {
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
    vi.unstubAllGlobals();
  });

  function mockCatalog(response: () => Response): void {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const target = input instanceof Request ? input.url : String(input);
      if (target.startsWith('http://127.0.0.1')) return realFetch(input, init);
      return response();
    });
  }

  async function postPortal(): Promise<{ status: number; body: { url?: string; error?: string } }> {
    const res = await fetch(`${url}/api/premium/portal`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    });
    return { status: res.status, body: await res.json() as { url?: string; error?: string } };
  }

  it.each([
    ['HTML', '<!DOCTYPE html><html><body>gateway error secret-page</body></html>'],
    ['truncated JSON', '{"url":"https://billing.exa'],
  ])('answers 502 with a malformed-body message for a non-JSON %s 200', async (_kind, text) => {
    setSetting(SETTING_LICENSE_KEY, 'flk_TEST_KEY_123456');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    mockCatalog(() => new Response(text, { status: 200, headers: { 'Content-Type': 'text/html' } }));

    const { status, body } = await postPortal();

    expect(status).toBe(502);
    expect(body.error).toMatch(/non-JSON|unexpected response/i);
    expect(body.error).not.toMatch(/Could not reach/i);
    expect(body.error).not.toContain('secret-page');
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/billing portal .*(non-JSON|too large)/i);
    expect(logs).not.toContain('secret-page');
  });

  it('caps an oversized portal 200 body without buffering the rest and answers 502', async () => {
    setSetting(SETTING_LICENSE_KEY, 'flk_TEST_KEY_123456');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { pulls++; c.enqueue(chunk); if (pulls >= 12) c.close(); },
      cancel() { cancelled = true; },
    });
    mockCatalog(() => new Response(stream, { status: 200 }));

    const { status, body } = await postPortal();

    expect(status).toBe(502);
    expect(body.error).toMatch(/non-JSON|unexpected response|too large/i);
    expect(body.error).not.toMatch(/Could not reach/i);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(2);
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/billing portal .*(too large|non-JSON)/i);
    expect(logs).not.toMatch(/unreachable/i);
  });

  it('still returns the portal URL for a valid JSON 200', async () => {
    setSetting(SETTING_LICENSE_KEY, 'flk_TEST_KEY_123456');
    mockCatalog(() => new Response(JSON.stringify({ url: 'https://billing.stripe.com/session' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }));

    const { status, body } = await postPortal();

    expect(status).toBe(200);
    expect(body.url).toBe('https://billing.stripe.com/session');
  });
});
