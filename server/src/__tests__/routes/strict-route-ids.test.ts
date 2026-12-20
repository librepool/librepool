import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { parseRouteId } from '../../lib/route-params.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let token = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    await res.text();
    return res.status;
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

describe('strict route id parsing (#345)', () => {
  it('accepts only bare decimal digits', () => {
    expect(parseRouteId('1000')).toBe(1000);
    expect(parseRouteId('0')).toBe(0);
    for (const bad of ['1e3', '0x10', '1.0', '+7', ' 7', '-5', '1000abc', '', '99999999999999999999']) {
      expect(parseRouteId(bad), bad).toBeNull();
    }
  });

  it('rejects non-decimal id spellings with 400 across route families', async () => {
    const cases: Array<[string, string, unknown?]> = [
      ['GET', '/api/conversations/1e3'],
      ['DELETE', '/api/conversations/0x10'],
      ['PATCH', '/api/client-profiles/1.0', {}],
      ['DELETE', '/api/client-profiles/+7'],
      ['DELETE', '/api/embeddings/custom/1e3'],
      ['DELETE', '/api/keys/1e3/cooldowns'],
      ['DELETE', '/api/keys/0x10/cooldowns/checkin'],
      ['PATCH', '/api/decisions/models/1.0', { enabled: false }],
      ['POST', '/api/decisions/models/+7/test', {}],
      ['DELETE', '/api/models/custom/1e3'],
      ['PATCH', '/api/models/0x10', {}],
      ['DELETE', '/api/models/+7'],
      ['POST', '/api/models/1.0/egress/test', {}],
      ['POST', '/api/models/%207/test', {}],
      ['PUT', '/api/media/1e3', {}],
      ['DELETE', '/api/media/custom/0x10'],
      ['PATCH', '/api/search/engines/1.0', {}],
      ['POST', '/api/search/engines/+7/test', { query: 'x' }],
    ];
    for (const [method, path, body] of cases) {
      expect(await request(method, path, body), `${method} ${path}`).toBe(400);
    }
  });

  it('rejects malformed ids without mutating the targeted row', async () => {
    const db = getDb();
    db.prepare(
      "INSERT INTO playground_conversations (id, title, messages_json, created_at_ms, updated_at_ms) VALUES (1000, 'keep', '[]', 1, 1)",
    ).run();
    expect(await request('DELETE', '/api/conversations/1e3')).toBe(400);
    expect(await request('DELETE', '/api/conversations/0x10')).toBe(400);
    expect(await request('DELETE', '/api/conversations/1000abc')).toBe(400);
    const row = db.prepare('SELECT title FROM playground_conversations WHERE id = 1000').get() as { title: string } | undefined;
    expect(row?.title).toBe('keep');
    db.prepare('DELETE FROM playground_conversations WHERE id = 1000').run();
  });

  it('still parses a plain decimal id (misses as 404, not 400)', async () => {
    expect(await request('GET', '/api/conversations/1000')).toBe(404);
    expect(await request('DELETE', '/api/models/custom/1000')).toBe(404);
  });
});
