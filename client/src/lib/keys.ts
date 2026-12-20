import type { QueryClient } from '@tanstack/react-query'
import { invalidateSearchQueries } from './search'

// Every query that describes THIS install's set of keys. A mutation that adds,
// deletes or toggles a key must invalidate all of them at once: the no-key
// notice (#385) stayed stale because each call site re-listed a subset by hand
// and none of them included ['keyless-available'].
const KEY_SET_QUERIES = [
  'keys', 'health', 'fallback', 'keys-providers', 'keyless-available',
  'models', 'embeddings', 'media', 'decision-models',
] as const

export function invalidateKeyQueries(client: QueryClient): void {
  for (const queryKey of KEY_SET_QUERIES) void client.invalidateQueries({ queryKey: [queryKey] })
  invalidateSearchQueries(client)
}
// Every query a custom-model add/delete can change. Kept together so the
// Decision page's model list (#468) cannot be forgotten by one mutation.
const CUSTOM_MODEL_QUERIES = ['keys', 'health', 'fallback', 'models', 'embeddings', 'media', 'decision-models'] as const

export function invalidateCustomModelQueries(client: QueryClient): void {
  for (const queryKey of CUSTOM_MODEL_QUERIES) void client.invalidateQueries({ queryKey: [queryKey] })
}
/** After deleting a custom model: deleting an endpoint's LAST model makes
 *  the server delete its api_keys row too (#610), so the key-set queries are
 *  stale as well as the custom-model ones. invalidateKeyQueries is a
 *  superset of CUSTOM_MODEL_QUERIES (plus keyless-available and search). */
export function invalidateCustomModelDeletedQueries(client: QueryClient): void {
  invalidateKeyQueries(client)
}
