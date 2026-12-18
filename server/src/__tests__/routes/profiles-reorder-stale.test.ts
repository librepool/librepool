import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

describe('PUT /api/profiles/:id/reorder stale/duplicate model ids (#558)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('ignores unknown model ids and collapses duplicates instead of 500', async () => {
    const db = getDb();
    const models = db.prepare('SELECT id FROM models WHERE enabled = 1 ORDER BY id LIMIT 2').all() as { id: number }[];
    expect(models).toHaveLength(2);
    const profile = (await request('POST', '/api/profiles', { name: 'stale-reorder', empty: true })).body;

    const res = await request('PUT', `/api/profiles/${profile.id}/reorder`, [
      { modelDbId: models[0].id, priority: 1, enabled: true },
      { modelDbId: 999999, priority: 2, enabled: true },
      { modelDbId: models[0].id, priority: 3, enabled: false },
      { modelDbId: models[1].id, priority: 4, enabled: true },
    ]);

    expect(res.status).toBe(200);
    const rows = db.prepare(
      'SELECT model_db_id FROM profile_models WHERE profile_id = ? ORDER BY priority',
    ).all(profile.id) as { model_db_id: number }[];
    expect(rows.map(r => r.model_db_id).sort((a, b) => a - b)).toEqual([models[0].id, models[1].id].sort((a, b) => a - b));
  });
});
