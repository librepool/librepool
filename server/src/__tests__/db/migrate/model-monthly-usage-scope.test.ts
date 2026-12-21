import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { up as legacyUp } from '../../../db/migrations/20261111_000001_model_monthly_usage.js';
import { up as successOnlyUp } from '../../../db/migrations/20261219_000001_model_monthly_usage_success_only.js';
import { up, down } from '../../../db/migrations/20261220_000003_model_monthly_usage_scope.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE models (
      id INTEGER PRIMARY KEY,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      endpoint_scope TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO models (id, platform, model_id, endpoint_scope) VALUES
      (1, 'groq', 'llama', ''),
      (2, 'custom', 'shared', 'http://127.0.0.1:18100/v1'),
      (3, 'custom', 'shared', 'http://127.0.0.1:18101/v1');
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY,
      platform TEXT NOT NULL,
      base_url TEXT
    );
    INSERT INTO api_keys (id, platform, base_url) VALUES
      (10, 'custom', 'http://127.0.0.1:18100/v1'),
      (11, 'custom', 'http://127.0.0.1:18101/v1');
    CREATE TABLE requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      key_id INTEGER,
      request_type TEXT NOT NULL DEFAULT 'chat',
      status TEXT NOT NULL DEFAULT 'success',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      model_db_id INTEGER
    );
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, created_at, model_db_id) VALUES
      ('custom', 'shared', 10, 'success', 100, 0, '2026-12-01 10:00:00', 2),
      ('custom', 'shared', 11, 'success', 50, 0, '2026-12-01 10:00:01', 3),
      ('groq', 'llama', NULL, 'success', 7, 3, '2026-12-01 10:00:02', 1);
  `);
  legacyUp(db);
  successOnlyUp(db);
  return db;
}

describe('model monthly usage endpoint scope migration (#228)', () => {
  it('backfills separate rows per model row id and keeps legacy pruned ledger rows', () => {
    const db = makeDb();
    try {
      db.prepare(`
        INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
        VALUES ('groq', 'pruned', '2026-09', 4321)
      `).run();
      up(db);
      expect(
        db.prepare('SELECT model_db_id, platform, model_id, month, tokens FROM model_monthly_usage ORDER BY model_db_id, month').all(),
      ).toEqual([
        { model_db_id: 0, platform: 'groq', model_id: 'pruned', month: '2026-09', tokens: 4321 },
        { model_db_id: 1, platform: 'groq', model_id: 'llama', month: '2026-12', tokens: 10 },
        { model_db_id: 2, platform: 'custom', model_id: 'shared', month: '2026-12', tokens: 100 },
        { model_db_id: 3, platform: 'custom', model_id: 'shared', month: '2026-12', tokens: 50 },
      ]);
      // Pruned ledger row survives (unresolvable model id 0) — re-run is idempotent.
      up(db);
      expect(
        db.prepare("SELECT model_db_id, tokens FROM model_monthly_usage WHERE platform = 'groq' AND model_id = 'pruned'").all(),
      ).toEqual([{ model_db_id: 0, tokens: 4321 }]);
    } finally {
      db.close();
    }
  });

  it('trigger resolves model_db_id from the request or key when legacy inserts leave it null', () => {
    const db = makeDb();
    try {
      up(db);
      db.exec(`
        INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, created_at, model_db_id) VALUES
          ('custom', 'shared', 10, 'success', 5, 5, '2026-12-02 10:00:00', NULL),
          ('custom', 'shared', 11, 'success', 9, 1, '2026-12-02 10:00:01', NULL),
          ('groq', 'llama', NULL, 'success', 3, 4, '2026-12-02 10:00:02', NULL);
      `);
      expect(
        db.prepare("SELECT model_db_id, tokens FROM model_monthly_usage WHERE month = '2026-12' ORDER BY model_db_id").all(),
      ).toEqual([
        { model_db_id: 1, tokens: 17 },
        { model_db_id: 2, tokens: 110 },
        { model_db_id: 3, tokens: 60 },
      ]);

      // Legacy 4-column direct inserts stick to old semantics (model_db_id 0).
      db.prepare("INSERT INTO model_monthly_usage (platform, model_id, month, tokens) VALUES ('groq', 'llama', '2026-11', 33)").run();
      expect(
        db.prepare("SELECT model_db_id, tokens FROM model_monthly_usage WHERE platform = 'groq' AND model_id = 'llama' AND month = '2026-11'").get(),
      ).toEqual({ model_db_id: 0, tokens: 33 });
    } finally {
      db.close();
    }
  });

  it('down collapses scopes back to the legacy table keyed by platform/model/month', () => {
    const db = makeDb();
    try {
      up(db);
      down(db);
      expect(
        db.prepare('SELECT platform, model_id, month, tokens FROM model_monthly_usage ORDER BY platform, model_id, month').all(),
      ).toEqual([
        { platform: 'custom', model_id: 'shared', month: '2026-12', tokens: 150 },
        { platform: 'groq', model_id: 'llama', month: '2026-12', tokens: 10 },
      ]);
    } finally {
      db.close();
    }
  });
});
