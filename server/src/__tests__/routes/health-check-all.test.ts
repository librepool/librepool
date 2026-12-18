import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { resolveProvider } from '../../providers/index.js';
import { healthRouter } from '../../routes/health.js';
import { checkAllKeys } from '../../services/health.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('POST /api/health/check-all waits for a forced manual pass (#378)', () => {
  let server: Server;
  let url: string;
  let token: string;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    token = mintDashboardToken();
    const app = express();
    app.use(express.json());
    app.use('/api/health', requireAuth, healthRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function addKey(secret: string, status: string, recent: boolean): number {
    const enc = encrypt(secret);
    const row = getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status, last_checked_at)
      VALUES ('groq', ?, ?, ?, ?, 1, ?, ${recent ? "datetime('now')" : 'NULL'})
    `).run(labelFor(secret), enc.encrypted, enc.iv, enc.authTag, status);
    return Number(row.lastInsertRowid);
  }

  function labelFor(secret: string): string { return secret; }

  it('the route does not return before the forced pass checks a recently-skipped key', async () => {
    addKey('pending-secret', 'unknown', false);
    const recent = addKey('recent-secret', 'healthy', true);
    const provider = resolveProvider('groq')!;
    let start!: () => void;
    const started = new Promise<void>(r => { start = r; });
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const seen: string[] = [];
    vi.spyOn(provider, 'validateKey').mockImplementation(async (apiKey: string) => {
      seen.push(apiKey);
      if (apiKey === 'pending-secret') { start(); await gate; }
      return true;
    });

    const first = checkAllKeys();
    await started;

    const resPromise = fetch(`${url}/api/health/check-all`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    await new Promise(r => setTimeout(r, 50));
    release();
    await first;
    const res = await resPromise;
    expect(res.status).toBe(200);

    // The follow-up route pass must actually validate the recently-checked key.
    expect(recent).toBeGreaterThan(0);
    expect(seen).toContain('recent-secret');
  });
});
