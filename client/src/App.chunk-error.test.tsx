// @vitest-environment jsdom
//
// #31: a failed lazy route chunk must hit the route error boundary, and its
// "Try again" button must reload the page — React.lazy caches the rejected
// import, so clearing boundary state would just throw the same error again.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import en from '@/i18n/locales/en.json'
import App from './App'

vi.mock('@/pages/AnalyticsPage', () => {
  throw new TypeError('Failed to fetch dynamically imported module: http://localhost/assets/AnalyticsPage-deadbeef.js')
})

const apiFetchMock = vi.fn(async (url: string) => {
  if (url === '/api/auth/status') {
    return { needsSetup: false, authenticated: true, email: 'user@example.com', hasLocalPassword: true }
  }
  if (url === '/api/premium') return null
  if (url === '/api/update/release') return { disabled: true }
  return []
})

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, apiFetch: (url: string, ...args: unknown[]) => apiFetchMock(url, ...args) }
})

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  HTMLElement.prototype.scrollIntoView ??= () => {}
})

beforeEach(() => {
  apiFetchMock.mockClear()
  localStorage.clear()
  window.history.pushState({}, '', '/analytics')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  window.history.pushState({}, '', '/')
  vi.restoreAllMocks()
})

async function mountApp() {
  await act(async () => {
    root.render(<App />)
  })
}

describe('lazy route chunk errors (#31)', () => {
  it('renders the error boundary when a route import is rejected and reloads on Try again', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload },
    })
    try {
      await mountApp()
      await vi.waitFor(() => {
        expect(container.textContent).toContain(en.errors.boundaryTitle)
      })

      const retry = [...container.querySelectorAll('button')]
        .find(button => button.textContent?.includes(en.errors.tryAgain))
      expect(retry, 'Try again button').toBeDefined()
      await act(async () => { retry!.click() })

      expect(reload).toHaveBeenCalledTimes(1)
      expect(container.textContent).toContain(en.errors.boundaryTitle)
      expect(consoleError).toHaveBeenCalled()
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })
})
