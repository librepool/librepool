import type Database from 'better-sqlite3';

export interface TodayStatsRow {
  requests: number;
  tokens: number;
}

// Direct SQL helpers over the server bundle's own SQLite connection (#318).
// Kept separate from stats.ts so tests can exercise the queries against a
// seeded in-memory database without needing the generated server.mjs bundle.

// `created_at` is stored as UTC text; compare in localtime so "today" matches
// the menu bar's wall clock.
export function todayStatsFromDb(db: Database.Database): TodayStatsRow {
  const row = db.prepare(`
    SELECT COUNT(*) AS requests,
           COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS tokens
    FROM requests
    WHERE datetime(created_at, 'localtime') >= datetime('now', 'localtime', 'start of day')
  `).get() as { requests: number; tokens: number };
  return { requests: row.requests, tokens: row.tokens };
}

export function lastModelFromDb(db: Database.Database): string {
  const last = db.prepare(
    'SELECT model_id FROM requests ORDER BY id DESC LIMIT 1',
  ).get() as { model_id?: string } | undefined;
  return last?.model_id ?? '—';
}

export function hourlyRequestsFromDb(db: Database.Database): number[] {
  const buckets = new Array<number>(24).fill(0);
  const rows = db.prepare(
    "SELECT created_at FROM requests WHERE created_at >= datetime('now', '-24 hours')",
  ).all() as { created_at: string }[];
  const now = Date.now();
  for (const r of rows) {
    const t = Date.parse(r.created_at.replace(' ', 'T') + 'Z');
    if (Number.isNaN(t)) continue;
    const hoursAgo = Math.floor((now - t) / 3_600_000);
    if (hoursAgo >= 0 && hoursAgo < 24) buckets[23 - hoursAgo]++;
  }
  return buckets;
}

export function successRateTodayFromDb(db: Database.Database): number | null {
  // Mirrors server analytics: a 'canceled' request is neither a success nor a
  // failure, so it must not sit in either side of the rate. The headline
  // todayStats count above still includes every row, matching totalRequests.
  const row = db.prepare(`
    SELECT COUNT(CASE WHEN status <> 'canceled' THEN 1 END) AS total,
           COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS ok
    FROM requests
    WHERE datetime(created_at, 'localtime') >= datetime('now', 'localtime', 'start of day')
  `).get() as { total: number; ok: number };
  if (!row.total) return null;
  return Math.round((row.ok / row.total) * 100);
}
