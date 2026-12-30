import { beforeAll, afterAll, describe, it, expect, afterEach } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';

// #1094: the proxy limiter gets cfg.proxyRateLimitRpm as an explicit argument,
// so the #340 MAX_ENV_RPM fallback only protects the server path if
// loadConfig() applies it too. These tests go through createApp() exactly as
// the real server does — calling createProxyRateLimiter() with no argument
// (as env-ceilings.test.ts does) never exercises this path. createApp()
// snapshots loadConfig() at construction, so each test boots its own app
// after setting the env var.

const ENV_KEYS = ['PROXY_RATE_LIMIT_RPM'];

afterEach(() => {
  ENV_KEYS.forEach(k => delete process.env[k]);
});

const servers: Server[] = [];

async function boot(): Promise<string> {
  const server = createApp().listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

afterAll(async () => {
  await Promise.all(servers.map(server => new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))));
});

describe('oversized PROXY_RATE_LIMIT_RPM through createApp() (#1094)', () => {
  it('answers /v1/chat/completions with the 120 fallback, not the oversized value', async () => {
    process.env.PROXY_RATE_LIMIT_RPM = '99999999';
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    // Unauthenticated (no key set up): whatever error the route returns, the
    // limiter must have already stamped the capped limit header.
    expect(res.headers.get('X-RateLimit-Limit')).toBe('120');
  });

  it('keeps an explicitly configured value at the #340 ceiling itself', async () => {
    process.env.PROXY_RATE_LIMIT_RPM = '10000000';
    const baseUrl = await boot();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] }),
    });
    expect(res.headers.get('X-RateLimit-Limit')).toBe('10000000');
  });
});
