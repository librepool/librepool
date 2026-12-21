import type Database from 'better-sqlite3';

export interface TodayStatsRow {
  requests: number;
  tokens: number;
}

export interface TodaySummaryRow extends TodayStatsRow {
  successRate: number | null;
}

// Direct SQL helpers over the server bundle's own SQLite connection (#318).
// Kept separate from stats.ts so tests can exercise the queries against a
// seeded in-memory database without needing the generated server.mjs bundle.

// `created_at` is stored as UTC text ("YYYY-MM-DD HH:MM:SS"). Comparing the
// plain indexed column against a UTC local-midnight cutoff keeps
// idx_requests_created_at usable; wrapping created_at in datetime() forced a
// full table scan on every popover open (#143).
const LOCAL_DAY_START_UTC =
  "datetime('now', 'localtime', 'start of day', 'utc')";

export function todaySummaryFromDb(db: Database.Database): TodaySummaryRow {
  // Mirrors server analytics: a 'canceled' request is neither a success nor a
  // failure, so it must not sit in either side of the rate. The headline
  // count still includes every row, matching totalRequests.
  const row = db
    .prepare(
      `
    SELECT COUNT(*) AS requests,
           COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS tokens,
           COUNT(CASE WHEN status <> 'canceled' THEN 1 END) AS total,
           COALESCE(SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END), 0) AS ok
    FROM requests
    WHERE created_at >= ${LOCAL_DAY_START_UTC}
  `,
    )
    .get() as { requests: number; tokens: number; total: number; ok: number };
  const successRate = row.total ? Math.round((row.ok / row.total) * 100) : null;
  return { requests: row.requests, tokens: row.tokens, successRate };
}

export function todayStatsFromDb(db: Database.Database): TodayStatsRow {
  const { requests, tokens } = todaySummaryFromDb(db);
  return { requests, tokens };
}

export function lastModelFromDb(db: Database.Database): string {
  const last = db
    .prepare('SELECT model_id FROM requests ORDER BY id DESC LIMIT 1')
    .get() as { model_id?: string } | undefined;
  return last?.model_id ?? '—';
}

export function hourlyRequestsFromDb(db: Database.Database): number[] {
  const buckets = new Array<number>(24).fill(0);
  // Aggregate 24 hourly buckets in SQL instead of pulling every row from the
  // last day into JS (#143). The plain-column range still uses the index.
  const rows = db
    .prepare(
      `
    SELECT CAST((CAST(strftime('%s', 'now') AS INTEGER) - CAST(strftime('%s', created_at) AS INTEGER)) / 3600 AS INTEGER) AS hours_ago,
           COUNT(*) AS n
    FROM requests
    WHERE created_at >= datetime('now', '-24 hours')
      AND created_at <= datetime('now')
    GROUP BY hours_ago
  `,
    )
    .all() as { hours_ago: number; n: number }[];
  for (const row of rows) {
    if (row.hours_ago >= 0 && row.hours_ago < 24)
      buckets[23 - row.hours_ago] = row.n;
  }
  return buckets;
}

export function successRateTodayFromDb(db: Database.Database): number | null {
  return todaySummaryFromDb(db).successRate;
}
