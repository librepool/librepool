import { getDb } from '../db/index.js';
import {
  isAccountSuspendedError,
  isClientAbortError,
  isKeyAuthError,
  isModelNotFoundError,
} from '../lib/error-classify.js';
import { logger } from '../lib/logger.js';

// ── Auto-disable discovered models that keep answering 404 (#52) ────────────
//
// Upstream benches a failing model for 10 minutes and a catalog model is
// retired only on a clear end-of-life answer. A discovered model that is stale
// in the provider's /models list answers a plain 404 on every request, so it
// comes back after each bench. This turns such a model off after three
// separate requests get a model-not-found error within 24 hours. The hooks sit
// in lib/fallback-loop.ts next to the retirement signal and the success
// accounting.
//
// Like model-retirement's corroboration counters these are process-local and
// deliberately not persisted: after a restart the next three requests re-learn
// the verdict cheaply.

export const DISCOVERED_MODEL_FAILURE_LIMIT = 3;
export const DISCOVERED_MODEL_FAILURE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface DiscoveredModelFailureRoute {
  modelDbId: number;
}

const failureTimes = new Map<number, number[]>();
// Model id → the request traces that already counted a failure within the
// window, so one request failing over across sibling keys counts once even
// when other requests interleave with it (#1097). A single "last trace" slot
// lost the request whose trace was overwritten by a concurrent one, which
// double-counted that request at its next hop.
const failureTraces = new Map<number, Map<unknown, number>>();

function isPermanentModelError(err: unknown): boolean {
  if (isClientAbortError(err) || isAccountSuspendedError(err) || isKeyAuthError(err)) return false;
  return isModelNotFoundError(err);
}

function pruneExpired(now: number): void {
  const cutoff = now - DISCOVERED_MODEL_FAILURE_WINDOW_MS;
  for (const [modelDbId, times] of failureTimes) {
    const live = times.filter(t => t >= cutoff && t <= now);
    if (live.length === 0) {
      failureTimes.delete(modelDbId);
      // The trace markers only exist to dedupe failures, so they expire too.
      failureTraces.delete(modelDbId);
    } else failureTimes.set(modelDbId, live);
  }
  // Traces are pruned by their own timestamp so a trace outlives no longer
  // than the failure it deduped.
  for (const [modelDbId, traces] of failureTraces) {
    for (const [trace, at] of traces) {
      if (at < cutoff || at > now) traces.delete(trace);
    }
    if (traces.size === 0) failureTraces.delete(modelDbId);
  }
}

/** Bound the per-model trace set so concurrent traffic cannot grow it forever. */
function rememberTrace(modelDbId: number, trace: unknown, now: number): void {
  let traces = failureTraces.get(modelDbId);
  if (!traces) {
    traces = new Map();
    failureTraces.set(modelDbId, traces);
  }
  traces.set(trace, now);
  while (traces.size > DISCOVERED_MODEL_FAILURE_LIMIT) {
    // Map iteration is insertion order: drop the oldest marker.
    const oldest = traces.keys().next();
    if (oldest.done) break;
    traces.delete(oldest.value);
  }
}

/**
 * Count one failed attempt against a discovered model. One request that fails
 * over across keys counts once, because the request trace identifies it.
 * Turns the model off at the limit (models.enabled = 0, the routing switch).
 * Returns true iff this call disabled the model. Never throws: it runs on the
 * proxy's failure path.
 */
export function noteDiscoveredModelFailure(
  route: DiscoveredModelFailureRoute,
  err: unknown,
  requestTrace?: unknown,
  now = Date.now(),
): boolean {
  if (!isPermanentModelError(err)) return false;
  try {
    const db = getDb();
    const row = db
      .prepare('SELECT id, platform, model_id, source, enabled FROM models WHERE id = ?')
      .get(route.modelDbId) as
      | { id: number; platform: string; model_id: string; source: string; enabled: number }
      | undefined;
    if (!row || row.source !== 'discovered' || row.enabled !== 1) return false;
    pruneExpired(now);
    if (requestTrace !== undefined) {
      if (failureTraces.get(row.id)?.has(requestTrace)) return false;
      rememberTrace(row.id, requestTrace, now);
    }
    const cutoff = now - DISCOVERED_MODEL_FAILURE_WINDOW_MS;
    const times = (failureTimes.get(row.id) ?? []).filter(t => t >= cutoff && t <= now);
    times.push(now);
    if (times.length < DISCOVERED_MODEL_FAILURE_LIMIT) {
      failureTimes.set(row.id, times);
      return false;
    }
    db.prepare("UPDATE models SET enabled = 0 WHERE id = ? AND source = 'discovered'").run(row.id);
    failureTimes.delete(row.id);
    failureTraces.delete(row.id);
    logger.warn(
      `[discovered-model-failures] ${row.platform}/${row.model_id} disabled after ${DISCOVERED_MODEL_FAILURE_LIMIT} model-not-found failures`,
      { provider: row.platform, model: row.model_id, event: 'discovered_model_disabled' },
    );
    return true;
  } catch {
    return false;
  }
}

/** A served request clears the count. One map lookup unless the model has failures. */
export function noteDiscoveredModelSuccess(route: DiscoveredModelFailureRoute): void {
  if (!failureTimes.has(route.modelDbId)) return;
  failureTimes.delete(route.modelDbId);
  failureTraces.delete(route.modelDbId);
}

/** Drop the counters for a deleted model. */
export function forgetDiscoveredModelFailures(modelDbId: number): void {
  failureTimes.delete(modelDbId);
  failureTraces.delete(modelDbId);
}

/** Test hook: forget every counter between cases. */
export function resetDiscoveredModelFailures(): void {
  failureTimes.clear();
  failureTraces.clear();
}
