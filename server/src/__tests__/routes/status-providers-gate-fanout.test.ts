import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

async function getProviders(app: Express, unifiedKey: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/providers`, {
    headers: { Authorization: `Bearer ${unifiedKey}` },
  });
  const body = await res.json();
  server.close();
  return body as {
    providers: Array<Record<string, unknown> & { platform: string; status: string }>;
    counts: Record<string, number>;
  };
}

function insertKey(platform: string): number {
  const secret = encrypt(`${platform}-${Math.random()}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag).lastInsertRowid);
}

function insertModel(platform: string, modelId: string): void {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled)
    VALUES (?, ?, ?, 50, 50, 32000, 1)
  `).run(platform, modelId, modelId);
}

function cool(platform: string, modelId: string, keyId: number, expiresAtMs: number): void {
  getDb().prepare(`
    INSERT OR REPLACE INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms)
    VALUES (?, ?, ?, ?)
  `).run(platform, modelId, keyId, expiresAtMs);
}

describe('/v1/providers gate fan-out is batched (#190)', () => {
  let app: Express;
  let unifiedKey = '';

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    unifiedKey = getUnifiedApiKey();
  });

  beforeEach(() => {
    initDb(':memory:');
    getDb().prepare('UPDATE models SET enabled = 0').run();
    clearAllCooldowns();
    unifiedKey = getUnifiedApiKey();
  });

  it('keeps the rate_limited verdict while issuing far fewer statements for many blocked models x keys', async () => {
    const platform = 'groq';
    const keys = Array.from({ length: 5 }, () => insertKey(platform));
    const modelIds = Array.from({ length: 20 }, (_, i) => `model-${i}`);
    for (const id of modelIds) insertModel(platform, id);
    const expires = Date.now() + 120_000;
    for (const id of modelIds) for (const key of keys) cool(platform, id, key, expires);

    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare');
    let body: Awaited<ReturnType<typeof getProviders>>;
    try {
      body = await getProviders(app, unifiedKey);
    } finally {
      const calls = prepareSpy.mock.calls.length;
      prepareSpy.mockRestore();
      // 20 models x 5 keys x per-candidate router gates used to prepare
      // 150+ statements per poll; the snapshot scan stays constant.
      expect(calls, `prepared ${calls} statements`).toBeLessThanOrEqual(40);
    }

    const p = body.providers.find(x => x.platform === platform)!;
    expect(p.status).toBe('rate_limited');
    expect(p.cooling_routes).toBe(100);
    expect(body.counts).toMatchObject({ healthy: 0, rate_limited: 1 });
  });

  it('keeps a healthy platform response identical while the catalog is large', async () => {
    const platform = 'groq';
    const keys = Array.from({ length: 5 }, () => insertKey(platform));
    const modelIds = Array.from({ length: 20 }, (_, i) => `model-${i}`);
    for (const id of modelIds) insertModel(platform, id);
    const expires = Date.now() + 120_000;
    // Every model but the last is cooling on every key; the last model is free.
    for (const id of modelIds.slice(0, -1)) for (const key of keys) cool(platform, id, key, expires);

    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare');
    let body: Awaited<ReturnType<typeof getProviders>>;
    try {
      body = await getProviders(app, unifiedKey);
    } finally {
      const calls = prepareSpy.mock.calls.length;
      prepareSpy.mockRestore();
      expect(calls, `prepared ${calls} statements`).toBeLessThanOrEqual(40);
    }

    const p = body.providers.find(x => x.platform === platform)!;
    expect(p.status).toBe('healthy');
    expect(p.cooling_routes).toBe(95);
    expect(body.counts).toMatchObject({ healthy: 1, rate_limited: 0 });
  });
});
