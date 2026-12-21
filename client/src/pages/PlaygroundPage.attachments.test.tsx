// @vitest-environment jsdom
// #449: addFiles snapshot the attachment caps before its async reads, so two
// staging calls that overlap (drop, then paste/pick before the first settles)
// each spend the full count/byte budget — and their `Date.now()`-based ids can
// collide, making removeAttachment delete two entries at once.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import { toast } from '@/lib/toast'
import {
  AttachmentError, MAX_ATTACHMENTS, MAX_TEXT_BYTES, MAX_TOTAL_IMAGE_BYTES, dataUrlBytes,
  readImageAttachment, readTextAttachment,
} from '@/lib/attachments'
import PlaygroundPage from './PlaygroundPage'

vi.mock('@/lib/attachments', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/attachments')>()
  return { ...actual, readImageAttachment: vi.fn(), readTextAttachment: vi.fn() }
})

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
  vi.spyOn(toast, 'error').mockReturnValue(0)
  vi.spyOn(toast, 'info').mockReturnValue(0)
  vi.spyOn(toast, 'success').mockReturnValue(0)
})

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  vi.mocked(readImageAttachment).mockReset()
  vi.mocked(readTextAttachment).mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

/** One macrotask, so React can commit whatever the staging queue scheduled. */
const tick = () => new Promise(r => setTimeout(r, 0))

async function openPlayground() {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
  act(() => { root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ) })
  for (let i = 0; i < 6; i++) await tick()
}

/** The hidden multi-file input the attach menu drives. */
function fileInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')
  expect(input, 'file input').toBeTruthy()
  return input!
}

/**
 * Drive the page's own drop handler. React's change event for a file input
 * never fires in jsdom (the input's value never changes), so a drop is the
 * honest way to stage files here. Not wrapped in act(): the staging queue
 * resolves in microtasks we interleave with, and overlapping act() calls
 * deadlock on some Node versions.
 */
function dropFiles(files: File[]) {
  const zone = fileInput().parentElement!
  const event = new Event('drop', { bubbles: true, cancelable: true })
  Object.defineProperty(event, 'dataTransfer', { value: { files } })
  zone.dispatchEvent(event)
}

/** The staged-attachment chips: one remove button each. */
const chipCount = () =>
  container.querySelectorAll('div.flex.flex-wrap button[aria-label="Remove"]').length

/** Data URI of roughly `bytes` decoded bytes. */
const makeDataUrl = (bytes: number) => `data:image/png;base64,${'A'.repeat(Math.ceil((bytes * 4) / 3))}`

describe('Playground attachment staging (#449)', () => {
  it('caps concurrent image staging at the message budget, not per call', async () => {
    await openPlayground()

    // Every image decodes to ~800 KB: the 3 MB message cap fits exactly three.
    const perImage = Math.floor(MAX_TOTAL_IMAGE_BYTES / 3) - 100_000
    vi.mocked(readImageAttachment).mockImplementation(async () => makeDataUrl(perImage))

    // Two drops in the same tick: both staging passes start from the same
    // committed list, so on main each one spends the whole budget.
    const image = () => new File([new Uint8Array(8)], 'shot.png', { type: 'image/png' })
    dropFiles([1, 2, 3, 4, 5].map(image))
    dropFiles([1, 2, 3, 4, 5].map(image))

    await vi.waitFor(() => expect(chipCount()).toBeGreaterThan(1), { timeout: 3000, interval: 20 })
    expect(chipCount()).toBeLessThanOrEqual(MAX_ATTACHMENTS)

    // And the staged bytes never exceed the total image budget.
    const srcs = [...container.querySelectorAll<HTMLImageElement>('img[src^="data:"]')].map(i => i.src)
    expect(srcs.reduce((sum, url) => sum + dataUrlBytes(url), 0)).toBeLessThanOrEqual(MAX_TOTAL_IMAGE_BYTES)

    // Ids are unique even when every file has the same name: removing one chip
    // removes exactly one.
    const removeButtons = [...container.querySelectorAll<HTMLButtonElement>('div.flex.flex-wrap button[aria-label="Remove"]')]
    act(() => { removeButtons[0].click() })
    await tick()
    expect(chipCount()).toBe(2)
  }, 20_000)

  it('does not restore a staged chip when New chat happens during a pending read (#500)', async () => {
    await openPlayground()
    let resolveRead!: (value: string) => void
    const pending = new Promise<string>(resolve => { resolveRead = resolve })
    vi.mocked(readImageAttachment).mockReturnValueOnce(pending)

    dropFiles([new File([new Uint8Array(8)], 'late.png', { type: 'image/png' })])
    await vi.waitFor(() => expect(readImageAttachment).toHaveBeenCalledTimes(1))

    const newChat = container.querySelector<HTMLButtonElement>('button[aria-label="New chat"]')
    expect(newChat, 'new chat button').toBeTruthy()
    act(() => { newChat!.click() })
    await tick()

    resolveRead(makeDataUrl(1000))
    await tick()
    await tick()
    await tick()
    expect(chipCount()).toBe(0)
  }, 20_000)

  it('discards an in-flight batch when a staged chip is removed mid-read (#500)', async () => {
    await openPlayground()

    vi.mocked(readImageAttachment).mockResolvedValueOnce(makeDataUrl(1000))
    dropFiles([new File([new Uint8Array(8)], 'first.png', { type: 'image/png' })])
    await vi.waitFor(() => expect(chipCount()).toBe(1), { timeout: 3000, interval: 20 })

    let resolveRead!: (value: string) => void
    const pending = new Promise<string>(resolve => { resolveRead = resolve })
    vi.mocked(readImageAttachment).mockReturnValueOnce(pending)
    dropFiles([new File([new Uint8Array(8)], 'second.png', { type: 'image/png' })])
    await vi.waitFor(() => expect(readImageAttachment).toHaveBeenCalledTimes(2))

    const remove = container.querySelector<HTMLButtonElement>('div.flex.flex-wrap button[aria-label="Remove"]')
    expect(remove, 'remove chip button').toBeTruthy()
    act(() => { remove!.click() })
    await tick()
    expect(chipCount()).toBe(0)

    resolveRead(makeDataUrl(1000))
    await tick()
    await tick()
    await tick()
    expect(chipCount()).toBe(0)
  }, 20_000)

  it('caps concurrent text staging at the per-message text budget', async () => {
    await openPlayground()

    vi.mocked(readTextAttachment).mockImplementation(async (file: File, usedBytes = 0) => {
      if (usedBytes + file.size > MAX_TEXT_BYTES) throw new AttachmentError('too-large')
      return 'x'.repeat(file.size)
    })

    const text = () => new File(['x'.repeat(300_000)], 'notes.txt', { type: 'text/plain' })
    dropFiles([text()])
    dropFiles([text()]) // both start from the same committed list on main

    // Both calls saw usedBytes = 0 on main and staged 600 KB together, past
    // the 512 KB budget. Serialized staging reads the committed text bytes.
    await vi.waitFor(() => expect(chipCount()).toBeGreaterThan(0), { timeout: 3000, interval: 20 })
    await tick()
    expect(chipCount()).toBe(1)
  }, 20_000)
})
