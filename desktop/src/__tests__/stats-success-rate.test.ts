import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { successRateTodayFromDb } from '../stats-query.js';

let db: Database.Database;

function seed(rows: string[]) {
  db.exec('DELETE FROM requests');
  const insert = db.prepare(
    "INSERT INTO requests (status, created_at, input_tokens, output_tokens, model_id) VALUES (?, datetime('now'), 1, 1, 'm')",
  );
  for (const status of rows) insert.run(status);
}

describe('desktop popover success rate matches server analytics (#318)', () => {
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT,
      created_at TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      model_id TEXT
    )`);
  });

  it('excludes canceled rows from the denominator', () => {
    seed(['success', 'success', 'error', 'canceled', 'canceled', 'canceled']);
    expect(successRateTodayFromDb(db)).toBe(67);
  });

  it('returns null when the only rows today are canceled', () => {
    seed(['canceled', 'canceled']);
    expect(successRateTodayFromDb(db)).toBeNull();
  });

  it('returns null when there are no rows today', () => {
    seed([]);
    expect(successRateTodayFromDb(db)).toBeNull();
  });

  it('counts errors as decided failures', () => {
    seed(['error', 'canceled']);
    expect(successRateTodayFromDb(db)).toBe(0);
  });
});
