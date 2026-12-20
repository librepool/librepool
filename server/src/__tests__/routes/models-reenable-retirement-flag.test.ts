import { describe, it, expect, beforeAll } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  retireCatalogModelUpstream,
  reinstateUpstreamRetiredCatalogModel,
} from '../../services/model-state.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

describe('explicit model re-enable clears the retirement marker (#466)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('a profile the user disables after re-enabling stays disabled when the catalog reinstates', async () => {
    const db = getDb();
    const platform = 'groq';
    const modelId = 'reenable-retirement-model';
    const id = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
      VALUES (?, ?, ?, 5, 5, 'Medium', 1)
    `).run(platform, modelId, modelId).lastInsertRowid);
    const profileA = Number(db.prepare("INSERT INTO profiles (name, type) VALUES ('strict-a', 'custom')").run().lastInsertRowid);
    const profileB = Number(db.prepare("INSERT INTO profiles (name, type) VALUES ('strict-b', 'custom')").run().lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(id);
    for (const profileId of [profileA, profileB]) {
      db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)').run(profileId, id);
    }

    retireCatalogModelUpstream(db, id, platform, modelId, 'gone');
    expect(db.prepare('SELECT enabled, disabled_by_retirement AS m FROM fallback_config WHERE model_db_id = ?').get(id))
      .toEqual({ enabled: 0, m: 1 });
    const patched = await request('PATCH', `/api/models/${id}`, { enabled: true });
    expect(patched.status).toBe(200);

    const marks = db.prepare(`
      SELECT (SELECT disabled_by_retirement FROM fallback_config WHERE model_db_id = ?) AS fallbackMark,
             (SELECT disabled_by_retirement FROM profile_models WHERE profile_id = ? AND model_db_id = ?) AS profileMark
    `).get(id, profileA, id) as { fallbackMark: number; profileMark: number };
    expect(marks).toEqual({ fallbackMark: 0, profileMark: 0 });

    const reordered = await request('PUT', `/api/profiles/${profileA}/reorder`, [
      { modelDbId: id, priority: 1, enabled: false },
    ]);
    expect(reordered.status).toBe(200);

    reinstateUpstreamRetiredCatalogModel(db, platform, modelId);
    const enabledIn = (profileId: number) => (db.prepare(
      'SELECT enabled FROM profile_models WHERE profile_id = ? AND model_db_id = ?',
    ).get(profileId, id) as { enabled: number }).enabled;
    expect(enabledIn(profileA)).toBe(0);
    expect(enabledIn(profileB)).toBe(1);
  });
});
