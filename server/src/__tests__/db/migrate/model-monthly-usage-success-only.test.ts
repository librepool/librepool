import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { up as legacyUp } from '../../../db/migrations/20261111_000001_model_monthly_usage.js';
import { up, down } from '../../../db/migrations/20261219_000001_model_monthly_usage_success_only.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE requests (
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      request_type TEXT NOT NULL DEFAULT 'chat',
      status TEXT NOT NULL DEFAULT 'success',
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );
    INSERT INTO requests (platform, model_id, request_type, status, input_tokens, output_tokens, created_at) VALUES
      ('groq', 'failed', 'chat', 'error', 5000, 0, '2026-12-01 10:00:00'),
      ('groq', 'failed', 'chat', 'error', 5000, 0, '2026-12-01 10:00:01'),
      ('groq', 'failed', 'chat', 'canceled', 5000, 0, '2026-12-01 10:00:02'),
      ('groq', 'ok', 'chat', 'success', 120, 30, '2026-12-01 10:00:03'),
      ('groq', 'ok', 'embedding', 'success', 900, 0, '2026-12-01 10:00:04'),
      ('groq', 'clamped', 'chat', 'success', -10, 25, '2026-12-01 10:00:05');
  `);
  legacyUp(db);
  return db;
}

describe('model monthly usage success-only migration (#651)', () => {
  it('rebuilds from successful chat requests only', () => {
    const db = makeDb();
    try {
      up(db);
      expect(db.prepare('SELECT platform, model_id, month, tokens FROM model_monthly_usage ORDER BY model_id').all()).toEqual([
        { platform: 'groq', model_id: 'clamped', month: '2026-12', tokens: 25 },
        { platform: 'groq', model_id: 'ok', month: '2026-12', tokens: 150 },
      ]);
    } finally {
      db.close();
    }
  });

  it('trigger ignores error/canceled/non-chat rows and clamps negative tokens', () => {
    const db = makeDb();
    try {
      up(db);
      db.exec(`
        INSERT INTO requests (platform, model_id, request_type, status, input_tokens, output_tokens, created_at) VALUES
          ('groq', 'ok', 'chat', 'error', 999, 999, '2026-12-02 10:00:00'),
          ('groq', 'ok', 'chat', 'canceled', 999, 999, '2026-12-02 10:00:00'),
          ('groq', 'ok', 'embedding', 'success', 999, 999, '2026-12-02 10:00:00'),
          ('groq', 'ok', 'chat', 'success', 7, 3, '2026-12-02 10:00:00'),
          ('groq', 'clamped', 'chat', 'success', -50, 10, '2026-12-02 10:00:00');
      `);
      expect(db.prepare("SELECT model_id, tokens FROM model_monthly_usage WHERE month = '2026-12' ORDER BY model_id").all()).toEqual([
        { model_id: 'clamped', tokens: 35 },
        { model_id: 'ok', tokens: 160 },
      ]);

      down(db);
      expect(db.prepare("SELECT model_id, tokens FROM model_monthly_usage WHERE month = '2026-12' ORDER BY tokens DESC, model_id").all())
        .toContainEqual({ model_id: 'failed', tokens: 15000 });
    } finally {
      db.close();
    }
  });
});
