import type { Db } from '../types.js';

// Migration: scope model monthly usage by concrete model row (#228)
// Created: 2026-12-20
//
// DOWN: reversible (collapses endpoint scopes back into platform/model/month)
//
// `model_monthly_usage` was keyed by (platform, model_id, month). Custom
// endpoints may serve the same model id, so two endpoints' usage collapsed
// into one row and `GET /api/fallback/token-usage` showed each model the
// combined total. This rebuilds the ledger keyed by `model_db_id` (the concrete
// `models.id`) while keeping legacy 4-column INSERTs working through a
// DEFAULT 0 column and resolving model rows in the request trigger when a
// legacy request row leaves `model_db_id` NULL.

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some(c => c.name === column);
}

function hasTable(db: Db, table: string): boolean {
  const row = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
  return Boolean(row);
}

function modelDbIdExpression(
  source: string,
  hasModelDbId: boolean,
  hasKeyId: boolean,
  hasApiKeys: boolean,
  modelTable: string,
  idColumn = 'id',
): string {
  const direct = hasModelDbId ? `${source}.model_db_id` : 'NULL';
  const customLookup = hasKeyId && hasApiKeys
    ? `(SELECT m.${idColumn}
          FROM ${modelTable} m
          JOIN api_keys k ON k.id = ${source}.key_id AND k.platform = 'custom'
         WHERE m.platform = 'custom'
           AND m.model_id = ${source}.model_id
           AND m.endpoint_scope = rtrim(trim(k.base_url), '/')
         LIMIT 1)`
    : 'NULL';
  const catalogLookup = `(SELECT m.${idColumn}
          FROM ${modelTable} m
         WHERE m.platform = ${source}.platform
           AND m.model_id = ${source}.model_id
         LIMIT 1)`;
  return `COALESCE(${direct}, CASE WHEN ${source}.platform = 'custom' THEN ${customLookup} ELSE ${catalogLookup} END, 0)`;
}

