// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import type { DesktopUpdateState } from '@/lib/desktop-updater'
import { UpdateReminder } from './update-reminder'

const shell = window as Window & { __LIBREPOOL_UPDATER__?: unknown; __LIBREPOOL_VERSION__?: string | null }
let root: Root
let container: HTMLDivElement
let fetchMock: ReturnType<typeof vi.fn<(url: string) => Promise<Response>>>

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

beforeEach(() => {
  window.localStorage.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  shell.__LIBREPOOL_VERSION__ = '0.16.38'
  fetchMock = vi.fn(async (url) => {
    if (url === '/api/update/release') {
      return Response.json({ tagName: 'v0.16.60', body: null, htmlUrl: 'https://example.test', publishedAt: null })
    }
    throw new Error(`Unexpected request to ${url}`)
  })
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  delete shell.__LIBREPOOL_UPDATER__
  delete shell.__LIBREPOOL_VERSION__
  vi.unstubAllGlobals()
})

async function render(state: DesktopUpdateState | null) {
  if (state) {
    shell.__LIBREPOOL_UPDATER__ = {
      state: async () => state,
      check: async () => state,
      subscribe: () => () => {},
    }
  }
  await act(async () => {
    root.render(<I18nProvider initialLocale="en"><UpdateReminder /></I18nProvider>)
  })
}

describe('UpdateReminder', () => {
  it('shows the pill when a newer release exists', async () => {
    await render({ phase: 'unsupported', reason: 'package' })
    expect(fetchMock).toHaveBeenCalledWith('/api/update/release', expect.any(Object))
    expect(document.body.textContent).toContain('v0.16.60')
  })

  it('shows the pill without a desktop shell bridge', async () => {
    await render(null)
    expect(document.body.textContent).toContain('v0.16.60')
  })

  it('never shows the pill in a Microsoft Store build (#2235)', async () => {
    await render({ phase: 'unsupported', reason: 'store' })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(document.body.textContent).not.toContain('v0.16.60')
  })

  it('still shows the pill when the shell bridge fails', async () => {
    shell.__LIBREPOOL_UPDATER__ = {
      state: async () => { throw new Error('bridge gone') },
      check: async () => { throw new Error('bridge gone') },
      subscribe: () => () => {},
    }
    await act(async () => {
      root.render(<I18nProvider initialLocale="en"><UpdateReminder /></I18nProvider>)
    })
    expect(document.body.textContent).toContain('v0.16.60')
  })

  // #448: the dismiss control was a role=button span nested inside the pill's
  // native button — invalid nesting and Space scrolled the page.
  it('renders the dismiss control as a sibling button, not nested in the pill', async () => {
    await render(null)
    const pill = container.querySelector<HTMLElement>('button')!
    const buttons = [...container.querySelectorAll('button')]
    expect(buttons).toHaveLength(2)
    for (const b of buttons) expect(b.parentElement).not.toBe(pill)
    expect(pill.querySelector('[role="button"]')).toBeNull()
    expect(pill.querySelector('span[tabindex="0"]')).toBeNull()
    // the dismiss button is labelled and is a real <button>
    const dismiss = buttons.find(b => b.getAttribute('aria-label') === 'Dismiss')!
    expect(dismiss).toBeTruthy()
    expect(dismiss.getAttribute('type')).toBe('button')
  })

  it('dismissing does not open the updates dialog and prevents Space default', async () => {
    const opened = vi.fn()
    window.addEventListener('librepool:open-updates', opened)
    try {
      await render(null)
      const dismiss = [...container.querySelectorAll<HTMLButtonElement>('button')]
        .find(b => b.getAttribute('aria-label') === 'Dismiss')!
      const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true })
      await act(async () => { dismiss.dispatchEvent(space) })
      expect(space.defaultPrevented).toBe(true)
      await act(async () => { dismiss.click() })
      expect(opened).not.toHaveBeenCalled()
      // and the pill is gone (dismissed for this tag)
      expect(document.body.textContent).not.toContain('v0.16.60')
    } finally {
      window.removeEventListener('librepool:open-updates', opened)
    }
  })

  it('clicking the pill itself still opens the updates dialog', async () => {
    const opened = vi.fn()
    window.addEventListener('librepool:open-updates', opened)
    try {
      await render(null)
      const pill = container.querySelector<HTMLButtonElement>('button')!
      await act(async () => { pill.click() })
      expect(opened).toHaveBeenCalledTimes(1)
    } finally {
      window.removeEventListener('librepool:open-updates', opened)
    }
  })
})
