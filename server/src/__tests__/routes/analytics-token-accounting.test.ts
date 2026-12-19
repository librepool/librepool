// #652: request_hourly, lifetime token counters and the analytics summary /
// timeline counted estimated input tokens from failed failover attempts.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { logRequest } from '../../lib/request-log.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let token = '';
const realFetch = globalThis.fetch;

async function get(path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json();
  server.close();
  return { status: res.status, body };
}

function setting(key: string) {
  return (getDb().prepare('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

describe('token aggregates count successes only (#652)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();

    logRequest('groq', 'llama-3.3-70b-versatile', null, 'error', 5000, 0, 10, 'boom');
    logRequest('groq', 'llama-3.3-70b-versatile', null, 'error', 5000, 0, 10, 'boom');
    logRequest('groq', 'llama-3.3-70b-versatile', null, 'success', 5000, 100, 20, null);
  });

  it('request_hourly keeps request counts for every status but tokens only for success', () => {
    const row = getDb().prepare(
      'SELECT total_requests, success_count, error_count, input_tokens, output_tokens FROM request_hourly',
    ).get() as Record<string, number>;
    expect(row).toEqual({
      total_requests: 3,
      success_count: 1,
      error_count: 2,
      input_tokens: 5000,
      output_tokens: 100,
    });
    expect(Number(setting('total_requests'))).toBe(3);
    expect(Number(setting('total_input_tokens'))).toBe(5000);
    expect(Number(setting('total_output_tokens'))).toBe(100);
  });

  it('analytics summary and timeline show only the successful tokens', async () => {
    const summary = await get('/api/analytics/summary?range=7d');
    expect(summary.status).toBe(200);
    expect(summary.body.totalRequests).toBe(3);
    expect(summary.body.totalInputTokens).toBe(5000);
    expect(summary.body.totalOutputTokens).toBe(100);
    expect(summary.body.successRate).toBe(33.3);

    const timeline = await get('/api/analytics/timeline?range=7d');
    expect(timeline.status).toBe(200);
    expect(timeline.body).toHaveLength(1);
    expect(timeline.body[0]).toMatchObject({
      requests: 3,
      successCount: 1,
      failureCount: 2,
      inputTokens: 5000,
      outputTokens: 100,
    });
  });

  it('a canceled request still counts in request totals without adding tokens', async () => {
    logRequest('groq', 'llama-3.3-70b-versatile', null, 'canceled', 4000, 0, 10, null);
    const row = getDb().prepare(
      'SELECT total_requests, success_count, error_count, input_tokens, output_tokens FROM request_hourly',
    ).get() as Record<string, number>;
    expect(row).toEqual({
      total_requests: 4,
      success_count: 1,
      error_count: 2,
      input_tokens: 5000,
      output_tokens: 100,
    });
    expect(Number(setting('total_requests'))).toBe(4);
    expect(Number(setting('total_input_tokens'))).toBe(5000);
  });
});
