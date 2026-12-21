import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { initServerLogs, queryLogs, resetServerLogsForTest } from '../../lib/server-logs.js';
import { installLogRedaction } from '../../lib/log-redaction.js';
import { generateResetCode } from '../../lib/reset-code.js';
import { generateSetupCode } from '../../lib/setup-code.js';

// #201: the one-time password-reset and first-run setup codes must stay on the
// real console for operators, but never reach the dashboard-visible log ring
// or GET /api/logs.

async function getLogs(app: Express, token: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}/api/logs`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

describe('one-time codes stay out of the dashboard log ring (#201)', () => {
  let app: Express;
  let token: string;
  let restore: (() => void) | null = null;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.LIBREPOOL_INSTALL_METHOD;
    delete process.env.LIBREPOOL_HOST_BIND;
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM server_logs').run();
    resetServerLogsForTest();
    initServerLogs();
  });

  afterEach(() => {
    restore?.();
    restore = null;
    vi.restoreAllMocks();
  });

  afterAll(() => {
    delete process.env.LIBREPOOL_INSTALL_METHOD;
    delete process.env.LIBREPOOL_HOST_BIND;
  });

  it('masks reset and setup codes only in the recording tap, keeping console output greppable', async () => {
    const seen: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      seen.push(args.map(String).join(' '));
    };

    restore = installLogRedaction();
    let resetCode = '';
    let setupCode = '';
    try {
      resetCode = generateResetCode('owner@example.com');
      setupCode = generateSetupCode();
    } finally {
      restore();
      restore = null;
      console.log = origLog;
    }

    // The terminal/docker logs still carry the lines operators grep for.
    expect(seen).toContain('  Password-reset code: ' + resetCode);
    expect(seen).toContain('  First-run setup code: ' + setupCode);

    // The ring and the dashboard endpoint must not contain either code.
    const messages = queryLogs().map(entry => entry.message).join('\n');
    expect(messages).not.toContain(resetCode);
    expect(messages).not.toContain(setupCode);
    expect(messages).toContain('Password-reset code:');
    expect(messages).toContain('First-run setup code:');

    const fetched = await getLogs(app, token);
    expect(fetched.status).toBe(200);
    const bodyText = JSON.stringify(fetched.body);
    expect(bodyText).not.toContain(resetCode);
    expect(bodyText).not.toContain(setupCode);
  });
});