export function up(db: Db): void {
  const hasRequestModelDbId = hasColumn(db, 'requests', 'model_db_id');
  const hasRequestKeyId = hasColumn(db, 'requests', 'key_id');
  const hasApiKeys = hasTable(db, 'api_keys');
  const hasModels = hasTable(db, 'models');
  if (!hasModels) return;

  const triggerModelId = modelDbIdExpression(
    'NEW', hasRequestModelDbId, hasRequestKeyId, hasApiKeys, 'model_monthly_usage_model_lookup', 'model_db_id',
  );
  const requestModelId = modelDbIdExpression('r', hasRequestModelDbId, hasRequestKeyId, hasApiKeys, 'models');

  db.exec('DROP TRIGGER IF EXISTS requests_model_monthly_usage;');
  db.exec('DROP TRIGGER IF EXISTS models_monthly_usage_lookup_insert;');
  db.exec('DROP TRIGGER IF EXISTS models_monthly_usage_lookup_update;');
  db.exec('DROP TRIGGER IF EXISTS models_monthly_usage_lookup_delete;');
  db.exec('DROP TABLE IF EXISTS model_monthly_usage_model_lookup;');
  db.exec('DROP TABLE IF EXISTS model_monthly_usage_scoped;');
  db.exec('ALTER TABLE model_monthly_usage RENAME TO model_monthly_usage_old;');

  db.exec(`
    CREATE TABLE model_monthly_usage (
      model_db_id INTEGER NOT NULL DEFAULT 0,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      month TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (model_db_id, platform, model_id, month)
    );
  `);

  // The request trigger must not reference `models` directly: older migration
  // tests rebuild `models` while newer triggers exist, which SQLite rejects if
  // a trigger points at the dropped table. Keep a small lookup table in sync
  // instead (triggers on `models` are dropped with it and restored on rebuild).
  db.exec(`
    CREATE TABLE model_monthly_usage_model_lookup (
      model_db_id INTEGER PRIMARY KEY,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      endpoint_scope TEXT NOT NULL DEFAULT ''
    );
    INSERT INTO model_monthly_usage_model_lookup (model_db_id, platform, model_id, endpoint_scope)
      SELECT id, platform, model_id, endpoint_scope FROM models;
    CREATE INDEX idx_model_monthly_usage_lookup_scope
      ON model_monthly_usage_model_lookup(platform, model_id, endpoint_scope);
    CREATE TRIGGER IF NOT EXISTS models_monthly_usage_lookup_insert
    AFTER INSERT ON models
    BEGIN
      INSERT OR REPLACE INTO model_monthly_usage_model_lookup (model_db_id, platform, model_id, endpoint_scope)
      VALUES (NEW.id, NEW.platform, NEW.model_id, NEW.endpoint_scope);
    END;
    CREATE TRIGGER IF NOT EXISTS models_monthly_usage_lookup_update
    AFTER UPDATE OF id, platform, model_id, endpoint_scope ON models
    BEGIN
      DELETE FROM model_monthly_usage_model_lookup WHERE model_db_id = OLD.id;
      INSERT OR REPLACE INTO model_monthly_usage_model_lookup (model_db_id, platform, model_id, endpoint_scope)
      VALUES (NEW.id, NEW.platform, NEW.model_id, NEW.endpoint_scope);
    END;
    CREATE TRIGGER IF NOT EXISTS models_monthly_usage_lookup_delete
    AFTER DELETE ON models
    BEGIN
      DELETE FROM model_monthly_usage_model_lookup WHERE model_db_id = OLD.id;
    END;
  `);

  db.exec(`
    INSERT INTO model_monthly_usage (model_db_id, platform, model_id, month, tokens)
    SELECT ${requestModelId}, r.platform, r.model_id, strftime('%Y-%m', r.created_at),
           SUM(MAX(0, r.input_tokens) + MAX(0, r.output_tokens))
      FROM requests r
     WHERE r.request_type = 'chat'
       AND r.status = 'success'
       AND strftime('%Y-%m', r.created_at) IS NOT NULL
     GROUP BY 1, 2, 3, 4;
  `);

  // Preserve ledger rows for combos whose raw requests were already pruned.
  // Resolve an unambiguous single model row; ambiguous custom siblings stay 0.
  db.exec(`
    INSERT INTO model_monthly_usage (model_db_id, platform, model_id, month, tokens)
    SELECT COALESCE((
             SELECT CASE WHEN COUNT(*) = 1 THEN MIN(m.id) ELSE 0 END
               FROM models m
              WHERE m.platform = old.platform AND m.model_id = old.model_id
           ), 0),
           old.platform, old.model_id, old.month, old.tokens
      FROM model_monthly_usage_old old
     WHERE NOT EXISTS (
             SELECT 1 FROM requests r
              WHERE r.platform = old.platform
                AND r.model_id = old.model_id
                AND strftime('%Y-%m', r.created_at) = old.month
           )
    ON CONFLICT(model_db_id, platform, model_id, month) DO NOTHING;
  `);
  db.exec('DROP TABLE model_monthly_usage_old;');

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS requests_model_monthly_usage
    AFTER INSERT ON requests
    WHEN NEW.request_type = 'chat'
      AND NEW.status = 'success'
      AND strftime('%Y-%m', NEW.created_at) IS NOT NULL
    BEGIN
      INSERT INTO model_monthly_usage (model_db_id, platform, model_id, month, tokens)
      VALUES (${triggerModelId}, NEW.platform, NEW.model_id, strftime('%Y-%m', NEW.created_at),
              MAX(0, NEW.input_tokens) + MAX(0, NEW.output_tokens))
      ON CONFLICT(model_db_id, platform, model_id, month) DO UPDATE SET
        tokens = tokens + excluded.tokens;
    END;
  `);
}

export function down(db: Db): void {
  const hasModels = hasTable(db, 'models');
  if (!hasModels) return;

  db.exec('DROP TRIGGER IF EXISTS requests_model_monthly_usage;');
  db.exec('DROP TRIGGER IF EXISTS models_monthly_usage_lookup_insert;');
  db.exec('DROP TRIGGER IF EXISTS models_monthly_usage_lookup_update;');
  db.exec('DROP TRIGGER IF EXISTS models_monthly_usage_lookup_delete;');
  db.exec('DROP TABLE IF EXISTS model_monthly_usage_model_lookup;');
  db.exec('DROP TABLE IF EXISTS model_monthly_usage_scoped;');
  db.exec('DROP TABLE IF EXISTS model_monthly_usage_legacy;');
  db.exec('ALTER TABLE model_monthly_usage RENAME TO model_monthly_usage_scoped;');

  db.exec(`
    CREATE TABLE model_monthly_usage (
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      month TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (platform, model_id, month)
    );
  `);

  db.exec(`
    INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
    SELECT platform, model_id, month, SUM(tokens)
      FROM model_monthly_usage_scoped
     GROUP BY platform, model_id, month;
  `);
  db.exec('DROP TABLE model_monthly_usage_scoped;');

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS requests_model_monthly_usage
    AFTER INSERT ON requests
    WHEN NEW.request_type = 'chat'
      AND NEW.status = 'success'
      AND strftime('%Y-%m', NEW.created_at) IS NOT NULL
    BEGIN
      INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
      VALUES (NEW.platform, NEW.model_id, strftime('%Y-%m', NEW.created_at),
              MAX(0, NEW.input_tokens) + MAX(0, NEW.output_tokens))
      ON CONFLICT(platform, model_id, month) DO UPDATE SET
        tokens = tokens + excluded.tokens;
    END;
  `);
}
