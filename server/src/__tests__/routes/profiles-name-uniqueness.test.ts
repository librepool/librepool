import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { resolveRoutingChain } from '../../services/router.js';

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

describe('profile name uniqueness and atomic writes (#293)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('rejects case-insensitive duplicate creates and renames with 409', async () => {
    const created = await request('POST', '/api/profiles', { name: 'Work', empty: true });
    expect(created.status).toBe(201);

    const createClash = await request('POST', '/api/profiles', { name: 'work', empty: true });
    expect(createClash.status).toBe(409);
    expect(createClash.body.error.message).toContain("Profile with name 'work' already exists");

    const other = await request('POST', '/api/profiles', { name: 'Other', empty: true });
    expect(other.status).toBe(201);
    const renameClash = await request('PUT', `/api/profiles/${other.body.id}`, { name: 'WORK' });
    expect(renameClash.status).toBe(409);
  });

  it('maps a unique-index conflict to 409 when the pre-check is raced', async () => {
    await request('POST', '/api/profiles', { name: 'Work', empty: true });
    const other = await request('POST', '/api/profiles', { name: 'Other', empty: true });

    const db = getDb() as any;
    const originalPrepare = db.prepare.bind(db);
    // Simulate another connection winning the check-then-act race: the
    // duplicate pre-check sees nothing, so the unique index is what rejects.
    db.prepare = (sql: string) => {
      if (sql.includes('SELECT id FROM profiles WHERE LOWER(name) = LOWER(?)')) {
        return { get: () => undefined };
      }
      return originalPrepare(sql);
    };
    try {
      const createRace = await request('POST', '/api/profiles', { name: 'WORK', empty: true });
      expect(createRace.status).toBe(409);
      expect(createRace.body.error.message).toContain("Profile with name 'WORK' already exists");

      const renameRace = await request('PUT', `/api/profiles/${other.body.id}`, { name: 'wOrK' });
      expect(renameRace.status).toBe(409);
      expect(renameRace.body.error.message).toContain("Profile with name 'wOrK' already exists");
    } finally {
      db.prepare = originalPrepare;
    }

    const rows = getDb().prepare('SELECT id FROM profiles WHERE LOWER(name) = ?').all('work') as { id: number }[];
    expect(rows).toHaveLength(1);
  });

  it('serializes concurrent create and rename races into one success and one 409', async () => {
    const [first, second] = await Promise.all([
      request('POST', '/api/profiles', { name: 'Race', empty: true }),
      request('POST', '/api/profiles', { name: 'race', empty: true }),
    ]);
    expect([first.status, second.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const created = first.status === 201 ? first.body : second.body;
    expect(created.name.toLowerCase()).toBe('race');

    const left = (await request('POST', '/api/profiles', { name: 'left', empty: true })).body;
    const right = (await request('POST', '/api/profiles', { name: 'right', empty: true })).body;
    const [renameA, renameB] = await Promise.all([
      request('PUT', `/api/profiles/${left.id}`, { name: 'Merged' }),
      request('PUT', `/api/profiles/${right.id}`, { name: 'merged' }),
    ]);
    expect([renameA.status, renameB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const merged = getDb().prepare('SELECT id FROM profiles WHERE LOWER(name) = ?').all('merged') as { id: number }[];
    expect(merged).toHaveLength(1);
  });

  it('rolls back profile creation when copying models fails', async () => {
    const db = getDb();
    db.exec(`
      CREATE TRIGGER fail_profile_copy
      BEFORE INSERT ON profile_models
      WHEN NEW.profile_id = (SELECT MAX(id) FROM profiles)
      BEGIN
        SELECT RAISE(ABORT, 'copy failed');
      END
    `);
    try {
      const res = await request('POST', '/api/profiles', { name: 'half-made' });
      expect(res.status).toBe(500);
      const row = db.prepare("SELECT id FROM profiles WHERE name = 'half-made'").get();
      expect(row).toBeUndefined();
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_profile_copy');
    }
  });

  it('rolls back profile deletion when repairing active_profile_id fails', async () => {
    const db = getDb();
    const profile = (await request('POST', '/api/profiles', { name: 'active-one', empty: true })).body;
    await request('POST', '/api/profiles/active', { profileId: profile.id });

    db.exec(`
      CREATE TRIGGER fail_active_fixup
      BEFORE UPDATE ON settings
      WHEN OLD.key = 'active_profile_id'
      BEGIN
        SELECT RAISE(ABORT, 'fixup failed');
      END
    `);
    try {
      const res = await request('DELETE', `/api/profiles/${profile.id}`);
      expect(res.status).toBe(500);
      expect(db.prepare('SELECT id FROM profiles WHERE id = ?').get(profile.id)).toBeDefined();
      const setting = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as {
        value: string;
      };
      expect(setting.value).toBe(String(profile.id));
    } finally {
      db.exec('DROP TRIGGER IF EXISTS fail_active_fixup');
    }
  });

  it('keeps auto:<name> routing unambiguous for each unique chain', async () => {
    const alpha = (await request('POST', '/api/profiles', { name: 'Alpha' })).body;
    const beta = (await request('POST', '/api/profiles', { name: 'Beta' })).body;
    expect(alpha.id).not.toBe(beta.id);

    expect(resolveRoutingChain('auto:alpha').strategyKey).toBe('auto:alpha');
    expect(resolveRoutingChain('auto:BETA').strategyKey).toBe('auto:beta');
    expect(resolveRoutingChain('auto:alpha').chain.every(row => typeof row.model_db_id === 'number')).toBe(true);
  });
});
