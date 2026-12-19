// #660: an authenticated request to an unknown /api path fell through to
// Express's default HTML 404 while every other API surface answers a JSON
// `unknown_endpoint` error. Dashboard/API clients parse JSON, so HTML showed
// up as an opaque parse failure.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb } from '../../db/index.js';
import { loadConfig } from '../../lib/config.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let token = '';
let tmpClientDist = '';

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  tmpClientDist = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-unknown-api-'));
  fs.writeFileSync(path.join(tmpClientDist, 'index.html'), '<!doctype html><title>spa</title>');
  process.env.CLIENT_DIST = tmpClientDist;
  app = createApp();
  token = mintDashboardToken();
});

afterAll(() => {
  delete process.env.CLIENT_DIST;
  fs.rmSync(tmpClientDist, { recursive: true, force: true });
});

async function request(
  method: string,
  url: string,
  opts: { token?: string; body?: unknown; app?: Express } = {},
) {
  const target = opts.app ?? app;
  const server = target.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const res = await fetch(`http://127.0.0.1:${port}${url}`, {
    method,
    headers: {
      ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      ...(opts.body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  const contentType = res.headers.get('content-type') ?? '';
  server.close();
  return { status: res.status, text, contentType };
}

describe('unknown /api paths answer JSON 404 (#660)', () => {
  it('authenticated GET /api/definitely-not-a-route → 404 JSON unknown_endpoint', async () => {
    const res = await request('GET', '/api/definitely-not-a-route', { token });
    expect(res.status).toBe(404);
    expect(res.contentType).toContain('application/json');
    const body = JSON.parse(res.text);
    expect(body.error.code).toBe('unknown_endpoint');
    expect(body.error.type).toBe('invalid_request_error');
    expect(body.error.message).toContain('definitely-not-a-route');
  });

  it('authenticated POST to an unknown /api path parses JSON and answers 404 JSON', async () => {
    const res = await request('POST', '/api/definitely-not-a-route', { token, body: { hello: 'world' } });
    expect(res.status).toBe(404);
    expect(res.contentType).toContain('application/json');
    expect(JSON.parse(res.text).error.code).toBe('unknown_endpoint');
  });

  it('bare /api answers 404 JSON for authenticated callers', async () => {
    const res = await request('GET', '/api', { token });
    expect(res.status).toBe(404);
    expect(res.contentType).toContain('application/json');
    expect(JSON.parse(res.text).error.code).toBe('unknown_endpoint');
  });

  it('unauthenticated unknown /api path still gets a JSON 401', async () => {
    const res = await request('GET', '/api/definitely-not-a-route');
    expect(res.status).toBe(401);
    expect(res.contentType).toContain('application/json');
  });

  it('real SPA deep links still serve index.html', async () => {
    const res = await request('GET', '/keys');
    expect(res.status).toBe(200);
    expect(res.contentType).toContain('text/html');
    expect(res.text).toContain('spa');
  });

  it('near-miss API prefix runs answer JSON 404 with and without static assets (#663)', async () => {
    const apiOnly = createApp({ ...loadConfig(), serveStaticAssets: false });
    const paths = ['/apixyz', '/apiary', '/apiary/foo', '/apisomething', '/mcpfoo', '/livezfoo', '/readyzfoo', '/v1foo', '/v1betax'];
    for (const target of [app, apiOnly]) {
      for (const url of paths) {
        const res = await request('GET', url, { app: target });
        expect(res.status, url).toBe(404);
        expect(res.contentType, url).toContain('application/json');
        expect(res.text, url).not.toContain('spa');
        const body = JSON.parse(res.text);
        expect(body.error.code, url).toBe('unknown_endpoint');
        expect(body.error.type, url).toBe('invalid_request_error');
        expect(body.error.message, url).toContain(url);
      }
    }
  });

  it('exact probe paths still resolve to their JSON handlers', async () => {
    const live = await request('GET', '/livez');
    expect(live.status).toBe(200);
    expect(JSON.parse(live.text).status).toBe('ok');
  });
});
