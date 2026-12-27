// Stored Playground images (#2383). The server keeps each image once, by the
// SHA-256 of its bytes, and a saved transcript carries "attachment:<sha256>"
// where the data URI used to be. This module is the client half:
//
//   * render: fetch a reference's bytes (the dashboard session is a Bearer
//     header, so a bare <img src> cannot load them) and hand back an object URL;
//   * send to a model: turn references back into data URIs, so /v1 requests
//     look exactly as they always did;
//   * save: send the reference, not the data URI, for an image the server
//     already has, so each PUT stays small however many screenshots the chat holds.

// Relative, not the `@/` alias: the unit tests run under the standalone
// vitest config, which does not carry the app's path aliases.
import { apiFetchBlob } from './api'

export const ATTACHMENT_REF_PREFIX = 'attachment:'
const REF_PATTERN = /^attachment:([0-9a-f]{64})$/

/** The sha256 inside an "attachment:<sha256>" reference, or null for anything else. */
export function attachmentSha(src: string): string | null {
  return REF_PATTERN.exec(src)?.[1] ?? null
}

export function attachmentPath(sha: string): string {
  return `/api/conversations/attachments/${sha}`
}

/** Bounds memory in a long-lived Playground tab (#97): at most this many
 *  distinct images are retained across the blob, data-URI, object-URL and
 *  learned-reference caches. Least-recently-used entries are evicted. */
export const MAX_ATTACHMENT_CACHE_ENTRIES = 64

// One fetch per image per page load (bounded LRU). Failed fetches are
// forgotten, so the next render (or send) tries again.
const blobs = new Map<string, Promise<Blob>>()
const dataUrls = new Map<string, Promise<string>>()
const objectUrls = new Map<string, Promise<string>>()
// sha -> the object URL and the exact promise that produced it, so eviction
// only revokes a settled URL belonging to the entry it is evicting.
const resolvedObjectUrls = new Map<string, { promise: Promise<string>; url: string }>()
// data URI -> its stored reference, learned from save responses.
const refsByDataUrl = new Map<string, string>()
// Shared LRU order: insertion order is recency; oldest key is first.
const recentShas = new Map<string, true>()

function touchSha(sha: string): void {
  recentShas.delete(sha)
  recentShas.set(sha, true)
}

function dropShaIfEmpty(sha: string): void {
  if (!blobs.has(sha) && !dataUrls.has(sha) && !objectUrls.has(sha)) recentShas.delete(sha)
}

function evictSha(sha: string): void {
  recentShas.delete(sha)
  blobs.delete(sha)
  dataUrls.delete(sha)
  const pending = objectUrls.get(sha)
  objectUrls.delete(sha)
  const resolved = resolvedObjectUrls.get(sha)
  resolvedObjectUrls.delete(sha)
  // Only revoke a URL that belongs to the evicted (current) object-URL entry;
  // a pending promise revokes its own URL when it settles if no longer current.
  if (resolved && resolved.promise === pending) URL.revokeObjectURL(resolved.url)
  const ref = `${ATTACHMENT_REF_PREFIX}${sha}`
  for (const [dataUri, stored] of refsByDataUrl) {
    if (stored === ref) refsByDataUrl.delete(dataUri)
  }
}

// Shas whose adopted object URL a caller has not observed yet. Trimming skips
// them and runs again one macrotask later, after every settling pending load and
// every waiting caller continuation in this batch has run. Without the pin, a
// batch of more than MAX_ATTACHMENT_CACHE_ENTRIES settling loads (a restored
// conversation longer than the cap) lets each adoption evict and revoke the URL
// an earlier caller is about to render.
const pinnedShas = new Set<string>()
let trimScheduled = false

function pinAdoptedSha(sha: string): void {
  pinnedShas.add(sha)
  if (trimScheduled) return
  trimScheduled = true
  setTimeout(() => {
    trimScheduled = false
    pinnedShas.clear()
    trimCaches()
  }, 0)
}

