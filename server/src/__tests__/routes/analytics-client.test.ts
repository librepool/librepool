import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';

async function get(app: Express, path: string, token: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await response.json();
  server.close();
  return { status: response.status, body: body as any };
}

describe('GET /api/analytics/by-client', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM requests').run();
    const insert = getDb().prepare(`
      INSERT INTO requests
        (platform, model_id, status, input_tokens, output_tokens, latency_ms, client_agent)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run('groq', 'coder', 'success', 10, 5, 100, 'claude-code');
    insert.run('groq', 'coder', 'error', 8, 0, 300, 'claude-code');
    insert.run('google', 'flash', 'success', 4, 2, 80, 'gemini-cli');
  });

  it('groups request volume and success by detected agent', async () => {
    const response = await get(app, '/api/analytics/by-client?range=7d', token);
    expect(response.status).toBe(200);
    expect(response.body[0]).toMatchObject({
      clientAgent: 'claude-code',
      requests: 2,
      successRate: 50,
      avgLatencyMs: 200,
    });
    expect(response.body[1]).toMatchObject({
      clientAgent: 'gemini-cli',
      requests: 1,
      successRate: 100,
    });
  });

  it('coalesces NULL and literal unknown client_agent into a single unknown row (#215)', async () => {
    const db = getDb();
    const sqliteAt = (ms: number) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
    const earlier = sqliteAt(Date.now() - 2 * 60 * 60 * 1000);
    const later = sqliteAt(Date.now() - 60 * 60 * 1000);
    const insert = db.prepare(`
      INSERT INTO requests
        (platform, model_id, status, input_tokens, output_tokens, latency_ms, client_agent, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    // Rows logged with no client context (SQL NULL) and unrecognised User-Agents
    // (the literal string 'unknown' from classifyClientAgent) are both real.
    insert.run('groq', 'coder', 'success', 11, 3, 100, null, earlier);
    insert.run('groq', 'coder', 'success', 22, 4, 100, 'unknown', later);

    const response = await get(app, '/api/analytics/by-client?range=7d', token);
    expect(response.status).toBe(200);

    const unknownRows = response.body.filter((r: any) => r.clientAgent === 'unknown');
    expect(unknownRows).toHaveLength(1);
    expect(unknownRows[0]).toMatchObject({
      requests: 2,
      totalInputTokens: 33,
      totalOutputTokens: 7,
    });
    expect(unknownRows[0].lastSeenAt).toBe(later.replace(' ', 'T') + 'Z');

    // A recognised agent remains its own group.
    const claude = response.body.find((r: any) => r.clientAgent === 'claude-code');
    expect(claude).toMatchObject({ requests: 2 });
  });
});
