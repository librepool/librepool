import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { setCooldown } from '../../services/ratelimit.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let dashToken = '';

async function request(app: Express, method: string, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {},
  });
  const body = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body };
}

describe('penalty inspector custom endpoint attribution (#263)', () => {
  let app: Express;
  let modelA: number;
  let modelB: number;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();

    const db = getDb();
    const addModel = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, endpoint_scope)
      VALUES ('custom', 'shared-model', ?, 1, 1, ?)
    `);
    modelA = Number(addModel.run('Endpoint A', 'https://relay-a.example.com/v1').lastInsertRowid);
    modelB = Number(addModel.run('Endpoint B', 'https://relay-b.example.com/v1').lastInsertRowid);

    const secret = encrypt('custom-key');
    const addKey = db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', ?, ?, ?, ?, 'healthy', 1, ?)
    `);
    const keyA = Number(addKey.run('relay A', secret.encrypted, secret.iv, secret.authTag, 'https://relay-a.example.com/v1/').lastInsertRowid);
    addKey.run('relay B', secret.encrypted, secret.iv, secret.authTag, 'https://relay-b.example.com/v1');

    // Stamped request from A, a legacy (unattributed) request from A resolved
    // through its key's base_url, and a cooldown on A's key.
    db.prepare(`
      INSERT INTO requests (platform, model_id, key_id, status, latency_ms, error, model_db_id)
      VALUES ('custom', 'shared-model', ?, 'error', 101, 'A stamped failure', ?)
    `).run(keyA, modelA);
    db.prepare(`
      INSERT INTO requests (platform, model_id, key_id, status, latency_ms, error, model_db_id)
      VALUES ('custom', 'shared-model', ?, 'error', 202, 'A legacy failure', NULL)
    `).run(keyA);
    setCooldown('custom', 'shared-model', keyA, 60_000);
  });

  it('attributes errors and cooldowns only to the endpoint that produced them', async () => {
    const { status, body } = await request(app, 'GET', '/api/fallback/penalty-inspector');
    expect(status).toBe(200);
    const a = body.rows.find((r: any) => r.modelDbId === modelA);
    const b = body.rows.find((r: any) => r.modelDbId === modelB);
    expect(a).toBeDefined();
    expect(a.recentErrorCount).toBe(2);
    expect(a.cooldowns).toHaveLength(1);
    expect(a.reasons).toContain('cooldown');
    expect(a.reasons).toContain('recent_errors');
    expect(b).toBeUndefined();
  });

  it('falls back to the unscoped custom row when key_id is NULL (#263 review)', async () => {
    const db = getDb();
    const addModel = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, endpoint_scope)
      VALUES ('custom', ?, ?, 1, 1, ?)
    `);
    const legacy = Number(addModel.run('legacy-model', 'Unscoped legacy', '').lastInsertRowid);
    const scoped = Number(addModel.run('legacy-model', 'Scoped sibling', 'https://relay-a.example.com/v1').lastInsertRowid);

    db.prepare(`
      INSERT INTO requests (platform, model_id, key_id, status, latency_ms, error, model_db_id)
      VALUES ('custom', 'legacy-model', NULL, 'error', 333, 'legacy keyless failure', NULL)
    `).run();

    const { status, body } = await request(app, 'GET', '/api/fallback/penalty-inspector');
    expect(status).toBe(200);
    const unscoped = body.rows.find((r: any) => r.modelDbId === legacy);
    const sibling = body.rows.find((r: any) => r.modelDbId === scoped);
    expect(unscoped).toBeDefined();
    expect(unscoped.recentErrorCount).toBe(1);
    expect(unscoped.reasons).toContain('recent_errors');
    expect(sibling).toBeUndefined();
  });
});
