import type { QueryClient } from '@tanstack/react-query'

// Every query that describes THIS install's set of keys. A mutation that adds,
// deletes or toggles a key must invalidate all of them at once: the no-key
// notice (#385) stayed stale because each call site re-listed a subset by hand
// and none of them included ['keyless-available'].
const KEY_SET_QUERIES = ['keys', 'health', 'fallback', 'keys-providers', 'keyless-available'] as const

export function invalidateKeyQueries(client: QueryClient): void {
  for (const queryKey of KEY_SET_QUERIES) void client.invalidateQueries({ queryKey: [queryKey] })
}