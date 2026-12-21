// Migration: indexes for bounded endpoint TTFB budget history (#133)
// Created: 2026-12-21
//
// DOWN: reversible (DROP INDEX).
//
// statsFor() reads the most recent successful TTFB observations per endpoint.
// Catalog platforms are one endpoint per platform, while custom relays pool
// keys by base_url and first fetch each key's recent rows. These two covering
// indexes satisfy the ORDER BY created_at DESC LIMIT queries without visiting
// the requests table.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_requests_ttfb_platform
      ON requests(platform, status, created_at, ttfb_ms, key_id);

    CREATE INDEX IF NOT EXISTS idx_requests_ttfb_custom_key
      ON requests(key_id, status, created_at, ttfb_ms)
      WHERE platform = 'custom';
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP INDEX IF EXISTS idx_requests_ttfb_custom_key;
    DROP INDEX IF EXISTS idx_requests_ttfb_platform;
  `);
}
