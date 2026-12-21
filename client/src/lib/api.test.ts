import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// A 401 must end the dashboard session ONLY when it is our auth saying so.
// Discover/probe endpoints relay an upstream provider's 401 with its status
// intact ("the endpoint rejected the key"); treating any 401 as session-expired
// signed the operator out every time they tested a bad provider key.

const TOKEN_KEY = 'librepool_dashboard_token'

function makeStorage(): Storage {
  const store = new Map<string, string>()
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
    removeItem: (k: string) => void store.delete(k),
    clear: () => store.clear(),
    key: () => null,
    get length() { return store.size },
  } as Storage
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('apiFetch 401 handling', () => {
  let events: string[]

  beforeEach(() => {
    events = []
    vi.stubGlobal('localStorage', makeStorage())
    vi.stubGlobal('window', { dispatchEvent: (e: Event) => { events.push(e.type); return true } })
    // Node's CustomEvent (>=19) works; make sure it exists either way.
    if (typeof globalThis.CustomEvent === 'undefined') {
      vi.stubGlobal('CustomEvent', class extends Event {})
    }
    localStorage.setItem(TOKEN_KEY, 'session-token')
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('clears the token and fires the unauthorized event on a session 401', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'Authentication required', type: 'authentication_error' },
    })))
    const { apiFetch } = await import('./api')

    await expect(apiFetch('/api/keys')).rejects.toMatchObject({ status: 401, code: 'authentication_error' })
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(events).toContain('librepool:unauthorized')
  })

  it('keeps the session when a discover/probe relays an upstream 401', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'The endpoint rejected the key (HTTP 401)', type: 'upstream_error' },
    })))
    const { apiFetch } = await import('./api')

    await expect(apiFetch('/api/keys/custom/discover-models', { method: 'POST', body: '{}' }))
      .rejects.toMatchObject({ status: 401, code: 'upstream_error' })
    expect(localStorage.getItem(TOKEN_KEY)).toBe('session-token')
    expect(events).toHaveLength(0)
  })

  it('keeps the session on an untyped 401 rather than guessing it expired', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, { error: { message: 'nope' } })))
    const { apiFetch } = await import('./api')

    await expect(apiFetch('/api/whatever')).rejects.toMatchObject({ status: 401 })
    expect(localStorage.getItem(TOKEN_KEY)).toBe('session-token')
    expect(events).toHaveLength(0)
  })
})

describe('apiFetch error messages', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeStorage())
    vi.stubGlobal('window', { dispatchEvent: () => true })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('shows a plain-string error body instead of the bare status (Premium activation)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(502, {
      error: 'Could not reach the license service. Check your connection and try again.',
    })))
    const { apiFetch } = await import('./api')
    await expect(apiFetch('/api/premium/key', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      status: 502,
      message: 'Could not reach the license service. Check your connection and try again.',
    })
  })

  it('still reads { error: { message } } bodies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(400, { error: { message: 'Bad input', type: 'invalid_request_error' } })))
    const { apiFetch } = await import('./api')
    await expect(apiFetch('/api/keys')).rejects.toMatchObject({ status: 400, message: 'Bad input', code: 'invalid_request_error' })
  })

  it('falls back to the HTTP status when the body has no message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(500, {})))
    const { apiFetch } = await import('./api')
    await expect(apiFetch('/api/keys')).rejects.toMatchObject({ status: 500, message: 'HTTP 500' })
  })
})

