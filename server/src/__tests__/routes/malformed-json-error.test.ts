import { describe, it, expect } from 'vitest';
import express from 'express';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getUnifiedApiKey, initDb } from '../../db/index.js';
import { errorHandler } from '../../middleware/errorHandler.js';

async function post(app: Express, path: string, body: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
  const json = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: json };
}

// #237: body-parser's entity.parse.failed error fell through the global
// error handler, leaking V8's raw SyntaxError name/message on every surface.
describe('malformed JSON bodies return the normalized 400 (#237)', () => {
  it('normalizes parser errors through the global error handler', async () => {
    const app = express();
    app.post('/anything', express.json(), (_req, res) => res.json({ ok: true }));
    app.use(errorHandler);

    const { status, body } = await post(app, '/anything', '{invalid json');
    expect(status).toBe(400);
    expect(body).toEqual({
      error: {
        message: 'Request body is not valid JSON',
        type: 'invalid_request_error',
        code: 'invalid_json',
      },
    });
  });

  it('normalizes malformed bodies on /v1 inference surfaces', async () => {
    const prevKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    try {
      initDb(':memory:');
      const app = createApp();
      // #149 made /v1 authenticate before parsing, so malformed bodies now
      // reach the normalized-400 path only after a valid key.
      const auth = { Authorization: `Bearer ${getUnifiedApiKey()}` };

      for (const path of ['/v1/chat/completions', '/v1/embeddings']) {
        const { status, body } = await post(app, path, '{"input":', auth);
        expect(status, path).toBe(400);
        expect(body?.error?.message, path).toBe('Request body is not valid JSON');
        expect(body?.error?.type, path).toBe('invalid_request_error');
        expect(body?.error?.code, path).toBe('invalid_json');
      }
    } finally {
      if (prevKey === undefined) delete process.env.ENCRYPTION_KEY;
      else process.env.ENCRYPTION_KEY = prevKey;
    }
  });

  it('keeps the normalized 400 in production (does not become a masked 500)', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const app = express();
      app.post('/anything', express.json(), (_req, res) => res.json({ ok: true }));
      app.use(errorHandler);
      const { status, body } = await post(app, '/anything', '{"x":}');
      expect(status).toBe(400);
      expect(body?.error?.type).toBe('invalid_request_error');
      expect(body?.error?.code).toBe('invalid_json');
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
