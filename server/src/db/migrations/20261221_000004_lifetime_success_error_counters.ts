// Migration: seed lifetime success/error counters from the retained hourly aggregate (#122)
// Created: 2026-12-21
//
// DOWN: reversible (deletes the two settings keys).
//
// `range=all` analytics used to derive its success rate from request_hourly,
// which is pruned on the same age bound as the raw requests table while the
// lifetime totals in `settings` are never pruned. Persist lifetime
// total_successes/total_errors alongside total_requests so the All-time rate
// covers the same window as its totals. Backfill once from the still-present
// hourly aggregate; hours pruned before this migration are unrecoverable here.

import type { Db } from '../types.js';

function tableExists(db: Db, name: string): boolean {
  return !!db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .get(name);
}

export function up(db: Db): void {
  if (!tableExists(db, 'settings')) return;
  let successes = 0;
  let errors = 0;
  if (tableExists(db, 'request_hourly')) {
    const totals = db.prepare(`
      SELECT
        COALESCE(SUM(success_count), 0) AS successes,
        COALESCE(SUM(error_count), 0) AS errors
      FROM request_hourly
    `).get() as { successes: number; errors: number };
    successes = totals.successes;
    errors = totals.errors;
  }
  const insert = db.prepare(`
    INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)
  `);
  insert.run('total_successes', String(successes));
  insert.run('total_errors', String(errors));
}

export function down(db: Db): void {
  db.prepare(`DELETE FROM settings WHERE key IN ('total_successes', 'total_errors')`).run();
}
