// @vitest-environment jsdom
//
// #291: a failed request-detail fetch must show an error with retry inside the
// dialog rather than skeleton-spinning forever.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import AnalyticsPage from './AnalyticsPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let failing: boolean

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  failing = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/analytics/requests/42') {
      if (failing) throw new Error('detail down')
      return {
        createdAt: '2026-12-20 12:00:00', status: 'success', platform: 'groq', modelId: 'llama-x',
        requestedModel: null, inputTokens: 10, outputTokens: 5, latencyMs: 12,
        ttfbMs: null, clientIp: '127.0.0.1', clientUserAgent: 'test', error: null, attempts: [],
      }
    }
    if (url.startsWith('/api/analytics/requests')) {
      return {
        total: 1,
        rows: [{
          id: 42, platform: 'groq', modelId: 'llama-x', requestedModel: null, requestType: 'chat',
          status: 'success', inputTokens: 10, outputTokens: 5, latencyMs: 12, error: null,
          clientIp: '127.0.0.1', clientUserAgent: 'test', createdAt: '2026-12-20 12:00:00',
          keyLabel: null, attemptCount: 1,
        }],
      }
    }
    if (url.startsWith('/api/analytics/summary')) {
      return { totalRequests: 1, successRate: 100, totalInputTokens: 10, totalOutputTokens: 5, avgLatencyMs: 12, estimatedCostSavings: 0 }
    }
    if (url.startsWith('/api/analytics/wrapped')) return { active: false }
    if (url.startsWith('/api/cache/stats')) return { enabled: false }
    if (url.startsWith('/api/analytics/search')) return { totals: { searches: 0 } }
    if (url.startsWith('/api/analytics/error-distribution')) return { byStatus: [], byPlatform: [] }
    return []
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

describe('AnalyticsPage request detail error (#291)', () => {
  it('shows the error and a retry in the dialog, then renders the detail on retry', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <MemoryRouter><AnalyticsPage /></MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()

    const row = [...document.querySelectorAll('tbody tr')].find(tr => tr.textContent?.includes('llama-x'))
    expect(row).toBeDefined()
    await act(async () => { row!.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
    await flush()

    const alert = document.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('detail down')
    expect(document.body.textContent).toContain('Request #42')

    failing = false
    const retry = [...document.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    await flush()

    expect(document.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('127.0.0.1')
  })
})
