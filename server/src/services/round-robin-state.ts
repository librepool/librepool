// Round-robin routing cursors, keyed per model/endpoint (modelStatsKey).
// Kept in a leaf module so model deletion paths can forget a cursor without
// importing the router (which itself imports model-state and catalog code).
//
// The owner maps remember which model row created a stats key, so deletion
// paths can forget by the models.id they already hold (#126).

export const MAX_ROUND_ROBIN_ENTRIES = 1000;

const roundRobinIndex = new Map<string, number>();
const roundRobinKeyOwner = new Map<string, number>();
const roundRobinModelKey = new Map<number, string>();

function dropRoundRobinKey(statsKey: string): void {
  roundRobinIndex.delete(statsKey);
  const ownerId = roundRobinKeyOwner.get(statsKey);
  roundRobinKeyOwner.delete(statsKey);
  if (ownerId !== undefined && roundRobinModelKey.get(ownerId) === statsKey) {
    roundRobinModelKey.delete(ownerId);
  }
}

export function getRoundRobinCursor(statsKey: string): number {
  return roundRobinIndex.get(statsKey) ?? 0;
}

export function setRoundRobinCursor(modelDbId: number, statsKey: string, idx: number): void {
  const previousKey = roundRobinModelKey.get(modelDbId);
  if (previousKey !== undefined && previousKey !== statsKey) dropRoundRobinKey(previousKey);
  const previousOwner = roundRobinKeyOwner.get(statsKey);
  if (previousOwner !== undefined && previousOwner !== modelDbId) {
    roundRobinModelKey.delete(previousOwner);
  }
  if (!roundRobinIndex.has(statsKey) && roundRobinIndex.size >= MAX_ROUND_ROBIN_ENTRIES) {
    const oldestKey = roundRobinIndex.keys().next().value;
    if (oldestKey !== undefined) dropRoundRobinKey(oldestKey);
  }
  roundRobinIndex.set(statsKey, idx);
  roundRobinKeyOwner.set(statsKey, modelDbId);
  roundRobinModelKey.set(modelDbId, statsKey);
}

/** Drop routing cursors for deleted/retired model rows (#126). With no ids,
 *  clears the whole map (used by tests). */
export function forgetRoundRobinState(modelDbIds?: readonly number[]): void {
  if (modelDbIds === undefined) {
    roundRobinIndex.clear();
    roundRobinKeyOwner.clear();
    roundRobinModelKey.clear();
    return;
  }
  for (const id of modelDbIds) {
    const key = roundRobinModelKey.get(id);
    if (key !== undefined) dropRoundRobinKey(key);
  }
}

/** #1235: drop cursors whose owner model row was deleted or disabled outside
 *  the cleanup paths that call `forgetRoundRobinState`, e.g. direct DB edits.
 *  `existingModelIds` lists the ids that are still active; everything else is
 *  stale. Returns how many entries were dropped. */
export function pruneRoundRobinState(existingModelIds: Iterable<number>): number {
  const existing = new Set(existingModelIds);
  let dropped = 0;
  for (const [ownerId, key] of roundRobinModelKey) {
    if (!existing.has(ownerId)) {
      dropRoundRobinKey(key);
      dropped++;
    }
  }
  return dropped;
}

/** Test seam for the round-robin cursor map (#126). */
export function roundRobinStateSizeForTests(): number {
  return roundRobinIndex.size;
}

/** Test seam for one model's round-robin cursor presence (#126). */
export function hasRoundRobinStateForTests(modelDbId: number): boolean {
  const key = roundRobinModelKey.get(modelDbId);
  return key !== undefined && roundRobinIndex.has(key);
}