function trimCaches(): void {
  while (recentShas.size > MAX_ATTACHMENT_CACHE_ENTRIES) {
    let oldest: string | undefined
    for (const sha of recentShas.keys()) {
      if (!pinnedShas.has(sha)) {
        oldest = sha
        break
      }
    }
    if (oldest === undefined) break
    evictSha(oldest)
  }
  while (refsByDataUrl.size > MAX_ATTACHMENT_CACHE_ENTRIES) {
    const oldest = refsByDataUrl.keys().next().value
    if (oldest === undefined) break
    refsByDataUrl.delete(oldest)
  }
}

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  const hit = cache.get(key)
  if (hit) {
    touchSha(key)
    return hit
  }
  const promise = load()
  cache.set(key, promise)
  touchSha(key)
  promise.catch(() => {
    if (cache.get(key) === promise) cache.delete(key)
    dropShaIfEmpty(key)
  })
  trimCaches()
  return promise
}

export function fetchAttachment(sha: string): Promise<Blob> {
  return cached(blobs, sha, () => apiFetchBlob(attachmentPath(sha)))
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''
  const CHUNK = 0x8000
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`
}

/** An object URL for a stored image, for <img src>. */
export function attachmentObjectUrl(sha: string): Promise<string> {
  const hit = objectUrls.get(sha)
  if (hit) {
    touchSha(sha)
    return hit
  }
  const promise: Promise<string> = fetchAttachment(sha).then(blob => {
    const current = objectUrls.get(sha)
    if (current && current !== promise) {
      // Evicted (or replaced) before the fetch settled and a newer load owns the
      // sha: hand back that live entry. Never create a URL just to revoke it,
      // and never recurse into a fresh fetch - with more images in flight than
      // the cap every pending entry is evicted by the next insertion, so a
      // retry would refetch forever. Pin it so a later adoption in this same
      // batch cannot revoke the URL this caller is about to render.
      pinAdoptedSha(sha)
      return current
    }
    // Nothing owns the sha any more: adopt the URL for these bytes we already
    // have and re-insert the entry as most-recently-used. Adopting is a single
    // step, so a long queue of pending entries settles without extra fetches.
    const url = URL.createObjectURL(blob)
    objectUrls.set(sha, promise)
    resolvedObjectUrls.set(sha, { promise, url })
    touchSha(sha)
    // Keep this URL alive until the caller (and its promise reactions) has run;
    // deferred trimming runs after the batch.
    pinAdoptedSha(sha)
    trimCaches()
    return url
  })
  objectUrls.set(sha, promise)
  touchSha(sha)
  promise.catch(() => {
    if (objectUrls.get(sha) === promise) {
      objectUrls.delete(sha)
      dropShaIfEmpty(sha)
    }
  })
  trimCaches()
  return promise
}

/** The data URI a model request needs for one image: references are fetched, data URIs pass through. */
export function resolveImageForRequest(src: string): Promise<string> {
  const sha = attachmentSha(src)
  if (sha === null) return Promise.resolve(src)
  return cached(dataUrls, sha, async () => blobToDataUrl(await fetchAttachment(sha)))
}

export function resolveImagesForRequest(images: string[] = []): Promise<string[]> {
  return Promise.all(images.map(resolveImageForRequest))
}

interface WithImages {
  images?: string[]
}

/**
 * Learn which stored reference each freshly sent data URI became, from a save
 * response laid out like the transcript that was sent. Later saves then send
 * the reference, and a later model request reuses the data URI already in
 * memory instead of fetching it back.
 */
export function rememberStoredImages(sent: WithImages[], saved: WithImages[]): void {
  sent.forEach((message, i) => {
    const savedImages = saved[i]?.images
    if (!message.images || !savedImages) return
    message.images.forEach((src, j) => {
      const ref = savedImages[j]
      const sha = ref ? attachmentSha(ref) : null
      if (sha === null || attachmentSha(src) !== null) return
      // Refresh LRU position for the reference map entry too.
      refsByDataUrl.delete(src)
      refsByDataUrl.set(src, ref)
      if (!dataUrls.has(sha)) dataUrls.set(sha, Promise.resolve(src))
      touchSha(sha)
      trimCaches()
    })
  })
}

/** Swap each data URI the server already stores for its reference. */
export function toImageRefs(images: string[]): string[] {
  return images.map(src => refsByDataUrl.get(src) ?? src)
}

/** Test hook: forget everything cached. */
export function resetAttachmentCaches(): void {
  for (const { url } of resolvedObjectUrls.values()) URL.revokeObjectURL(url)
  blobs.clear()
  dataUrls.clear()
  objectUrls.clear()
  resolvedObjectUrls.clear()
  refsByDataUrl.clear()
  recentShas.clear()
}
