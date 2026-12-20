// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider, useI18n } from '@/i18n'
import { ThemeProvider } from '@/theme'
import { SettingsDialog } from './settings-dialog'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  window.matchMedia = window.matchMedia ?? (() => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} })) as unknown as typeof window.matchMedia
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  vi.unstubAllGlobals()
  container.remove()
  document.body.innerHTML = ''
})

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

async function waitFor(assertion: () => void, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs
  let lastErr: unknown
  while (Date.now() < deadline) {
    await act(async () => { await new Promise(r => setTimeout(r, 10)) })
    try {
      assertion()
      return
    } catch (err) {
      lastErr = err
    }
  }
  throw lastErr
}

function LocaleChanger() {
  const { setLocale } = useI18n()
  return (
    <button type="button" data-testid="switch-locale" onClick={() => setLocale('de')}>
      switch locale
    </button>
  )
}

describe('SettingsDialog compression edits survive locale switches (#282)', () => {
  it('does not refetch or clobber unsaved edits when the locale changes', async () => {
    let compressionGets = 0
    const config = {
      mode: 'standard',
      engines: {
        dedup: { enabled: true },
        lite: { enabled: true },
        'read-lifecycle': { enabled: true },
        toolfilter: { enabled: true },
        jsoncompact: { enabled: true },
        relevance: { enabled: true },
        aging: { enabled: true },
        'hard-budget': { enabled: true },
      },
      autoTriggerEstTokens: null,
      targetTokens: null,
      trustProjectFilters: false,
      prefixFreeze: false,
    }
    const stats = { requests: 0, compressedRequests: 0, estSavedTokens: 0, savingsPercent: 0 }
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/settings/compression')) {
        if (init?.method === 'PUT') return json(config)
        compressionGets += 1
        return json(config)
      }
      if (url.endsWith('/api/compression/stats')) return json(stats)
      return json({}, 200)
    }))

    act(() => root.render(
      <ThemeProvider>
        <I18nProvider initialLocale="en">
          <SettingsDialog open onOpenChange={() => {}} />
          <LocaleChanger />
        </I18nProvider>
      </ThemeProvider>,
    ))

    await waitFor(() => {
      expect(document.querySelector('nav button')).not.toBeNull()
    })
    const toggle = () => document.querySelector<HTMLElement>('[role="switch"][aria-label="Repeated blocks"]')!

    // Open the Compression section, then make an unsaved edit.
    const compressionTab = [...document.querySelectorAll('nav button')]
      .find(button => button.textContent?.includes('Compression')) as HTMLButtonElement
    await act(async () => { compressionTab.click() })
    await waitFor(() => {
      expect(toggle()).not.toBeNull()
      expect(toggle().getAttribute('aria-checked')).toBe('true')
    })
    await act(async () => { toggle().click() })
    expect(toggle().getAttribute('aria-checked')).toBe('false')
    const getsAfterLoad = compressionGets

    // Switch the dashboard language: the dictionary/t function changes, but
    // compression settings must not be refetched or reset.
    const localeButton = document.querySelector<HTMLButtonElement>('[data-testid="switch-locale"]')!
    await act(async () => { localeButton.click() })
    await act(async () => { await new Promise(r => setTimeout(r, 100)) })

    expect(compressionGets).toBe(getsAfterLoad)
    // Re-query the switch using its translated label after the locale change.
    const togglesAfter = [...document.querySelectorAll<HTMLElement>('[role="switch"]')]
      .filter(el => el.getAttribute('aria-label') === 'Repeated blocks' || el.getAttribute('aria-label') === 'Wiederholte Blöcke')
    expect(togglesAfter.length).toBeGreaterThan(0)
    expect(togglesAfter[0].getAttribute('aria-checked')).toBe('false')
  })
})
