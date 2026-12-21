// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ThemeProvider } from '@/theme'
import { useTheme } from '@/theme-context'
import { I18nProvider, useI18n } from '@/i18n'
import en from '@/i18n/locales/en.json'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes('min-width: 1024px'),
    media: query,
    addEventListener() {},
    removeEventListener() {},
  })) as unknown as typeof window.matchMedia
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
    throw new DOMException('storage denied', 'SecurityError')
  })
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new DOMException('storage denied', 'SecurityError')
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
  localStorage.clear()
  delete document.documentElement.dataset.themeChoice
})

describe('dashboard storage-denied resilience (#168)', () => {
  it('mounts ThemeProvider with the system default', async () => {
    let theme: string | null = null
    function Probe() {
      theme = useTheme().theme
      return <span>{theme}</span>
    }
    await act(async () => root.render(<ThemeProvider><Probe /></ThemeProvider>))
    expect(theme).toBe('system')
    expect(container.textContent).toBe('system')
    expect(document.documentElement.dataset.themeChoice).toBe('system')
  })

  it('mounts I18nProvider using the browser locale default', async () => {
    let locale: string | null = null
    function Probe() {
      const ctx = useI18n()
      locale = ctx.locale
      return <span>{ctx.locale}:{ctx.t('common.remove')}</span>
    }
    await act(async () => root.render(<I18nProvider><Probe /></I18nProvider>))
    expect(locale).toBe('en')
    expect(container.textContent).toBe(`en:${en.common.remove}`)
  })

  it('mounts PlaygroundPage, toggles both rails and keeps system-prompt text', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
    client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
    client.setQueryData(['playground-conversations'], [])
    await act(async () => root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
      </QueryClientProvider>,
    ))

    const hideSidebar = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en.playgroundSessions.hideSidebar}"]`,
    )
    const hideSettings = container.querySelector<HTMLButtonElement>(
      `button[aria-label="${en.playground.hideSettings}"]`,
    )
    expect(hideSidebar, 'sidebar toggle').toBeTruthy()
    expect(hideSettings, 'settings toggle').toBeTruthy()
    const sidebarRail = hideSidebar!.closest('.relative.shrink-0') as HTMLElement | null
    const settingsRail = hideSettings!.closest('.relative.shrink-0') as HTMLElement | null
    expect(sidebarRail?.className).toContain('w-60')
    expect(settingsRail?.className).toContain('w-72')

    await act(async () => { hideSidebar!.click() })
    expect(sidebarRail?.className).toContain('w-11')
    await act(async () => { hideSettings!.click() })
    expect(settingsRail?.className).toContain('w-11')

    const prompt = container.querySelector<HTMLTextAreaElement>('#playground-system-prompt')!
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setter.call(prompt, 'Be concise')
      prompt.dispatchEvent(new Event('input', { bubbles: true }))
    })
    expect(prompt.value).toBe('Be concise')
  })
})
