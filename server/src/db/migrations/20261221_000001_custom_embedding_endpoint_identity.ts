// Migration: endpoint identity for custom embedding models (#155)
// Created: 2026-12-21
//
// embedding_models was UNIQUE(platform, model_id), so two custom endpoints
// that both offer the same embedding model id (e.g. `bge-m3`) could not keep
// separate rows: registering the second endpoint re-bound the first row's
// key, dimensions, input_type and limits. This mirrors
// 20261028_000001_custom_media_endpoint_identity.ts: add `endpoint_scope`
// (the normalized base_url of the custom endpoint, '' for catalog platforms),
// widen uniqueness to (platform, model_id, endpoint_scope), and backfill
// existing custom rows from their bound key's base_url.

import type { Db } from '../types.js';

const columns = 'id, family, platform, model_id, display_name, dimensions, max_input_tokens, priority, enabled, quota_label, key_id, input_type, rpm_limit, rpd_limit, tpm_limit, tpd_limit, source';

function rebuild(db: Db, scoped: boolean): void {
  const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'embedding_models'").get() as { seq: number } | undefined;
  db.exec(`
    CREATE TABLE embedding_models_rebuilt (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      family TEXT NOT NULL,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      dimensions INTEGER NOT NULL,
      max_input_tokens INTEGER,
      priority INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      quota_label TEXT NOT NULL DEFAULT '',
      key_id INTEGER,
      input_type TEXT,
      rpm_limit INTEGER,
      rpd_limit INTEGER,
      tpm_limit INTEGER,
      tpd_limit INTEGER,
      source TEXT NOT NULL DEFAULT 'catalog'
      ${scoped ? ", endpoint_scope TEXT NOT NULL DEFAULT ''" : ''},
      UNIQUE(platform, model_id${scoped ? ', endpoint_scope' : ''})
    );
    INSERT INTO embedding_models_rebuilt (${columns}${scoped ? ', endpoint_scope' : ''})
      SELECT ${columns}${scoped ? ", CASE WHEN platform = 'custom' THEN COALESCE((SELECT RTRIM(TRIM(base_url), '/') FROM api_keys WHERE id = embedding_models.key_id AND platform = 'custom'), '') ELSE '' END" : ''}
      FROM embedding_models;
    DROP TABLE embedding_models;
    ALTER TABLE embedding_models_rebuilt RENAME TO embedding_models;
    CREATE INDEX idx_embedding_models_key_id ON embedding_models(key_id);
  `);
  if (seq) {
    const updated = db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'embedding_models' AND seq < ?").run(seq.seq, seq.seq);
    if (!updated.changes && !db.prepare("SELECT 1 FROM sqlite_sequence WHERE name = 'embedding_models'").get()) {
      db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('embedding_models', ?)").run(seq.seq);
    }
  }
}

export function up(db: Db): void {
  rebuild(db, true);
}

export function down(db: Db): void {
  const duplicate = db.prepare('SELECT 1 FROM embedding_models GROUP BY platform, model_id HAVING COUNT(*) > 1 LIMIT 1').get();
  if (duplicate) throw new Error('Cannot revert embedding endpoint identity while duplicate model IDs exist');
  rebuild(db, false);
}
