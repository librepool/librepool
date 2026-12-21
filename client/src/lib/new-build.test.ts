import { describe, expect, it, vi } from 'vitest'
import { entryScriptSrc, fetchLatestIndex, isNewBuild } from './new-build'

const page = (src: string) => `<!doctype html><html><head><script>/* theme bootstrap */</script>
<script type="module" crossorigin src="${src}"></script><link rel="stylesheet" href="/assets/index-a.css"></head></html>`

describe('new build detection', () => {
  it('reads the module entry script, whatever the attribute order', () => {
    expect(entryScriptSrc(page('/assets/index-Ab12.js'))).toBe('/assets/index-Ab12.js')
    expect(entryScriptSrc('<script src="/assets/index-Cd34.js" type="module"></script>')).toBe('/assets/index-Cd34.js')
    expect(entryScriptSrc('<script>inline()</script>')).toBeNull()
  })

  it('reports a new build only when the fingerprinted entry changed', () => {
    expect(isNewBuild('/assets/index-Ab12.js', page('/assets/index-Ab12.js'))).toBe(false)
    expect(isNewBuild('http://127.0.0.1:3001/assets/index-Ab12.js', page('/assets/index-Ef56.js'))).toBe(true)
  })

  it('never fires on a dev server or an unreadable page', () => {
    expect(isNewBuild('/src/main.tsx', page('/src/main.tsx?t=2'))).toBe(false)
    expect(isNewBuild(null, page('/assets/index-Ef56.js'))).toBe(false)
    expect(isNewBuild('/assets/index-Ab12.js', '<html>502 Bad Gateway</html>')).toBe(false)
  })
})

describe('fetchLatestIndex (#169)', () => {
  it('rejects a wedged index fetch within the 10s bound', async () => {
    vi.useFakeTimers()
    let state: 'pending' | 'resolved' | 'rejected' = 'pending'
    let rejection: unknown
    try {
      vi.spyOn(globalThis, 'fetch').mockImplementation((_url, init) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason ?? new Error('aborted')), { once: true })
      }))
      void fetchLatestIndex().then(
        () => { state = 'resolved' },
        error => { state = 'rejected'; rejection = error },
      )
      await vi.advanceTimersByTimeAsync(9_999)
      await Promise.resolve()
      expect(state).toBe('pending')
      await vi.advanceTimersByTimeAsync(1)
      await Promise.resolve()
      expect(state).toBe('rejected')
      expect(rejection).toBeInstanceOf(Error)
    } finally {
      vi.useRealTimers()
      vi.restoreAllMocks()
    }
  })

  it('resolves a fast index response with the request signal still live', async () => {
    const html = page('/assets/index-Ef56.js')
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
      .mockResolvedValue(new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } }))
    try {
      await expect(fetchLatestIndex()).resolves.toBe(html)
      const init = fetchSpy.mock.calls[0][1]
      expect(init?.cache).toBe('no-store')
      expect(init?.signal).toBeInstanceOf(AbortSignal)
      expect(init?.signal?.aborted).toBe(false)
    } finally {
      vi.restoreAllMocks()
    }
  })
})
