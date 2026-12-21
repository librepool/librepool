import { describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../../db/index.js';
import { down, up } from '../../../db/migrations/20261221_000004_lifetime_success_error_counters.js';

describe('lifetime success/error counters migration (#122)', () => {
  it('backfills from the retained hourly aggregate once and is removable on down', () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    down(db);
    expect(db.prepare("SELECT key FROM settings WHERE key IN ('total_successes','total_errors')").all()).toHaveLength(0);

    db.prepare(`
      INSERT INTO request_hourly (hour, total_requests, success_count, error_count, input_tokens, output_tokens)
      VALUES ('2026-01-01 00:00:00', 7, 4, 2, 10, 20),
             ('2026-01-01 01:00:00', 3, 1, 1, 5, 6)
    `).run();

    up(db);
    const rows = db.prepare("SELECT key, value FROM settings WHERE key IN ('total_successes','total_errors')")
      .all() as Array<{ key: string; value: string }>;
    expect(Object.fromEntries(rows.map(r => [r.key, Number(r.value)]))).toEqual({
      total_successes: 5,
      total_errors: 3,
    });

    // Re-running up must not double-count.
    up(db);
    const after = db.prepare("SELECT value FROM settings WHERE key = 'total_successes'").get() as { value: string };
    expect(Number(after.value)).toBe(5);

    down(db);
    expect(db.prepare("SELECT key FROM settings WHERE key IN ('total_successes','total_errors')").all()).toHaveLength(0);
  });
});
