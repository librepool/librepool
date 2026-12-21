// @vitest-environment jsdom
//
// #377: a failed ['profiles', 'active'] read must not silently fall back to
// an unpinned chain. Both pages show an error + retry instead of the editor,
// do not issue an unpinned /api/fallback read, and recover with writes pinned
// to the loaded profile.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import FallbackPage from './FallbackPage'
import ModelDetailPage from './ModelDetailPage'
import type { FallbackEntry } from '@/lib/routing'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock('@/components/getting-started', () => ({ GettingStarted: () => null }))
vi.mock('@/components/chain-manager', () => ({ ChainManager: () => null }))
vi.mock('@/components/penalty-inspector', () => ({ PenaltyInspector: () => null }))
vi.mock('@/components/reliability-floor-control', () => ({ ReliabilityFloorControl: () => null }))
vi.mock('@/components/provider-moment-control', () => ({ ProviderMomentControl: () => null }))

function entry(modelDbId: number, overrides: Partial<FallbackEntry> = {}): FallbackEntry {
  return {
    modelDbId,
    platform: 'groq',
    modelId: 'llama-x',
    displayName: 'Llama X',
    canonicalId: 'llama-x',
    priority: 1,
    effectivePriority: 1,
    enabled: true,
    keyCount: 1,
    intelligenceRank: 1,
    speedRank: 1,
    sizeLabel: 'Large',
    rpmLimit: null,
    rpdLimit: null,
    monthlyTokenBudget: '0',
    contextWindow: 128_000,
    supportsVision: false,
    supportsTools: true,
    penalty: 0,
    rateLimitHits: 0,
    ...overrides,
  } as FallbackEntry
}

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
  localStorage.setItem('librepool.routingMoreOptions.collapsed', '0')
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
  localStorage.clear()
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function mount(routePath: string, entryPath: string, element: React.ReactNode) {
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={[entryPath]}>
            <Routes><Route path={routePath} element={element} /></Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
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

function chainReadCalls() {
  return apiFetchMock.mock.calls
    .map(([url]) => String(url))
    .filter(url => url === '/api/fallback' || url.startsWith('/api/fallback?'))
}

function fallbackPuts() {
  return apiFetchMock.mock.calls
    .filter(([url, init]) => String(url).startsWith('/api/fallback') && init?.method === 'PUT')
    .map(([url, init]) => ({ url: String(url), body: JSON.parse(String(init!.body)) }))
}

describe('FallbackPage active-profile query error (#377)', () => {
  it('shows the error with retry instead of the chain editor and never issues an unpinned chain read', async () => {
    let activeFailing = true
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/profiles/active') {
        if (activeFailing) throw new Error('active down')
        return { activeProfileId: 7 }
      }
      if (url === '/api/fallback?profile=7' && (!init?.method || init.method === 'GET')) {
        return [entry(101)]
      }
      if (url === '/api/fallback' && (!init?.method || init.method === 'GET')) return []
      if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
      if (url === '/api/fallback/token-usage') return { totalBudget: 0, totalUsed: 0, models: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      if (init?.method === 'PUT') return { success: true }
      return {}
    })
    mount('/models/chat', '/models/chat', <FallbackPage />)
    await flush()

    const alert = alertWith('active down')
    expect(alert, 'active-profile error alert').toBeDefined()
    expect(chainReadCalls()).toEqual([])
    expect(container.textContent).not.toContain('Llama X')
    expect(container.textContent).not.toContain('Disable all')
    expect(container.textContent).not.toContain('Save changes')

    activeFailing = false
    await act(async () => { tryAgain(alert!).click() })
    await flush()

    expect(alertWith('active down')).toBeUndefined()
    expect(chainReadCalls()).toContain('/api/fallback?profile=7')
    expect(chainReadCalls()).not.toContain('/api/fallback')
    expect(container.textContent).toContain('Llama X')

    // Stage and save an edit: the write stays pinned to the loaded chain.
    const disableAll = [...container.querySelectorAll('button')].find(b => b.textContent === 'Disable all')
    expect(disableAll).toBeDefined()
    await act(async () => { disableAll!.click() })
    await flush()
    const save = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save changes')
    expect(save).toBeDefined()
    await act(async () => { save!.click() })
    await flush()
    expect(fallbackPuts().map(p => p.url)).toEqual(['/api/fallback?profile=7'])
  })

  it('still treats a successful activeProfileId: null as unpinned and renders the empty state', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles/active') return { activeProfileId: null }
      if (url === '/api/fallback') return []
      if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
      if (url === '/api/fallback/token-usage') return { totalBudget: 0, totalUsed: 0, models: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      return {}
    })
    mount('/models/chat', '/models/chat', <FallbackPage />)
    await flush()

    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(chainReadCalls()).toEqual(['/api/fallback'])
  })
})

describe('ModelDetailPage active-profile query error (#377)', () => {
  it('blocks the provider view and writes on error, then pins reads and writes to the loaded profile', async () => {
    let activeFailing = true
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/profiles/active') {
        if (activeFailing) throw new Error('active down')
        return { activeProfileId: 1 }
      }
      if (url === '/api/fallback?profile=1' || url === '/api/fallback') {
        return [entry(5)]
      }
      if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
      if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: false, bypassPlatforms: [] }
      if (url === '/api/settings/unify') return { enabled: true, overrides: { merges: [], splits: [] } }
      if (init?.method === 'PUT') return { success: true }
      return {}
    })
    mount('/models/chat/:id', '/models/chat/llama-x', <ModelDetailPage />)
    await flush()

    const alert = alertWith('active down')
    expect(alert, 'active-profile error alert').toBeDefined()
    expect(chainReadCalls()).toEqual([])
    expect(container.textContent).not.toContain('Proxy settings')
    expect(container.querySelector('tbody')).toBeNull()

    activeFailing = false
    await act(async () => { tryAgain(alert!).click() })
    await flush()

    expect(alertWith('active down')).toBeUndefined()
    expect(chainReadCalls()).toEqual(['/api/fallback?profile=1'])
    expect(container.textContent).toContain('Llama X')

    const toggle = container.querySelector<HTMLElement>('tbody [data-slot="switch"]')
    expect(toggle, 'provider on/off switch').not.toBeNull()
    await act(async () => { toggle!.click() })
    await flush()
    expect(fallbackPuts().map(p => p.url)).toEqual(['/api/fallback?profile=1'])
  })
})