describe('apiFetch default timeout', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeStorage())
    vi.stubGlobal('window', { dispatchEvent: () => true })
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function hangUntilAborted() {
    return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      const rejectWithReason = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      if (!signal) return
      if (signal.aborted) { rejectWithReason(); return }
      signal.addEventListener('abort', rejectWithReason, { once: true })
    }))
  }

  it('rejects a wedged request with a timeout ApiError naming the path', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', hangUntilAborted())
    const { apiFetch, DEFAULT_API_TIMEOUT_MS } = await import('./api')

    const pending = apiFetch('/api/keys')
    const assertion = expect(pending).rejects.toMatchObject({
      code: 'timeout',
      message: expect.stringContaining('/api/keys'),
    })
    await vi.advanceTimersByTimeAsync(DEFAULT_API_TIMEOUT_MS)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })

  it('propagates a caller abort instead of reporting a timeout', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', hangUntilAborted())
    const { apiFetch } = await import('./api')

    const controller = new AbortController()
    const reason = new DOMException('component unmounted', 'AbortError')
    const pending = apiFetch('/api/keys', { signal: controller.signal })
    const assertion = expect(pending).rejects.toBe(reason)
    await vi.advanceTimersByTimeAsync(1_000)
    controller.abort(reason)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })

  it('accepts a per-call timeout override', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', hangUntilAborted())
    const { apiFetch } = await import('./api')

    let outcome: unknown
    const pending = apiFetch('/api/slow', { timeoutMs: 50 })
    const watched = pending.then(() => 'resolved', (err) => { outcome = err; return err })
    await vi.advanceTimersByTimeAsync(49)
    expect(outcome).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1)
    const err = await watched
    expect(err).toMatchObject({ code: 'timeout', message: expect.stringContaining('/api/slow') })
    expect((err as Error).message).toContain('50ms')
  })

  it('allows opting out with timeoutMs: null', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', hangUntilAborted())
    const { apiFetch, DEFAULT_API_TIMEOUT_MS } = await import('./api')

    let settled = false
    void apiFetch('/api/slow', { timeoutMs: null }).then(() => { settled = true }, () => { settled = true })
    await vi.advanceTimersByTimeAsync(DEFAULT_API_TIMEOUT_MS * 2)
    expect(settled).toBe(false)
  })
})


describe('apiFetchBlob and session-less apiFetch (#96)', () => {
  beforeEach(() => {
    vi.stubGlobal('localStorage', makeStorage())
    vi.stubGlobal('window', { dispatchEvent: () => true })
    localStorage.setItem(TOKEN_KEY, 'session-token')
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function hangUntilAborted() {
    return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      const fail = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      if (!signal) return
      if (signal.aborted) fail()
      else signal.addEventListener('abort', fail, { once: true })
    }))
  }

  it('returns a blob, sends the session token, and times out a hanging read', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['bytes']), { status: 200 })))
    const { apiFetchBlob } = await import('./api')
    expect(await (await apiFetchBlob('/api/backups/1/download')).text()).toBe('bytes')
    const init = (vi.mocked(fetch).mock.calls[0][1] as RequestInit)
    expect(init.headers).toEqual({ Authorization: 'Bearer session-token' })

    vi.useFakeTimers()
    vi.stubGlobal('fetch', hangUntilAborted())
    const { apiFetchBlob: blobWithStuckFetch, DEFAULT_API_TIMEOUT_MS } = await import('./api')
    const assertion = expect(blobWithStuckFetch('/api/backups/1/download')).rejects.toMatchObject({
      code: 'timeout', message: expect.stringContaining('/api/backups/1/download'),
    })
    await vi.advanceTimersByTimeAsync(DEFAULT_API_TIMEOUT_MS)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not attach or clear the dashboard session when sessionAuth is false', async () => {
    const events: string[] = []
    vi.stubGlobal('window', { dispatchEvent: (e: Event) => { events.push(e.type); return true } })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'bad gateway key', type: 'authentication_error' },
    })))
    const { apiFetchBlob } = await import('./api')

    await expect(apiFetchBlob('/v1/audio/transcriptions', {
      method: 'POST', sessionAuth: false, headers: { Authorization: 'Bearer gateway-key' },
    })).rejects.toMatchObject({ status: 401, message: 'bad gateway key' })
    expect(localStorage.getItem(TOKEN_KEY)).toBe('session-token')
    expect(events).toHaveLength(0)
    expect((vi.mocked(fetch).mock.calls[0][1] as RequestInit).headers)
      .toEqual({ Authorization: 'Bearer gateway-key' })
  })

  it('clears the dashboard session on a blob session 401 but not on a relayed upstream 401', async () => {
    const events: string[] = []
    vi.stubGlobal('window', { dispatchEvent: (e: Event) => { events.push(e.type); return true } })
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'Authentication required', type: 'authentication_error' },
    })))
    const { apiFetchBlob } = await import('./api')
    await expect(apiFetchBlob('/api/backups/1/download')).rejects.toMatchObject({
      status: 401, code: 'authentication_error',
    })
    expect(localStorage.getItem(TOKEN_KEY)).toBeNull()
    expect(events).toContain('librepool:unauthorized')

    localStorage.setItem(TOKEN_KEY, 'session-token')
    events.length = 0
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'The endpoint rejected the key (HTTP 401)', type: 'upstream_error' },
    })))
    await expect(apiFetchBlob('/api/keys/export')).rejects.toMatchObject({ status: 401, code: 'upstream_error' })
    expect(localStorage.getItem(TOKEN_KEY)).toBe('session-token')
    expect(events).toHaveLength(0)
  })
})
