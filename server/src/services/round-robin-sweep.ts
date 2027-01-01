// #1235: the round-robin cursor maps live for the process lifetime and only
// lose entries when a model deletion path calls forgetRoundRobinState (#126)
// or when the 1000-entry cap evicts them. A model row deleted outside those
// paths (direct DB edits, an older binary that predates the cleanup) leaves
// a stale cursor behind. This sweep periodically drops cursors owned by ids
// that are missing or disabled in the models table, so the map is bounded by
// currently active model rows rather than by whatever stayed in memory.

import { getDb } from '../db/index.js';
import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import { pruneRoundRobinState } from './round-robin-state.js';

// Fifteen minutes: a stale cursor costs a map slot, not correctness, so the
// sweep only needs to keep the map close to the models table — the 1000-entry
// cap remains the hard bound in between.
export const ROUND_ROBIN_SWEEP_INTERVAL_MS = 15 * 60 * 1000;

/** Drop round-robin cursors whose owner model row no longer exists.
 *  Returns how many entries were dropped. */
export function runRoundRobinSweep(db: Db = getDb()): number {
  const rows = db.prepare('SELECT id FROM models WHERE enabled = 1').all() as Array<{ id: number }>;
  return pruneRoundRobinState(rows.map(r => r.id));
}

/** Register the sweep on the scheduler; returns the cancel handle. */
export function startRoundRobinSweep(scheduler: Scheduler, intervalMs = ROUND_ROBIN_SWEEP_INTERVAL_MS): () => void {
  return scheduler.every(intervalMs, () => {
    try {
      runRoundRobinSweep();
    } catch (err) {
      console.error(`[round-robin-sweep] scheduled sweep failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, { name: 'round-robin-sweep' });
}
