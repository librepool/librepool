// In-memory pacing state for the model-probe pass. Leaf module (no service
// imports) so key/model deletion paths can forget pacing entries without
// pulling in the probe pass and its provider/network dependencies (#118).

export const MAX_MODEL_PROBE_STATE_ENTRIES = 1000;
/** A candidate not visited for this long has been deleted/retired or has been
 *  skipped for so many passes that its old backoff tells us nothing. */
export const MODEL_PROBE_STATE_RETENTION_MS = 24 * 60 * 60 * 1000;

export interface CandidateProbeState {
  failures: number;
  nextProbeAtMs: number;
  updatedAt: number;
  platform: string;
  modelId: string;
  endpointScope: string;
  keyId: number;
}

export interface ProbeStateIdentity {
  platform: string;
  modelId: string;
  endpointScope: string;
  keyId: number;
}

const probeState = new Map<string, CandidateProbeState>();

function probeStateKey(candidate: ProbeStateIdentity): string {
  return `${candidate.platform}:${candidate.modelId}:${candidate.endpointScope}:${candidate.keyId}`;
}

export function getCandidateProbeState(candidate: ProbeStateIdentity): CandidateProbeState | undefined {
  return probeState.get(probeStateKey(candidate));
}

export function createCandidateProbeState(
  candidate: ProbeStateIdentity,
  nextProbeAtMs: number,
  now: number,
): CandidateProbeState {
  const key = probeStateKey(candidate);
  if (probeState.size >= MAX_MODEL_PROBE_STATE_ENTRIES) {
    const oldest = probeState.keys().next().value;
    if (oldest !== undefined) probeState.delete(oldest);
  }
  const state: CandidateProbeState = {
    failures: 0,
    nextProbeAtMs,
    updatedAt: now,
    platform: candidate.platform,
    modelId: candidate.modelId,
    endpointScope: candidate.endpointScope,
    keyId: candidate.keyId,
  };
  probeState.set(key, state);
  return state;
}

export function touchCandidateProbeState(state: CandidateProbeState, now: number): void {
  state.updatedAt = now;
}

export function deleteCandidateProbeState(candidate: ProbeStateIdentity): void {
  probeState.delete(probeStateKey(candidate));
}

/** Drop entries that have not been updated within the retention window. */
export function pruneExpiredModelProbeStates(now: number): number {
  const cutoff = now - MODEL_PROBE_STATE_RETENTION_MS;
  let removed = 0;
  for (const [key, state] of probeState) {
    if (state.updatedAt < cutoff) {
      probeState.delete(key);
      removed++;
    }
  }
  return removed;
}

/** Drop every pacing entry for a deleted key id. */
export function forgetModelProbeStateForKey(keyId: number): void {
  for (const [key, state] of probeState) {
    if (state.keyId === keyId) probeState.delete(key);
  }
}

/** Drop every pacing entry for a deleted/retired model row. */
export function forgetModelProbeStateForModel(platform: string, modelId: string, endpointScope: string): void {
  for (const [key, state] of probeState) {
    if (
      state.platform === platform
      && state.modelId === modelId
      && state.endpointScope === endpointScope
    ) {
      probeState.delete(key);
    }
  }
}

export function clearModelProbeState(): void {
  probeState.clear();
}

export function modelProbeStateSizeForTests(): number {
  return probeState.size;
}

export function hasModelProbeStateForTests(
  platform: string,
  modelId: string,
  endpointScope: string,
  keyId: number,
): boolean {
  return probeState.has(probeStateKey({ platform, modelId, endpointScope, keyId }));
}
