import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getUnifiedApiKey } from '../../db/index.js';

let app: Express;

async function request(method: string, path: string, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
});

describe('GET /v1/models/:id over-long id truncation (#575)', () => {
  it('404 message caps an over-long astral id without a trailing lone surrogate', async () => {
    const id = 'm'.repeat(79) + '😀' + 'z'.repeat(250);
    expect(id.length).toBeGreaterThan(300);
    const res = await request('GET', `/v1/models/${encodeURIComponent(id)}`, {
      Authorization: `Bearer ${getUnifiedApiKey()}`,
    });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('model_not_found');
    const message: string = res.body.error.message;
    expect(message).toBe(`Model not found: ${'m'.repeat(79)}`);
    expect(message).not.toMatch(/[\uD800-\uDBFF]/);
  });
});
