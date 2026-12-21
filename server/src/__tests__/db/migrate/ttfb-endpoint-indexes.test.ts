import { describe, expect, it } from 'vitest';
import { getDb, initDb } from '../../../db/index.js';
import { down, up } from '../../../db/migrations/20261221_000003_ttfb_endpoint_indexes.js';

describe('TTFB endpoint indexes migration (#133)', () => {
  it('adds covering indexes for capped platform and custom-key scans and drops them on down', () => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();

    down(db);
    expect(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name IN ('idx_requests_ttfb_platform', 'idx_requests_ttfb_custom_key')").all())
      .toHaveLength(0);

    up(db);
    const platformPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT ttfb_ms, created_at FROM requests
      WHERE platform = ? AND status = 'success' AND ttfb_ms IS NOT NULL AND created_at >= ?
      ORDER BY created_at DESC LIMIT ?
    `).all('google', '2026-01-01', 5000) as { detail: string }[];
    expect(platformPlan.map(row => row.detail).join('\n')).toContain('COVERING INDEX idx_requests_ttfb_platform');

    const customPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT ttfb_ms, created_at FROM requests
      WHERE platform = 'custom' AND key_id = ? AND status = 'success' AND ttfb_ms IS NOT NULL AND created_at >= ?
      ORDER BY created_at DESC LIMIT ?
    `).all(1, '2026-01-01', 5000) as { detail: string }[];
    expect(customPlan.map(row => row.detail).join('\n')).toContain('COVERING INDEX idx_requests_ttfb_custom_key');
  });
});
