import { describe, expect, it } from 'vitest';
import { initDb, getDb } from '../../../db/index.js';
import { up, down } from '../../../db/migrations/20261221_000002_sessions_expires_at_index.js';

describe('sessions expires_at_ms index migration (#151)', () => {
  it('adds an expiry index used by the expired-session sweep and drops it on down', () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    down(db);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_expires_at'").get())
      .toBeUndefined();

    up(db);
    const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_sessions_expires_at'")
      .get() as { sql: string } | undefined;
    expect(index?.sql).toMatch(/sessions\s*\(\s*expires_at_ms\s*\)/i);

    const plan = db.prepare(`
      EXPLAIN QUERY PLAN
      DELETE FROM sessions
      WHERE rowid IN (
        SELECT rowid FROM sessions WHERE expires_at_ms <= ? LIMIT ?
      )
    `).all(100, 5000) as { detail: string }[];
    expect(plan.some(row => row.detail.includes('idx_sessions_expires_at'))).toBe(true);
  });
});
