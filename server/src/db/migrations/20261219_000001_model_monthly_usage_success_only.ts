import type { Db } from '../types.js';

/** Count monthly chat budget usage from successful requests only (#651). */
export function up(db: Db): void {
  db.exec(`
    DROP TRIGGER IF EXISTS requests_model_monthly_usage;
    -- Recompute only (platform, model_id, month) combos that still have
    -- request rows; combos whose raw rows were pruned keep their existing
    -- ledger totals even when other combos in the same month remain.
    DELETE FROM model_monthly_usage
     WHERE EXISTS (
       SELECT 1 FROM requests r
        WHERE r.platform = model_monthly_usage.platform
          AND r.model_id = model_monthly_usage.model_id
          AND strftime('%Y-%m', r.created_at) = model_monthly_usage.month
     );

    INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
    SELECT platform, model_id, strftime('%Y-%m', created_at),
           SUM(MAX(0, input_tokens) + MAX(0, output_tokens))
      FROM requests
     WHERE request_type = 'chat'
       AND status = 'success'
       AND strftime('%Y-%m', created_at) IS NOT NULL
     GROUP BY platform, model_id, strftime('%Y-%m', created_at)
    ON CONFLICT(platform, model_id, month) DO NOTHING;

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

export function down(db: Db): void {
  db.exec(`
    DROP TRIGGER IF EXISTS requests_model_monthly_usage;
    -- Mirror up(): only recompute combos that still have raw request rows,
    -- so rollback never discards ledger totals for pruned rows.
    DELETE FROM model_monthly_usage
     WHERE EXISTS (
       SELECT 1 FROM requests r
        WHERE r.platform = model_monthly_usage.platform
          AND r.model_id = model_monthly_usage.model_id
          AND strftime('%Y-%m', r.created_at) = model_monthly_usage.month
     );

    INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
    SELECT platform, model_id, strftime('%Y-%m', created_at),
           SUM(input_tokens + output_tokens)
      FROM requests
     WHERE request_type = 'chat'
       AND strftime('%Y-%m', created_at) IS NOT NULL
     GROUP BY platform, model_id, strftime('%Y-%m', created_at)
    ON CONFLICT(platform, model_id, month) DO NOTHING;

    CREATE TRIGGER IF NOT EXISTS requests_model_monthly_usage
    AFTER INSERT ON requests
    WHEN NEW.request_type = 'chat'
      AND strftime('%Y-%m', NEW.created_at) IS NOT NULL
    BEGIN
      INSERT INTO model_monthly_usage (platform, model_id, month, tokens)
      VALUES (NEW.platform, NEW.model_id, strftime('%Y-%m', NEW.created_at),
              NEW.input_tokens + NEW.output_tokens)
      ON CONFLICT(platform, model_id, month) DO UPDATE SET
        tokens = tokens + excluded.tokens;
    END;
  `);
}
