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
import PlaygroundPage from './PlaygroundPage'

vi.mock('@/lib/attachments', async importOriginal => {
  const actual = await importOriginal<typeof import('@/lib/attachments')>()
  return {
    ...actual,
    readImageAttachment: vi.fn(),
    readTextAttachment: vi.fn(),
  }
})

import { AttachmentError, MAX_ATTACHMENTS, MAX_TEXT_BYTES, MAX_TOTAL_IMAGE_BYTES, dataUrlBytes } from '@/lib/attachments'
import { readImageAttachment, readTextAttachment } from '@/lib/attachments'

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

async function flush() {
  for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

async function openPlayground() {
  const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  await flush()
}

/** The hidden multi-file input the attach menu drives. */
function fileInput(): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>('input[type="file"]')!
  expect(input, 'file input').toBeTruthy()
  return input
}

function dropFiles(files: File[]) {
  // Drive the page's own drop handler: React's change event for a file input
  // never fires in jsdom because the input's value never changes.
  const zone = fileInput().parentElement!
  act(() => {
    const event = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(event, 'dataTransfer', { value: { files } })
    zone.dispatchEvent(event)
  })
}

/** The staged-attachment chips: one remove button each. */
const chipCount = () =>
  container.querySelectorAll('div.flex.flex-wrap button[aria-label="Remove"]').length

/** Data URI of roughly `bytes` decoded bytes. */
function makeDataUrl(bytes: number): string {
  return `data:image/png;base64,${'A'.repeat(Math.ceil((bytes * 4) / 3))}`
}

describe('Playground attachment staging (#449)', () => {
  it('caps concurrent image staging at the message budget, not per call', async () => {
    await openPlayground()

    // Deferred reads: both staging calls pile up before any read settles.
    const reads: Array<{ resolve: (dataUrl: string) => void }> = []
    vi.mocked(readImageAttachment).mockImplementation(() => new Promise<string>(resolve => { reads.push({ resolve }) }))

    const image = () => new File([new Uint8Array(8)], 'shot.png', { type: 'image/png' })
    dropFiles([1, 2, 3, 4, 5].map(image))
    dropFiles([1, 2, 3, 4, 5].map(image)) // second call starts before the first settles
    await flush() // let the first staging pass reach its first read

    // Every image decodes to 800 KB: the 3 MB message cap fits exactly three.
    const perImage = Math.floor(MAX_TOTAL_IMAGE_BYTES / 3) - 100_000
    while (reads.length > 0) {
      const next = reads.shift()!
      next.resolve(makeDataUrl(perImage))
      await flush()
    }
    await flush()

    // Both calls together staged well past MAX_ATTACHMENTS and blew the image
    // budget on main; serialized staging ends with the cap-respecting set.
    expect(chipCount()).toBeLessThanOrEqual(MAX_ATTACHMENTS)
    expect(chipCount()).toBe(3)

    // And the staged bytes never exceed the total image budget.
    const srcs = [...container.querySelectorAll<HTMLImageElement>('img[src^="data:"]')].map(i => i.src)
    expect(srcs.reduce((sum, url) => sum + dataUrlBytes(url), 0)).toBeLessThanOrEqual(MAX_TOTAL_IMAGE_BYTES)

    // Ids are unique even when every file has the same name: removing one chip
    // removes exactly one.
    const removeButtons = [...container.querySelectorAll<HTMLButtonElement>('div.flex.flex-wrap button[aria-label="Remove"]')]
    await act(async () => { removeButtons[0].click() })
    await flush()
    expect(chipCount()).toBe(2)
  })

  it('caps concurrent text staging at the per-message text budget', async () => {
    await openPlayground()

    vi.mocked(readTextAttachment).mockImplementation(async (file: File, usedBytes = 0) => {
      if (usedBytes + file.size > MAX_TEXT_BYTES) throw new AttachmentError('too-large')
      return 'x'.repeat(file.size)
    })

    const text = () => new File(['x'.repeat(300_000)], 'notes.txt', { type: 'text/plain' })
    dropFiles([text()])
    dropFiles([text()]) // second call starts before the first settles

    await flush()
    await flush()

    // Both calls saw usedBytes = 0 on main and staged 600 KB together, past
    // the 512 KB budget. Serialized staging reads the committed text bytes.
    expect(chipCount()).toBe(1)
  })
})
