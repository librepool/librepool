import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  attachmentObjectUrl,
  attachmentSha,
  MAX_ATTACHMENT_CACHE_ENTRIES,
  rememberStoredImages,
  resetAttachmentCaches,
  resolveImageForRequest,
  resolveImagesForRequest,
  toImageRefs,
} from './playground-attachments'
import { toStoredMessages, type ChatMessage } from './playground-conversations'

const SHA = 'a'.repeat(64)
const REF = `attachment:${SHA}`
const BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff])
const DATA_URI = `data:image/png;base64,${Buffer.from(BYTES).toString('base64')}`

describe('playground attachments', () => {
  let fetchMock: ReturnType<typeof vi.fn>
  let created = 0

  beforeEach(() => {
    created = 0
    resetAttachmentCaches()
    // Node environment: no localStorage, so stand in the one key api.ts reads.
    const store = new Map<string, string>([['librepool_dashboard_token', 'tok']])
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v) },
      removeItem: (k: string) => { store.delete(k) },
    })
    fetchMock = vi.fn(async () => new Response(new Blob([BYTES], { type: 'image/png' }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
  })

  it('recognises only well-formed references', () => {
    expect(attachmentSha(REF)).toBe(SHA)
    expect(attachmentSha(DATA_URI)).toBeNull()
    expect(attachmentSha('attachment:xyz')).toBeNull()
  })

  it('resolves a reference to the same data URI the model always got, with the session token', async () => {
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
    const [url, init] = fetchMock.mock.calls[0]
    expect(String(url)).toMatch(new RegExp(`/api/conversations/attachments/${SHA}$`))
    expect((init as RequestInit).headers).toEqual({ Authorization: 'Bearer tok' })
  })

  it('passes data URIs through and fetches each stored image once', async () => {
    const resolved = await resolveImagesForRequest([DATA_URI, REF, REF])
    expect(resolved).toEqual([DATA_URI, DATA_URI, DATA_URI])
    await resolveImageForRequest(REF)
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('a failed fetch rejects and is retried next time', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 404 }))
    await expect(resolveImageForRequest(REF)).rejects.toThrow(/404/)
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
    expect(fetchMock).toHaveBeenCalledTimes(2)
  })

  it('bounds the caches and revokes evicted object URLs, while keeping newest entries hot', async () => {
    const revoked: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++created}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(String(url)) })

    const shas = Array.from({ length: MAX_ATTACHMENT_CACHE_ENTRIES + 1 }, (_, i) => i.toString(16).padStart(64, '0'))
    const urls: string[] = []
    for (const sha of shas) urls.push(await attachmentObjectUrl(sha))
    expect(fetchMock).toHaveBeenCalledTimes(MAX_ATTACHMENT_CACHE_ENTRIES + 1)
    // The oldest object URL was evicted and revoked exactly once.
    expect(revoked).toEqual([urls[0]])

    // Newest entry is still served from cache without a fetch.
    const callsAfterFill = fetchMock.mock.calls.length
    expect(await attachmentObjectUrl(shas[shas.length - 1])).toBe(urls[urls.length - 1])
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterFill)

    // Re-fetching the oldest creates a fresh object URL.
    expect(await attachmentObjectUrl(shas[0])).not.toBe(urls[0])
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterFill + 1)
  })

  it('does not revoke a pending object URL before it settles, and revokes the stale one without touching a replacement', async () => {
    const revoked: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++created}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(String(url)) })

    const oldestSha = '1'.repeat(64)
    const response = () => new Response(new Blob([BYTES], { type: 'image/png' }), { status: 200 })
    let releaseOldest!: () => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      releaseOldest = () => resolve(response())
    }))
    // Start the first object URL but leave its fetch pending.
    const stalePromise = attachmentObjectUrl(oldestSha)
    await Promise.resolve()

    // Fill past the cap so the pending entry is evicted before it settles.
    const newerShas = Array.from({ length: MAX_ATTACHMENT_CACHE_ENTRIES }, (_, i) => (i + 2).toString(16).padStart(64, '0'))
    for (const sha of newerShas) await attachmentObjectUrl(sha)
    expect(revoked).toEqual([])

    // Re-request the evicted sha: a fresh promise settles and becomes active.
    // Inserting it evicts the oldest of the newer fills, but never the active
    // fresh URL.
    const revokedBeforeFresh = revoked.length
    const freshUrl = await attachmentObjectUrl(oldestSha)
    expect(revoked.slice(revokedBeforeFresh)).toHaveLength(1)
    expect(revoked.slice(revokedBeforeFresh)).not.toContain(freshUrl)

    // Now the stale fetch settles: no URL is created or revoked, and the caller
    // gets the still-live fresh URL that owns the sha, never one revoked in the
    // same tick. Returning the owning promise costs no additional fetch.
    releaseOldest()
    const staleUrl = await stalePromise
    expect(staleUrl).toBe(freshUrl)
    expect(revoked).not.toContain(staleUrl)
    expect(revoked).toHaveLength(revokedBeforeFresh + 1)
    const callsBeforeHit = fetchMock.mock.calls.length
    expect(await attachmentObjectUrl(oldestSha)).toBe(freshUrl)
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeHit)
  })

  it('resolves a purely evicted pending load to its own adopted, unrevoked URL without refetching', async () => {
    const revoked: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++created}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(String(url)) })

    const pendingSha = 'f'.repeat(64)
    let release!: () => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      release = () => resolve(new Response(new Blob([BYTES], { type: 'image/png' }), { status: 200 }))
    }))
    // Start the object URL but leave its fetch pending.
    const pending = attachmentObjectUrl(pendingSha)
    await Promise.resolve()

    // Fill the cache with unrelated images: the pending entry is evicted and
    // nothing re-inserts it, so nothing owns the sha when the fetch settles.
    // This is the restored-conversation-with-more-images-than-the-cap case.
    const filler = Array.from({ length: MAX_ATTACHMENT_CACHE_ENTRIES }, (_, i) => (i + 2).toString(16).padStart(64, '0'))
    for (const sha of filler) await attachmentObjectUrl(sha)
    expect(revoked).toEqual([])

    const callsBeforeSettle = fetchMock.mock.calls.length
    release()
    const url = await pending
    // The URL created for these bytes is adopted: no additional fetch, and the
    // caller is never handed a revoked URL.
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeSettle)
    expect(revoked).not.toContain(url)
    // The one revocation is the oldest filler evicted by the re-insertion, not
    // the caller's URL.
    expect(revoked).toHaveLength(1)
    expect(revoked[0]).not.toBe(url)
    // The adopted entry is live and most-recently-used.
    expect(await attachmentObjectUrl(pendingSha)).toBe(url)
    expect(fetchMock).toHaveBeenCalledTimes(callsBeforeSettle)
    expect(revoked).toHaveLength(1)
  })

  it('settling a batch of pending loads never revokes a URL adopted by an earlier load in the same batch', async () => {
    const revoked: string[] = []
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:test-${++created}`)
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(String(url)) })

    // One pending load whose fetch can be released, then a batch of loads all
    // pending at once: restored-conversation-with-more-images-than-the-cap.
    const pendingSha = 'f'.repeat(64)
    let release!: () => void
    fetchMock.mockImplementationOnce(() => new Promise<Response>(resolve => {
      release = () => resolve(new Response(new Blob([BYTES], { type: 'image/png' }), { status: 200 }))
    }))
    const pending = attachmentObjectUrl(pendingSha)
    await Promise.resolve()

    const batch = Array.from({ length: MAX_ATTACHMENT_CACHE_ENTRIES + 1 }, (_, i) =>
      (i + 2).toString(16).padStart(64, '0'),
    )
    const batchUrls = batch.map(sha => attachmentObjectUrl(sha))

    // Every pending load settles in the same tick. Each adoption inserts a new
    // entry, so the cache overflows and trimming must skip the URLs the
    // already-settled callers are about to render — a URL created by an
    // adoption in this batch must not be revoked by the same synchronous
    // trim before its caller's continuation runs.
    release()
    const settledBatchUrls: string[] = []
    for (let i = 0; i < batch.length; i++) {
      settledBatchUrls.push(await batchUrls[i])
    }
    const pendingUrl = await pending
    const adopted = new Set<string>([pendingUrl, ...settledBatchUrls])
    for (const url of revoked) expect(adopted.has(url)).toBe(false)
    // The deferred trim ran once after the batch: nothing left to evict.
    expect(revoked).toHaveLength(0)
    // Every adopted URL is still live and served from cache.
    expect(await attachmentObjectUrl(pendingSha)).toBe(pendingUrl)
  })

  it('bounds learned data-URI references alongside their sha entry', () => {
    for (let i = 0; i <= MAX_ATTACHMENT_CACHE_ENTRIES; i++) {
      const sha = (i + 1).toString(16).padStart(64, '0')
      const dataUri = `data:image/png;base64,${i}`
      const ref = `attachment:${sha}`
      const sent: ChatMessage[] = [{ role: 'user', content: 'look', images: [dataUri] }]
      const saved: ChatMessage[] = [{ role: 'user', content: 'look', images: [ref] }]
      rememberStoredImages(sent, saved)
      expect(toImageRefs([dataUri])).toEqual([ref])
    }
    const first = `data:image/png;base64,${0}`
    const newest = `data:image/png;base64,${MAX_ATTACHMENT_CACHE_ENTRIES}`
    expect(toImageRefs([first])).toEqual([first])
    expect(toImageRefs([newest])).toEqual([`attachment:${(MAX_ATTACHMENT_CACHE_ENTRIES + 1).toString(16).padStart(64, '0')}`])
  })

  it('times out a stuck attachment fetch and retries it on the next attempt', async () => {
    vi.useFakeTimers()
    vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal
      const fail = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
      if (!signal) return
      if (signal.aborted) fail()
      else signal.addEventListener('abort', fail, { once: true })
    })))
    const pending = resolveImageForRequest(REF)
    const assertion = expect(pending).rejects.toMatchObject({ code: 'timeout' })
    await vi.advanceTimersByTimeAsync(60_000)
    await assertion
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()

    vi.stubGlobal('fetch', fetchMock)
    fetchMock.mockResolvedValueOnce(new Response(new Blob([BYTES], { type: 'image/png' }), { status: 200 }))
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
  })

  it('clears the dashboard session on a session 401 from an attachment fetch', async () => {
    const events: string[] = []
    vi.stubGlobal('window', { dispatchEvent: (e: Event) => { events.push(e.type); return true } })
    fetchMock.mockResolvedValueOnce(Response.json({ error: { message: 'Authentication required', type: 'authentication_error' } }, { status: 401 }))
    await expect(resolveImageForRequest(REF)).rejects.toMatchObject({ status: 401, code: 'authentication_error' })
    expect(localStorage.getItem('librepool_dashboard_token')).toBeNull()
    expect(events).toContain('librepool:unauthorized')
  })

  it('after a save, sends references for stored images and reuses the bytes in memory', async () => {
    const sent: ChatMessage[] = [{ role: 'user', content: 'look', images: [DATA_URI] }]
    const saved: ChatMessage[] = [{ role: 'user', content: 'look', images: [REF] }]
    expect(toStoredMessages(sent)[0].images).toEqual([DATA_URI])

    rememberStoredImages(sent, saved)

    expect(toImageRefs([DATA_URI, 'data:image/png;base64,AAAA'])).toEqual([REF, 'data:image/png;base64,AAAA'])
    expect(toStoredMessages(sent)[0].images).toEqual([REF])
    // The live transcript still renders and sends its own data URI.
    expect(sent[0].images).toEqual([DATA_URI])
    expect(await resolveImageForRequest(REF)).toBe(DATA_URI)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
