import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  await new Promise<void>(resolve => server.close(() => resolve()));
  return { status: res.status, body: data };
}

describe('fallback ?profile= pin rejects trailing garbage (#214)', () => {
  let modelA: number;
  let modelB: number;
  let profileA: number;
  let profileB: number;

  const chainRow = (profileId: number, modelDbId: number) => getDb()
    .prepare('SELECT priority, enabled FROM profile_models WHERE profile_id = ? AND model_db_id = ?')
    .get(profileId, modelDbId) as { priority: number; enabled: number } | undefined;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();

    const db = getDb();
    const models = db.prepare('SELECT id FROM models WHERE enabled = 1 ORDER BY id LIMIT 2').all() as { id: number }[];
    modelA = models[0].id;
    modelB = models[1].id;

    profileA = Number(db.prepare(
      "INSERT INTO profiles (name, emoji, color, type, sort_order) VALUES ('pin-a', '', '#111111', 'custom', 10)",
    ).run().lastInsertRowid);
    profileB = Number(db.prepare(
      "INSERT INTO profiles (name, emoji, color, type, sort_order) VALUES ('pin-b', '', '#222222', 'custom', 11)",
    ).run().lastInsertRowid);
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM profile_models WHERE profile_id IN (?, ?)').run(profileA, profileB);
    // Distinct chains: A has modelA enabled at priority 1; B has modelB at
    // priority 7 enabled, and modelA disabled. A pin that silently falls back
    // to the wrong chain is visible in the returned rows.
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)')
      .run(profileA, modelA);
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 7, 1)')
      .run(profileB, modelB);
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 8, 0)')
      .run(profileB, modelA);
    db.prepare("INSERT INTO settings (key, value) VALUES ('active_profile_id', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(String(profileA));
  });

  const rowOf = (rows: any[], modelDbId: number) => rows.find(r => r.modelDbId === modelDbId);

  it('rejects malformed profile pins on GET with 404 and the existing message', async () => {
    for (const suffix of ['abc', '.9']) {
      const raw = `${profileB}${suffix}`;
      const res = await request('GET', `/api/fallback?profile=${encodeURIComponent(raw)}`);
      expect(res.status, raw).toBe(404);
      expect(res.body?.error?.message).toBe(`no such profile: ${raw}`);
    }
  });

  it('rejects malformed profile pins on PUT with 404 and leaves both chains untouched', async () => {
    const db = getDb();
    const globalBefore = db.prepare('SELECT priority, enabled FROM fallback_config WHERE model_db_id = ?').get(modelA);
    const payload = [{ modelDbId: modelA, priority: 99, enabled: true }];
    for (const suffix of ['abc', '.9']) {
      const raw = `${profileB}${suffix}`;
      const res = await request('PUT', `/api/fallback?profile=${encodeURIComponent(raw)}`, payload);
      expect(res.status, raw).toBe(404);
      expect(res.body?.error?.message).toBe(`no such profile: ${raw}`);
    }
    expect(chainRow(profileB, modelA)).toEqual({ priority: 8, enabled: 0 });
    expect(chainRow(profileB, modelB)).toEqual({ priority: 7, enabled: 1 });
    expect(chainRow(profileA, modelA)).toEqual({ priority: 1, enabled: 1 });
    expect(chainRow(profileA, modelB)).toBeUndefined();
    expect(db.prepare('SELECT priority, enabled FROM fallback_config WHERE model_db_id = ?').get(modelA)).toEqual(globalBefore);
  });

  it('still pins a well-formed profile id on GET and PUT', async () => {
    const pinned = await request('GET', `/api/fallback?profile=${profileB}`);
    expect(pinned.status).toBe(200);
    expect(rowOf(pinned.body, modelB)).toMatchObject({ priority: 7, enabled: true });
    expect(rowOf(pinned.body, modelA)).toMatchObject({ priority: 8, enabled: false });

    const put = await request('PUT', `/api/fallback?profile=${profileA}`, [
      { modelDbId: modelB, priority: 3, enabled: true },
    ]);
    expect(put.status).toBe(200);
    expect(chainRow(profileA, modelB)).toEqual({ priority: 3, enabled: 1 });
    expect(chainRow(profileB, modelB)).toEqual({ priority: 7, enabled: 1 });
  });

  it('uses the active chain when no profile pin is supplied', async () => {
    const res = await request('GET', '/api/fallback');
    expect(res.status).toBe(200);
    expect(rowOf(res.body, modelA)).toMatchObject({ priority: 1, enabled: true });
    expect(rowOf(res.body, modelB)).toMatchObject({ enabled: false });
  });
});
