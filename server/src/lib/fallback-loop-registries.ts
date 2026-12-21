// Process-local fallback-loop bookkeeping: model failure windows and the
// truncation / empty-completion route streaks. Leaf module (no service
// imports) so key/model deletion paths can forget their entries without
// pulling in the fallback loop and the router (#105).

export const MODEL_FAILURE_WINDOW_MS = 15 * 60 * 1000; // sliding window: 15 min

export const MAX_MODEL_FAILURE_WINDOWS = 1000;
export const MAX_FALLBACK_STREAK_ENTRIES = 1000;

const modelFailureTimestamps = new Map<number, number[]>(); // model_db_id → times
const truncationStreaks = new Map<string, number>(); // "platform:modelId:keyId"
const emptyCompletionStreaks = new Map<string, number>(); // "platform:modelId:keyId"

function boundedSet<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= MAX_FALLBACK_STREAK_ENTRIES) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

function streakKey(platform: string, modelId: string, keyId: number): string {
  return `${platform}:${modelId}:${keyId}`;
}

/** Drop model failure windows whose newest timestamp is outside the window. */
export function pruneStaleModelFailureWindows(now: number): number {
  let removed = 0;
  for (const [modelDbId, times] of modelFailureTimestamps) {
    const newest = times.length > 0 ? times[times.length - 1] : 0;
    if (now - newest >= MODEL_FAILURE_WINDOW_MS) {
      modelFailureTimestamps.delete(modelDbId);
      removed++;
    }
  }
  return removed;
}

/** Append one failure for a model, sweeping stale windows first and capping
 *  the map with oldest-insertion eviction. Returns the live window for the
 *  model so the caller can apply the bench threshold. */
export function recordModelFailureTimestamp(modelDbId: number, now: number): number[] {
  pruneStaleModelFailureWindows(now);
  const window = (modelFailureTimestamps.get(modelDbId) ?? [])
    .filter(t => now - t < MODEL_FAILURE_WINDOW_MS);
  window.push(now);
  if (!modelFailureTimestamps.has(modelDbId) && modelFailureTimestamps.size >= MAX_MODEL_FAILURE_WINDOWS) {
    const oldest = modelFailureTimestamps.keys().next().value;
    if (oldest !== undefined) modelFailureTimestamps.delete(oldest);
  }
  modelFailureTimestamps.set(modelDbId, window);
  return window;
}

export function deleteModelFailureWindow(modelDbId: number): void {
  modelFailureTimestamps.delete(modelDbId);
}

export function resetModelFailureWindows(): void {
  modelFailureTimestamps.clear();
}

export function clearModelFailureWindows(): number {
  const count = modelFailureTimestamps.size;
  modelFailureTimestamps.clear();
  return count;
}

export function getTruncationStreak(platform: string, modelId: string, keyId: number): number {
  return truncationStreaks.get(streakKey(platform, modelId, keyId)) ?? 0;
}

export function setTruncationStreak(platform: string, modelId: string, keyId: number, value: number): void {
  boundedSet(truncationStreaks, streakKey(platform, modelId, keyId), value);
}

export function deleteTruncationStreak(platform: string, modelId: string, keyId: number): void {
  truncationStreaks.delete(streakKey(platform, modelId, keyId));
}

export function resetTruncationStreaks(): void {
  truncationStreaks.clear();
}

export function getEmptyCompletionStreak(platform: string, modelId: string, keyId: number): number {
  return emptyCompletionStreaks.get(streakKey(platform, modelId, keyId)) ?? 0;
}

export function setEmptyCompletionStreak(platform: string, modelId: string, keyId: number, value: number): void {
  boundedSet(emptyCompletionStreaks, streakKey(platform, modelId, keyId), value);
}

export function deleteEmptyCompletionStreak(platform: string, modelId: string, keyId: number): void {
  emptyCompletionStreaks.delete(streakKey(platform, modelId, keyId));
}

export function resetEmptyCompletionStreaks(): void {
  emptyCompletionStreaks.clear();
}

/** Forget both route streaks for a deleted key id. */
export function forgetFallbackLoopStateForKey(keyId: number): void {
  const suffix = `:${keyId}`;
  for (const key of truncationStreaks.keys()) {
    if (key.endsWith(suffix)) truncationStreaks.delete(key);
  }
  for (const key of emptyCompletionStreaks.keys()) {
    if (key.endsWith(suffix)) emptyCompletionStreaks.delete(key);
  }
}

/** Forget failure-window and streak entries for a deleted/retired model. */
export function forgetFallbackLoopStateForModel(modelDbId: number, platform: string, modelId: string): void {
  modelFailureTimestamps.delete(modelDbId);
  const prefix = `${platform}:${modelId}:`;
  for (const key of truncationStreaks.keys()) {
    if (key.startsWith(prefix)) truncationStreaks.delete(key);
  }
  for (const key of emptyCompletionStreaks.keys()) {
    if (key.startsWith(prefix)) emptyCompletionStreaks.delete(key);
  }
}

export function modelFailureWindowCountForTests(): number {
  return modelFailureTimestamps.size;
}

export function hasModelFailureWindowForTests(modelDbId: number): boolean {
  return modelFailureTimestamps.has(modelDbId);
}

export function truncationStreakCountForTests(): number {
  return truncationStreaks.size;
}

export function hasTruncationStreakForTests(platform: string, modelId: string, keyId: number): boolean {
  return truncationStreaks.has(streakKey(platform, modelId, keyId));
}

export function emptyCompletionStreakCountForTests(): number {
  return emptyCompletionStreaks.size;
}

export function hasEmptyCompletionStreakForTests(platform: string, modelId: string, keyId: number): boolean {
  return emptyCompletionStreaks.has(streakKey(platform, modelId, keyId));
}
