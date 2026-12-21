// Migration: index sessions.expires_at_ms for the expired-session sweep (#151)
// Created: 2026-12-21
//
// DOWN: reversible (DROP INDEX).
//
// The retention sweep deletes expired dashboard sessions (`expires_at_ms <= ?`),
// but the table only had `idx_sessions_user(user_id)`, so the sweep scanned the
// whole table. This index matches the sweep predicate.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.prepare(`
    CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
      ON sessions(expires_at_ms)
  `).run();
}

export function down(db: Db): void {
  db.prepare('DROP INDEX IF EXISTS idx_sessions_expires_at').run();
}
