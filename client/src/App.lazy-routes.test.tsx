// @vitest-environment jsdom
//
// #31: the lazy Analytics and Playground routes render their page once the
// chunk resolves.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import en from '@/i18n/locales/en.json'
import App from './App'

const apiFetchMock = vi.fn(async (url: string) => {
  if (url === '/api/auth/status') {
    return { needsSetup: false, authenticated: true, email: 'user@example.com', hasLocalPassword: true }
  }
  if (url === '/api/premium') return null
  if (url === '/api/update/release') return { disabled: true }
  if (url.startsWith('/api/analytics/summary')) {
    return { totalRequests: 0, successRate: 0, totalInputTokens: 0, totalOutputTokens: 0, avgLatencyMs: 0, estimatedCostSavings: 0 }
  }
  if (url.startsWith('/api/analytics/wrapped')) return { active: false }
  if (url.startsWith('/api/cache/stats')) return { enabled: false }
  if (url.startsWith('/api/analytics/requests')) return { rows: [], total: 0 }
  if (url.startsWith('/api/analytics/error-distribution')) return { byStatus: [], byPlatform: [] }
  if (url.startsWith('/api/analytics/search')) return { totals: { searches: 0 } }
  if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
  if (url === '/api/media') return { models: [] }
  if (url === '/api/search/engines') return []
  if (url === '/api/search/status') return { readyEngines: [], available: false, engines: [] }
  if (url === '/api/conversations') return []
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
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  window.history.pushState({}, '', '/')
})

async function mountAt(path: string) {
  window.history.pushState({}, '', path)
  await act(async () => {
    root.render(<App />)
  })
}

describe('lazy Analytics and Playground routes (#31)', () => {
  it('renders the AnalyticsPage heading at /analytics', async () => {
    await mountAt('/analytics')
    await vi.waitFor(() => {
      const heading = [...container.querySelectorAll('h1')]
        .find(el => el.textContent?.trim() === en.analytics.title)
      expect(heading, 'Analytics page heading').toBeTruthy()
    })
  })

  it('renders the PlaygroundPage at /playground', async () => {
    await mountAt('/playground')
    await vi.waitFor(() => {
      expect(container.textContent).toContain(en.playground.emptyTitle)
    })
  })
})
