import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';
import { getActiveProfileId } from '../../services/profile-models.js';
import { mintDashboardToken } from '../helpers/auth.js';

// #197: custom endpoints share platform = 'custom' but have separate
// allowances per base_url. /api/free-tier must not collapse two relays that
// serve the same model id into one pool or scale by every custom key.

let dashToken = '';

async function get(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: { Authorization: `Bearer ${dashToken}` },
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

function insertCustomKey(baseUrl: string, label: string, enabled = 1): number {
  const enc = encrypt(`custom-${label}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', ?, ?, ?, ?, 'healthy', ?, ?)
  `).run(label, enc.encrypted, enc.iv, enc.authTag, enabled, baseUrl).lastInsertRowid);
}

function insertCustomModel(modelId: string, baseUrl: string, keyId: number, budget: string): number {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                        size_label, monthly_token_budget, enabled, key_id, endpoint_scope)
    VALUES ('custom', ?, ?, 50, 50, '', ?, 1, ?, ?)
  `).run(modelId, modelId, budget, keyId, endpointScopeForBaseUrl(baseUrl));
  const id = Number(info.lastInsertRowid);
  const profileId = getActiveProfileId(getDb());
  if (profileId != null) {
    getDb().prepare(`
      INSERT INTO profile_models (profile_id, model_db_id, priority, enabled)
      VALUES (?, ?, ?, 1)
    `).run(profileId, id, id + 1000);
  }
  return id;
}

function future(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function observe(row: {
  keyId: number; pool: string; metric: string;
  limit: number | null; remaining: number | null; resetAt: string | null; observedAt: string;
}) {
  getDb().prepare(`
    INSERT INTO provider_quota_state
      (platform, key_id, quota_pool_key, metric, limit_value, remaining_value, reset_at, reset_strategy, source, confidence, observed_at, updated_at)
    VALUES ('custom', ?, ?, ?, ?, ?, ?, 'provider_reported', 'header', 1, ?, ?)
  `).run(row.keyId, row.pool, row.metric, row.limit, row.remaining, row.resetAt, row.observedAt, row.observedAt);
}

describe('free-tier pools keep custom endpoints separate (#197)', () => {
  let app: Express;
  const relayA = 'http://relay-a.example/v1';
  const relayB = 'http://relay-b.example/v1';
  const relayC = 'http://relay-c.example/v1';
  let keyA = 0;
  let keyB = 0;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();

    // Only our custom models are enabled.
    db.prepare('UPDATE models SET enabled = 0').run();

    keyA = insertCustomKey(relayA, 'relay-a');
    keyB = insertCustomKey(relayB, 'relay-b');
    const keyC = insertCustomKey(relayC, 'relay-c-off', 0);

    // Both relays serve the same model id, each with its own ~1M allowance.
    insertCustomModel('shared-model', relayA, keyA, '~1M');
    insertCustomModel('shared-model', relayB, keyB, '~1M');
    // A disabled endpoint's model is not in play.
    insertCustomModel('orphan-model', relayC, keyC, '~3M');

    // Observations are stored under the endpoint-less custom::<model> pool key.
    observe({ keyId: keyA, pool: 'custom::shared-model', metric: 'tokens', limit: 5_000_000, remaining: 4_000_000, resetAt: future(600), observedAt: '2026-01-01 00:00:00' });
    observe({ keyId: keyB, pool: 'custom::shared-model', metric: 'tokens', limit: 5_000_000, remaining: 1_000_000, resetAt: future(300), observedAt: '2026-01-02 00:00:00' });
  });

  it('emits one pool per custom endpoint with its own key count and budget', async () => {
    const { status, body } = await get(app, '/api/free-tier');
    expect(status).toBe(200);

    const poolA = body.pools.find((p: any) => p.poolKey === `custom:${relayA}::shared-model`);
    const poolB = body.pools.find((p: any) => p.poolKey === `custom:${relayB}::shared-model`);
    expect(poolA).toBeDefined();
    expect(poolB).toBeDefined();

    for (const pool of [poolA, poolB]) {
      expect(pool.platform).toBe('custom');
      expect(pool.modelCount).toBe(1);
      expect(pool.memberModelIds).toEqual(['shared-model']);
      expect(pool.keyCount).toBe(1);
      expect(pool.documentedBudget).toBe(1_000_000);
    }
    // No endpoint-less pool and no pool for the disabled endpoint.
    expect(body.pools.some((p: any) => p.poolKey === 'custom::shared-model')).toBe(false);
    expect(body.pools.some((p: any) => p.poolKey === `custom:${relayC}::orphan-model`)).toBe(false);
    expect(body.summary.documentedMonthlyTokens).toBe(2_000_000);
  });

  it('re-homes quota observations under the key endpoint instead of summing relays', async () => {
    const { body } = await get(app, '/api/free-tier');
    const poolA = body.pools.find((p: any) => p.poolKey === `custom:${relayA}::shared-model`);
    const poolB = body.pools.find((p: any) => p.poolKey === `custom:${relayB}::shared-model`);
    expect(poolA.quota).toMatchObject({ metric: 'tokens', remaining: 4_000_000, limit: 5_000_000, keyCount: 1 });
    expect(poolB.quota).toMatchObject({ metric: 'tokens', remaining: 1_000_000, limit: 5_000_000, keyCount: 1 });
  });
});
