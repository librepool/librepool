import { describe, expect, it,
  vi } from 'vitest'
import { QueryClient } from '@tanstack/react-query'
import { invalidateCustomModelQueries } from './keys'

describe('invalidateCustomModelQueries', () => {
  it('invalidates decision-models alongside the other custom-model queries (#468)', () => {
    const client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    invalidateCustomModelQueries(client)
    const keys = spy.mock.calls.map(c => c[0]?.queryKey?.[0])
    expect(keys).toContain('decision-models')
    expect(keys).toEqual(expect.arrayContaining(['keys', 'health', 'fallback', 'models', 'embeddings', 'media']))
  })
})
