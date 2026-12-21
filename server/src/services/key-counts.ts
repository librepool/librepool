import type { Db } from '../db/index.js';
import { endpointScopeForBaseUrl } from '../lib/endpoint-scope.js';

// The single definition of a "usable" provider key: enabled AND healthy/unknown.
// Routing scoring and every dashboard count must agree on this filter so pooled
// budgets never drift between surfaces (#456, #88).
export interface UsableKeyRow {
  id: number;
  platform: string;
  base_url: string | null;
  model_scope_json: string | null;
  monthly_token_cap: number;
}

const KEY_COUNTS_TTL_MS = 5_000;

let keyCountsCache: {
  db: Db;
  at: number;
  map: Map<string, number>;
  endpointMap: Map<string, number>;
  rows: UsableKeyRow[];
} | null = null;

function cachesEnabled(): boolean {
  return process.env.NODE_ENV !== 'test';
}

function loadUsableKeys(db: Db): { map: Map<string, number>; endpointMap: Map<string, number>; rows: UsableKeyRow[] } {
  if (
    cachesEnabled() && keyCountsCache && keyCountsCache.db === db
    && Date.now() - keyCountsCache.at < KEY_COUNTS_TTL_MS
  ) {
    return { map: keyCountsCache.map, endpointMap: keyCountsCache.endpointMap, rows: keyCountsCache.rows };
  }
  const rows = db.prepare(
    "SELECT id, platform, base_url, model_scope_json, COALESCE(monthly_token_cap, 0) AS monthly_token_cap FROM api_keys WHERE enabled = 1 AND status IN ('healthy', 'unknown')",
  ).all() as UsableKeyRow[];
  const map = new Map<string, number>();
  const endpointMap = new Map<string, number>();
  for (const row of rows) {
    map.set(row.platform, (map.get(row.platform) ?? 0) + 1);
    if (row.platform === 'custom' && row.base_url) {
      const scope = endpointScopeForBaseUrl(row.base_url);
      if (scope) endpointMap.set(scope, (endpointMap.get(scope) ?? 0) + 1);
    }
  }
  keyCountsCache = { db, at: Date.now(), map, endpointMap, rows };
  return { map, endpointMap, rows };
}

export function listUsableKeys(db: Db): UsableKeyRow[] {
  // Defensive copies: callers must never be able to mutate cached state that is
  // shared by routing and every dashboard surface.
  return loadUsableKeys(db).rows.map(row => ({ ...row }));
}

export function usableKeyCountsByPlatform(db: Db): Map<string, number> {
  return new Map(loadUsableKeys(db).map);
}

/** Usable custom keys per normalized endpoint scope (base_url), for per-endpoint
 *  budget scaling (#197). Empty for catalog platforms. */
export function usableKeyCountsByEndpointScope(db: Db): Map<string, number> {
  return new Map(loadUsableKeys(db).endpointMap);
}
