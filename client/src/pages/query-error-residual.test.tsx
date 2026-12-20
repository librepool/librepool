// @vitest-environment jsdom
//
// #296: a failed query must show the error and a retry instead of claiming the
// page is empty (or, on Fusion, silently rendering an unsaveable form).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import FallbackPage from './FallbackPage'
import EmbeddingsPage from './EmbeddingsPage'
import FusionPage from './FusionPage'
import AgentsPage from './AgentsPage'
import { MediaModelsView } from '@/components/media-models'
import { ProviderList } from '@/components/keys/provider-list'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))
vi.mock('@/components/getting-started', () => ({ GettingStarted: () => null }))
vi.mock('@/components/chain-manager', () => ({ ChainManager: () => null }))
vi.mock('@/components/penalty-inspector', () => ({ PenaltyInspector: () => null }))
vi.mock('@/components/reliability-floor-control', () => ({ ReliabilityFloorControl: () => null }))
vi.mock('@/components/provider-moment-control', () => ({ ProviderMomentControl: () => null }))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  apiFetchMock.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

async function mount(element: React.ReactNode) {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <MemoryRouter>{element}</MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

async function retry() {
  const button = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
  expect(button).toBeDefined()
  await act(async () => { button!.click() })
  await flush()
}

const fallbackEntry = {
  modelDbId: 1,
  platform: 'groq',
  modelId: 'recovered-model',
  displayName: 'Recovered Model',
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
}

describe('FallbackPage query error (#296)', () => {
  it('shows the failed /api/fallback request instead of the empty state, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles/active') return { activeProfileId: 1 }
      if (url.startsWith('/api/fallback?') || url === '/api/fallback') {
        if (failing) throw new Error('fallback down')
        return [fallbackEntry]
      }
      if (url === '/api/fallback/routing') {
        return { strategy: 'priority', scores: [], keySelectionStrategy: 'auto', exploreEnabled: false }
      }
      if (url === '/api/fallback/token-usage') return { totalBudget: 0, totalUsed: 0, models: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      return {}
    })
    await mount(<FallbackPage />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('fallback down')
    expect(container.textContent).not.toContain('No models configured')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Recovered Model')
  })
})

describe('EmbeddingsPage query error (#296)', () => {
  it('shows the failed /api/embeddings request instead of the empty state, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/embeddings') {
        if (failing) throw new Error('embeddings down')
        return { defaultFamily: '', families: [] }
      }
      if (url === '/api/embeddings/usage') return { families: [] }
      return {}
    })
    await mount(<EmbeddingsPage />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('embeddings down')
    expect(container.textContent).not.toContain('No embedding models yet')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No embedding models yet')
  })
})

describe('ProviderList query error (#296)', () => {
  it('shows the failed /api/keys request instead of claiming there are no provider keys', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/keys') {
        if (failing) throw new Error('keys down')
        return []
      }
      if (url === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
      if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: true, bypassPlatforms: [], active: false }
      return {}
    })
    await mount(<ProviderList onAddKey={() => {}} />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('keys down')
    expect(container.textContent).not.toContain('No provider keys yet')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No provider keys yet')
  })
})

describe('MediaModelsView query error (#296)', () => {
  it('shows the failed /api/media request instead of media/stt empty states, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/media') {
        if (failing) throw new Error('media down')
        return { models: [] }
      }
      if (url.startsWith('/api/media/usage')) {
        return { modality: 'audio', models: [], totalRequestsToday: 0, totalRequestsMonth: 0 }
      }
      return {}
    })
    await mount(<MediaModelsView modality="audio" />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('media down')
    expect(container.textContent).not.toContain('No models yet')
    expect(container.textContent).not.toContain('No speech-to-text models yet')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No models yet')
    expect(container.textContent).toContain('No speech-to-text models yet')
  })
})

describe('FusionPage query error (#296)', () => {
  it('shows the failed /api/settings/fusion request and hides the unsaveable form and save bar', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/fusion') {
        if (failing) throw new Error('fusion down')
        return {
          config: { mode: 'auto', models: [], judge: null, k: 4, strategy: 'synthesize', expose_panel: false },
          maxK: 8,
        }
      }
      if (url === '/api/fallback') return []
      if (url === '/api/settings/unify') return { enabled: true }
      return {}
    })
    await mount(<FusionPage />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('fusion down')
    expect(container.textContent).not.toContain('Panel source')
    expect(container.textContent).not.toContain('Unsaved changes')
    expect([...container.querySelectorAll('button')].some(b => b.textContent === 'Save')).toBe(false)

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Panel source')
  })
})

describe('AgentsPage query error (#296)', () => {
  it('shows the failed /api/settings/api-key request instead of placeholder snippets', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/api-key') {
        if (failing) throw new Error('key fetch failed')
        return { apiKey: 'sk-recovered-key' }
      }
      if (url.startsWith('/api/analytics/by-client')) return []
      return {}
    })
    await mount(<AgentsPage />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('key fetch failed')
    expect(container.textContent).not.toContain('npx librepool setup-claude')
    expect(container.textContent).not.toContain('<unified-key>')
    expect(container.textContent).not.toContain('Current unified key:')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('npx librepool setup-claude')
    expect(container.textContent).toContain('sk-recov')
  })
})
