// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { downloadExport } from './export-keys-dialog'
import { downloadBackupFile } from './backups-section'
import { toast } from '@/lib/toast'
import { setToken, getToken } from '@/lib/api'

function hangUntilAborted() {
  return vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    const fail = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    if (!signal) return
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  }))
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('export and backup downloads share apiFetchBlob semantics (#96)', () => {
  let created: ReturnType<typeof vi.fn>
  let revoked: ReturnType<typeof vi.fn>
  let click: ReturnType<typeof vi.spyOn>
  let anchorDownload: string[]

  beforeEach(() => {
    localStorage.clear()
    vi.useFakeTimers()
    created = vi.fn(() => 'blob:test-url')
    revoked = vi.fn()
    anchorDownload = []
    Object.defineProperty(URL, 'createObjectURL', { value: created, configurable: true })
    Object.defineProperty(URL, 'revokeObjectURL', { value: revoked, configurable: true })
    click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      anchorDownload.push(this.download)
    })
    vi.spyOn(toast, 'error').mockReturnValue(0)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('downloadExport sends x-reauth-password and the session token, times out a wedged request', async () => {
    setToken('session-token')
    vi.stubGlobal('fetch', hangUntilAborted())
    const pending = downloadExport('csv', true, 'hunter2')
    const assertion = expect(pending).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    const [url, init] = vi.mocked(fetch).mock.calls[0]
    expect(String(url)).toBe('/api/keys/export?format=csv&healthy=true')
    expect(init?.headers).toEqual({
      'x-reauth-password': 'hunter2',
      Authorization: 'Bearer session-token',
    })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('downloadExport downloads the blob with the right filename after the timeout applies', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new Blob(['csv']), { status: 200 })))
    await downloadExport('csv', false, '')
    expect(created).toHaveBeenCalledTimes(1)
    expect(anchorDownload).toEqual(['librepool-keys.csv'])
    expect(revoked).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1000)
    expect(revoked).toHaveBeenCalledWith('blob:test-url')
  })

  it('downloadBackupFile bounds a wedged download and reports the timeout', async () => {
    vi.stubGlobal('fetch', hangUntilAborted())
    const pending = downloadBackupFile(7, 'dump.sql')
    await vi.advanceTimersByTimeAsync(60_000)
    await pending
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('timed out'))
    expect(click).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('clears the session on an authentication_error 401 from export and backups, but not an upstream relay', async () => {
    const events: string[] = []
    window.addEventListener('librepool:unauthorized', () => events.push('unauthorized'))
    setToken('session-token')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'Authentication required', type: 'authentication_error' },
    })))

    await expect(downloadExport('json', false, '')).rejects.toMatchObject({ status: 401, code: 'authentication_error' })
    expect(getToken()).toBeNull()
    expect(events).toHaveLength(1)

    setToken('session-token')
    await downloadBackupFile(7, 'dump.sql')
    expect(getToken()).toBeNull()
    expect(events).toHaveLength(2)
    expect(toast.error).toHaveBeenCalledWith('Authentication required')

    setToken('session-token')
    vi.stubGlobal('fetch', vi.fn(async () => jsonResponse(401, {
      error: { message: 'The endpoint rejected the key (HTTP 401)', type: 'upstream_error' },
    })))
    await expect(downloadExport('json', false, '')).rejects.toMatchObject({ status: 401, code: 'upstream_error' })
    expect(getToken()).toBe('session-token')
    expect(events).toHaveLength(2)
  })
})
