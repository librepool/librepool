import { beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import {
  hourlyRequestsFromDb,
  successRateTodayFromDb,
  todayStatsFromDb,
  todaySummaryFromDb,
} from '../stats-query.js';

// #143: popover stats used to wrap `created_at` in datetime(), defeating
// idx_requests_created_at (full table scan twice per popover open), and pulled
// every row from the last 24h just to bucket them in JS. The queries must
// compare the plain indexed column and aggregate hourly counts in SQL.
let db: Database.Database;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT,
      created_at TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      model_id TEXT
    );
    CREATE INDEX idx_requests_created_at ON requests(created_at);
  `);
});

function insertAt(status: string, when: string, input: number, output: number) {
  db.prepare(
    `INSERT INTO requests (status, created_at, input_tokens, output_tokens, model_id)
     VALUES (?, ${when}, ?, ?, 'm')`,
  ).run(status, input, output);
}

describe('desktop popover today boundary (#143)', () => {
  it('includes local-midnight UTC cutoff and excludes the second before it', () => {
    insertAt(
      'success',
      "datetime('now', 'localtime', 'start of day', 'utc', '-1 second')",
      100,
      0,
    );
    insertAt(
      'success',
      "datetime('now', 'localtime', 'start of day', 'utc')",
      1,
      2,
    );
    insertAt('error', "datetime('now')", 3, 4);

    expect(todayStatsFromDb(db)).toEqual({ requests: 2, tokens: 10 });
    expect(todaySummaryFromDb(db)).toEqual({
      requests: 2,
      tokens: 10,
      successRate: 50,
    });
  });

  it('combines headline totals and success rate in one aggregate with canceled excluded from the rate', () => {
    insertAt('success', "datetime('now')", 1, 1);
    insertAt('error', "datetime('now')", 3, 4);
    insertAt('canceled', "datetime('now')", 5, 6);

    expect(todayStatsFromDb(db)).toEqual({ requests: 3, tokens: 20 });
    expect(successRateTodayFromDb(db)).toBe(50);
    expect(todaySummaryFromDb(db)).toEqual({
      requests: 3,
      tokens: 20,
      successRate: 50,
    });
  });

  it('returns null success rate when only canceled rows exist today', () => {
    insertAt('canceled', "datetime('now')", 1, 1);
    expect(todaySummaryFromDb(db)).toEqual({
      requests: 1,
      tokens: 2,
      successRate: null,
    });
  });
});

describe('desktop popover hourly buckets (#143)', () => {
  it('aggregates the rolling 24h window into 24 buckets and drops older/future rows', () => {
    insertAt('success', "datetime('now')", 1, 1);
    insertAt('success', "datetime('now', '-1 hours')", 1, 1);
    insertAt('success', "datetime('now', '-2 hours', '-30 minutes')", 1, 1);
    insertAt('success', "datetime('now', '-24 hours')", 1, 1);
    insertAt('success', "datetime('now', '-25 hours')", 1, 1);
    insertAt('success', "datetime('now', '+10 minutes')", 1, 1);

    const buckets = hourlyRequestsFromDb(db);
    expect(buckets).toHaveLength(24);
    expect(buckets[23]).toBe(1);
    expect(buckets[22]).toBe(1);
    expect(buckets[21]).toBe(1);
    expect(buckets.reduce((a, b) => a + b, 0)).toBe(3);
  });
});

describe('desktop popover stats query plans (#143)', () => {
  function capture() {
    const sqls: string[] = [];
    const wrapped = new Proxy(db, {
      get(target, prop) {
        if (prop === 'prepare') {
          return (sql: string) => {
            sqls.push(sql);
            return target.prepare(sql);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as Database.Database;
    return { wrapped, sqls };
  }

  function assertIndexPlan(sql: string) {
    const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as {
      detail: string;
    }[];
    expect(
      plan.some((row) => row.detail.includes('idx_requests_created_at')),
    ).toBe(true);
    expect(plan.some((row) => row.detail.startsWith('SCAN requests'))).toBe(
      false,
    );
  }

  it('uses idx_requests_created_at for today stats and success rate', () => {
    const { wrapped, sqls } = capture();
    todaySummaryFromDb(wrapped);
    todayStatsFromDb(wrapped);
    successRateTodayFromDb(wrapped);
    expect(sqls).toHaveLength(3);
    for (const sql of sqls) assertIndexPlan(sql);
  });

  it('aggregates hourly buckets in SQL over an indexed range', () => {
    const { wrapped, sqls } = capture();
    hourlyRequestsFromDb(wrapped);
    expect(sqls).toHaveLength(1);
    expect(sqls[0]).toMatch(/GROUP\s+BY/i);
    assertIndexPlan(sqls[0]);
  });
});
