// Corroboration counters for upstream model retirement. Leaf module so model
// deletion paths can forget a model's observations without importing the
// retirement service (which imports model-state) (#118).

import { modelStatsKey } from '../lib/endpoint-scope.js';

/** How many DISTINCT requests must report a 'probable' signal before acting. */
export const RETIREMENT_CONFIRMATIONS_REQUIRED = 2;

/**
 * Corroboration has to be recent. Two "no longer available" 404s a week apart
 * are two outages; two within the hour are a retirement.
 */
export const RETIREMENT_OBSERVATION_WINDOW_MS = 60 * 60 * 1000;

export const MAX_MODEL_RETIREMENT_OBSERVATIONS = 1000;

export interface ModelRetirementObservation {
  count: number;
  firstSeenAt: number;
  // Identity of the request that last counted, so the same request failing over
  // across sibling keys cannot corroborate itself.
  lastRequest: unknown;
}

const observations = new Map<string, ModelRetirementObservation>();

export function retirementObservationKey(platform: string, modelId: string, endpointScope?: string): string {
  return modelStatsKey(platform, modelId, endpointScope);
}

export function getModelRetirementObservation(key: string): ModelRetirementObservation | undefined {
  return observations.get(key);
}

export function setModelRetirementObservation(
  key: string,
  observation: ModelRetirementObservation,
  now: number,
): void {
  pruneExpiredModelRetirementObservations(now);
  if (!observations.has(key) && observations.size >= MAX_MODEL_RETIREMENT_OBSERVATIONS) {
    const oldest = observations.keys().next().value;
    if (oldest !== undefined) observations.delete(oldest);
  }
  observations.set(key, observation);
}

export function deleteModelRetirementObservation(key: string): void {
  observations.delete(key);
}

/** Drop observations whose corroboration window has already elapsed. */
export function pruneExpiredModelRetirementObservations(now: number): number {
  const cutoff = now - RETIREMENT_OBSERVATION_WINDOW_MS;
  let removed = 0;
  for (const [key, observation] of observations) {
    if (observation.firstSeenAt < cutoff) {
      observations.delete(key);
      removed++;
    }
  }
  return removed;
}

/** Drop the observation for a deleted/retired model. */
export function forgetModelRetirementObservations(
  platform: string,
  modelId: string,
  endpointScope?: string,
): void {
  deleteModelRetirementObservation(retirementObservationKey(platform, modelId, endpointScope));
}

export function clearModelRetirementObservations(): void {
  observations.clear();
}

export function modelRetirementObservationCountForTests(): number {
  return observations.size;
}

export function hasModelRetirementObservationForTests(
  platform: string,
  modelId: string,
  endpointScope?: string,
): boolean {
  return observations.has(retirementObservationKey(platform, modelId, endpointScope));
}
