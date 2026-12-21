import { describe, expect, it } from 'vitest'
import { isChunkLoadError, loadLazy } from './lazy-import'

describe('loadLazy', () => {
  it('passes a resolved module through unchanged', async () => {
    const mod = { default: 'ok' }
    await expect(loadLazy(async () => mod)).resolves.toBe(mod)
  })

  it('tags a rejected import so the boundary can recognise it', async () => {
    const cause = new TypeError('Failed to fetch dynamically imported module: /assets/AnalyticsPage-abc.js')
    let caught: unknown
    try {
      await loadLazy(async () => { throw cause })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toBe(cause.message)
    expect((caught as Error).cause).toBe(cause)
    expect(isChunkLoadError(caught)).toBe(true)
  })

  it('does not treat an ordinary render error as a chunk load error', () => {
    expect(isChunkLoadError(new Error('boom'))).toBe(false)
    expect(isChunkLoadError(null)).toBe(false)
  })
})
