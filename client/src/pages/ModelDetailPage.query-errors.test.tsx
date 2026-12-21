// @vitest-environment jsdom
//
// #376: ModelDetailPage must not turn a failed proxy read into a false
// "Direct" route claim, and must not sort members as Balanced when the routing
// read failed — both secondary reads need an error + retry.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import ModelDetailPage from './ModelDetailPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let client: QueryClient

function row(overrides: Record<string, unknown>) {
  return {
    modelDbId: 5,
    platform: 'groq',
    modelId: 'llama-x',
    displayName: 'Llama X',
    canonicalId: 'llama-x',
    priority: 1,
    enabled: true,
    keyCount: 1,
    intelligenceRank: 1,
    speedRank: 1,
    sizeLabel: 'Large',
    rpmLimit: null,
    rpdLimit: null,
    monthlyTokenBudget: '0',
    contextWindow: 128000,
    supportsVision: false,
    supportsTools: true,
    penalty: 0,
    rateLimitHits: 0,
    ...overrides,
  }
}

const singleRow = [row({})]

const twoRows = [
  row({ modelDbId: 6, platform: 'cerebras', modelId: 'llama-x', displayName: 'Beta', priority: 2 }),
  row({ modelDbId: 5, platform: 'groq', modelId: 'llama-x', displayName: 'Alpha', priority: 1 }),
]

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  apiFetchMock.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function mount() {
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={['/models/chat/llama-x']}>
            <Routes><Route path="/models/chat/:id" element={<ModelDetailPage />} /></Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

function baseApi(overrides: {
  entries?: () => unknown
  routing?: () => unknown
  proxy?: () => unknown
}) {
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/settings/unify') return { enabled: true, overrides: { merges: [], splits: [] } }
    if (url === '/api/profiles/active') return { activeProfileId: 3 }
    if (url === '/api/fallback?profile=3') return overrides.entries ? overrides.entries() : singleRow
    if (url === '/api/fallback/routing') {
      return overrides.routing ? overrides.routing() : { strategy: 'balanced', scores: [] }
    }
    if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
    if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
    if (url === '/api/settings/proxy') {
      return overrides.proxy ? overrides.proxy() : { proxyUrl: '', enabled: false, bypassPlatforms: [] }
    }
    return {}
  })
}

function alertWith(text: string): Element | undefined {
  return [...container.querySelectorAll('[role="alert"]')].find(a => a.textContent?.includes(text))
}

function tryAgain(scope: ParentNode): HTMLButtonElement {
  const button = [...scope.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.includes('Try again'))
  expect(button, 'Try again button').toBeDefined()
  return button!
}

function accordionButton(): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.includes('Proxy settings'))
  expect(button, 'egress accordion button').toBeDefined()
  return button!
}

function memberNames(): string[] {
  return [...container.querySelectorAll('tbody tr')].map(tr => tr.textContent ?? '')
}

describe('ModelDetailPage proxy query errors (#376)', () => {
  it('does not claim Direct when the proxy read fails, shows an error with retry, and recovers', async () => {
    let proxyFailing = true
    baseApi({
      proxy: () => {
        if (proxyFailing) throw new Error('proxy down')
        return { proxyUrl: 'socks5://127.0.0.1:1080', enabled: true, bypassPlatforms: [] }
      },
    })
    mount()
    await flush()

    const summary = accordionButton().textContent ?? ''
    expect(summary).not.toContain('Direct')
    expect(summary).not.toContain('Via proxy')
    expect(summary).toContain('Could not load proxy settings.')

    // Opening the route shows the "Inherit now" hint also avoids claiming Direct.
    await act(async () => { accordionButton().click() })
    await flush()
    expect(container.textContent).not.toContain('Now: Direct')
    expect(container.textContent).toContain('Now: Could not load proxy settings.')

    const alert = alertWith('proxy down')
    expect(alert, 'proxy read error alert').toBeDefined()

    proxyFailing = false
    await act(async () => { tryAgain(alert!).click() })
    await flush()

    expect(alertWith('proxy down')).toBeUndefined()
    expect(accordionButton().textContent).toContain('Via proxy 127.0.0.1:1080')
    expect(container.textContent).toContain('Now: Via proxy 127.0.0.1:1080')
  })

  it('still renders the inherited Direct route when the proxy read resolves disabled', async () => {
    baseApi({})
    mount()
    await flush()

    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(accordionButton().textContent).toContain('Direct connection')
  })
})

describe('ModelDetailPage routing query errors (#376)', () => {
  it('shows an error with retry instead of silently sorting as Balanced, then recovers', async () => {
    let routingFailing = true
    baseApi({
      entries: () => twoRows,
      routing: () => {
        if (routingFailing) throw new Error('routing down')
        return {
          strategy: 'balanced',
          scores: [
            { modelDbId: 5, score: 90, reliability: 0.9, speed: 0.9, intelligence: 0.9, headroom: 1, rateLimit: 1, totalRequests: 10 },
            { modelDbId: 6, score: 10, reliability: 0.5, speed: 0.5, intelligence: 0.5, headroom: 1, rateLimit: 1, totalRequests: 10 },
          ],
        }
      },
    })
    mount()
    await flush()

    const alert = alertWith('routing down')
    expect(alert, 'routing read error alert').toBeDefined()
    // Until routing loads, keep the chain read order rather than pretending it
    // is a Balanced score sort.
    const before = memberNames()
    expect(before[0]).toContain('Beta')
    expect(before[1]).toContain('Alpha')

    routingFailing = false
    await act(async () => { tryAgain(alert!).click() })
    await flush()

    expect(alertWith('routing down')).toBeUndefined()
    const after = memberNames()
    expect(after[0]).toContain('Alpha')
    expect(after[1]).toContain('Beta')
  })

  it('renders Balanced score order when both secondary reads resolve', async () => {
    baseApi({
      entries: () => twoRows,
      routing: () => ({
        strategy: 'balanced',
        scores: [
          { modelDbId: 5, score: 90, reliability: 0.9, speed: 0.9, intelligence: 0.9, headroom: 1, rateLimit: 1, totalRequests: 10 },
          { modelDbId: 6, score: 10, reliability: 0.5, speed: 0.5, intelligence: 0.5, headroom: 1, rateLimit: 1, totalRequests: 10 },
        ],
      }),
      proxy: () => ({ proxyUrl: 'socks5://127.0.0.1:1080', enabled: true, bypassPlatforms: [] }),
    })
    mount()
    await flush()

    expect(container.querySelector('[role="alert"]')).toBeNull()
    const names = memberNames()
    expect(names[0]).toContain('Alpha')
    expect(names[1]).toContain('Beta')
    expect(accordionButton().textContent).toContain('Via proxy 127.0.0.1:1080')
  })
})
