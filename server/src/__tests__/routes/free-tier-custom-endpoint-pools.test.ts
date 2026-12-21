import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { recordQuotaObservation } from '../../services/provider-quota.js';
import { getActiveProfileId } from '../../services/profile-models.js';
import { mintDashboardToken } from '../helpers/auth.js';

const SCOPE_A = 'http://127.0.0.1:9101/v1';
const SCOPE_B = 'http://127.0.0.1:9102/v1';
const SHARED_MODEL = 'deepseek-v3.1';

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

describe('free-tier pools for custom endpoints (#608)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    const db = getDb();
    db.prepare('UPDATE models SET enabled = 0').run();
    const profileId = getActiveProfileId(db);

    for (const [baseUrl, label, remaining] of [
      [SCOPE_A, 'relay-a', 400],
      [SCOPE_B, 'relay-b', 900],
    ] as const) {
      const enc = encrypt(`sk-${label}`);
      const keyId = Number(db.prepare(`
        INSERT INTO api_keys (platform, label, base_url, encrypted_key, iv, auth_tag, status, enabled)
        VALUES ('custom', ?, ?, ?, ?, ?, 'healthy', 1)
      `).run(label, baseUrl, enc.encrypted, enc.iv, enc.authTag).lastInsertRowid);
      const modelId = Number(db.prepare(`
        INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, key_id, endpoint_scope, monthly_token_budget)
        VALUES ('custom', ?, ?, 0, 0, 1, ?, ?, '~2M')
      `).run(SHARED_MODEL, SHARED_MODEL, keyId, baseUrl).lastInsertRowid);
      db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)')
        .run(modelId, label === 'relay-a' ? 1 : 2);
      if (profileId != null) {
        db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, ?, 1)')
          .run(profileId, modelId, label === 'relay-a' ? 1 : 2);
      }
      recordQuotaObservation({
        platform: 'custom', keyId, modelId: SHARED_MODEL, endpointScope: baseUrl,
        metric: 'requests', limit: 1000, remaining,
        resetAt: new Date(Date.now() + 60 * 60_000).toISOString(),
        source: 'header', confidence: 1,
      });
    }
  });

  it('reports a distinct pool and quota row for each custom endpoint serving the same model id', async () => {
    const { status, body } = await get(app, '/api/free-tier');
    expect(status).toBe(200);
    const customPools = (body.pools as any[]).filter(pool => pool.platform === 'custom');
    const byKey = new Map(customPools.map(pool => [pool.poolKey, pool]));
    expect(byKey.get(`custom:${SCOPE_A}::${SHARED_MODEL}`)).toMatchObject({
      modelCount: 1,
      memberModelIds: [SHARED_MODEL],
      quota: { metric: 'requests', limit: 1000, remaining: 400 },
    });
    expect(byKey.get(`custom:${SCOPE_B}::${SHARED_MODEL}`)).toMatchObject({
      modelCount: 1,
      memberModelIds: [SHARED_MODEL],
      quota: { metric: 'requests', limit: 1000, remaining: 900 },
    });
    expect(byKey.size).toBe(2);
    expect(byKey.has(`custom::${SHARED_MODEL}`)).toBe(false);
  });
});
