// @vitest-environment jsdom
//
// #341: the remaining dashboard surfaces must show a failed read with a retry
// instead of a false empty/off/default state.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import { ProviderMomentControl } from '@/components/provider-moment-control'
import PlaygroundPage from './PlaygroundPage'
import FallbackPage from './FallbackPage'
import AnalyticsPage from './AnalyticsPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getToken: () => null,
}))
vi.mock('@/components/getting-started', () => ({ GettingStarted: () => null }))
vi.mock('@/components/chain-manager', () => ({ ChainManager: () => null }))
vi.mock('@/components/penalty-inspector', () => ({ PenaltyInspector: () => null }))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: true, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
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
  document.body.innerHTML = ''
  localStorage.clear()
})

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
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

async function retryButton(rootNode: ParentNode = container) {
  const button = [...rootNode.querySelectorAll('button')].find(b => b.textContent?.includes(en.errors.tryAgain))
  expect(button, 'Try again button').toBeDefined()
  await act(async () => { button!.click() })
  await flush()
}

function alerts(rootNode: ParentNode = container): string {
  return [...rootNode.querySelectorAll('[role="alert"]')].map(a => a.textContent ?? '').join(' ')
}

describe('ProviderMomentControl query states (#341)', () => {
  it('does not render the toggle off while the settings read is still loading', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/provider-moment-attribution') return new Promise(() => {})
      return {}
    })
    await mount(<ProviderMomentControl />)
    expect(container.querySelector('input[type="checkbox"]')).toBeNull()
    expect(container.textContent).toContain(en.common.loading)
  })

  it('shows the failed read instead of claiming the setting is off, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/provider-moment-attribution') {
        if (failing) throw new Error('attribution down')
        return { enabled: true }
      }
      return {}
    })
    await mount(<ProviderMomentControl />)
    expect(alerts()).toContain('attribution down')
    expect(container.querySelector('input[type="checkbox"]')).toBeNull()

    failing = false
    await retryButton()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(true)
  })

  it('still shows a genuine disabled state when the read succeeds with false', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/provider-moment-attribution') return { enabled: false }
      return {}
    })
    await mount(<ProviderMomentControl />)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    const checkbox = container.querySelector('input[type="checkbox"]') as HTMLInputElement
    expect(checkbox).not.toBeNull()
    expect(checkbox.checked).toBe(false)
  })
})

describe('Playground query states (#341)', () => {
  const failures = { fallback: false, profiles: false, media: false }
  const fallbackRow = {
    modelDbId: 1,
    priority: 1,
    enabled: true,
    platform: 'groq',
    modelId: 'llama-70b',
    canonicalId: 'llama-70b',
    displayName: 'Recovered Llama',
    sizeLabel: 'Large',
    intelligenceRank: 1,
    supportsVision: false,
    keyCount: 1,
  }
  const chain = {
    id: 5, name: 'Work Chain', emoji: '', color: '', type: 'custom', is_favorite: 0, sort_order: 0,
    auto_sort: null, layout_config: null, auto_include_new_models: 1,
    include_keywords: null, exclude_keywords: null, created_at: '',
  }

  beforeEach(() => {
    failures.fallback = false
    failures.profiles = false
    failures.media = false
  })

  function mockPlayground() {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/conversations') return []
      if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
      if (url === '/api/media') {
        if (failures.media) throw new Error('media down')
        return { models: [] }
      }
      if (url === '/api/search/engines') return []
      if (url === '/api/search/status') {
        return { status: 'needs_configuration', engines: [], missing_from_catalog: [], catalog: {} }
      }
      if (url === '/api/fallback') {
        if (failures.fallback) throw new Error('fallback down')
        return []
      }
      if (url === '/api/profiles') {
        if (failures.profiles) throw new Error('profiles down')
        return []
      }
      return {}
    })
  }

  async function openModelPicker() {
    const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.selectModel}"]`)
    expect(trigger, 'model picker trigger').not.toBeNull()
    await act(async () => { trigger!.click() })
    await flush()
  }

  it('shows the failed /api/fallback read instead of claiming no models, then recovers', async () => {
    failures.fallback = true
    mockPlayground()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/fallback') {
        if (failures.fallback) throw new Error('fallback down')
        return []
      }
      if (url === '/api/media') return { models: [] }
      if (url === '/api/profiles') return []
      if (url === '/api/conversations') return []
      if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
      if (url === '/api/search/engines') return []
      if (url === '/api/search/status') {
        return { status: 'needs_configuration', engines: [], missing_from_catalog: [], catalog: {} }
      }
      return {}
    })
    await mount(<PlaygroundPage />)
    expect(alerts()).toContain('fallback down')
    await openModelPicker()
    expect(document.body.textContent).not.toContain(en.playground.noModels)

    failures.fallback = false
    await retryButton()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    if (!document.body.textContent?.includes(en.playground.noModels)) await openModelPicker()
    expect(document.body.textContent).toContain(en.playground.noModels)
  })

  it('shows the failed /api/profiles read instead of an empty chain list, then recovers', async () => {
    failures.profiles = true
    mockPlayground()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles') {
        if (failures.profiles) throw new Error('profiles down')
        return [chain]
      }
      if (url === '/api/fallback') return [fallbackRow]
      if (url === '/api/media') return { models: [] }
      if (url === '/api/conversations') return []
      if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
      if (url === '/api/search/engines') return []
      if (url === '/api/search/status') {
        return { status: 'needs_configuration', engines: [], missing_from_catalog: [], catalog: {} }
      }
      return {}
    })
    await mount(<PlaygroundPage />)
    expect(alerts()).toContain('profiles down')
    await openModelPicker()
    expect(document.body.textContent).not.toContain('Work Chain')

    failures.profiles = false
    await retryButton()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    if (!document.body.textContent?.includes('Work Chain')) await openModelPicker()
    expect(document.body.textContent).toContain('Work Chain')
  })

  it('shows the failed /api/media read instead of claiming dictation is unavailable, then recovers', async () => {
    failures.media = true
    mockPlayground()
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/media') {
        if (failures.media) throw new Error('media down')
        return { models: [{ id: 1, platform: 'groq', modelId: 'whisper', displayName: 'Whisper', modality: 'transcription', enabled: true, keyCount: 1 }] }
      }
      if (url === '/api/fallback') return []
      if (url === '/api/profiles') return []
      if (url === '/api/conversations') return []
      if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
      if (url === '/api/search/engines') return []
      if (url === '/api/search/status') {
        return { status: 'needs_configuration', engines: [], missing_from_catalog: [], catalog: {} }
      }
      return {}
    })
    await mount(<PlaygroundPage />)
    expect(alerts()).toContain('media down')
    expect(container.textContent).not.toContain(en.playground.dictationUnavailable)

    failures.media = false
    await retryButton()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).not.toContain(en.playground.dictationUnavailable)
    expect(container.querySelector(`button[aria-label="${en.playground.dictationModel}"]`)).not.toBeNull()
  })

  it('keeps genuine empty states after successful empty reads', async () => {
    mockPlayground()
    await mount(<PlaygroundPage />)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain(en.playground.dictationUnavailable)
    await openModelPicker()
    expect(document.body.textContent).toContain(en.playground.noModels)
  })
})

describe('FallbackPage routing query states (#341)', () => {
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

  function mockFallback(routing: () => Promise<unknown>) {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles/active') return { activeProfileId: 1 }
      if (url.startsWith('/api/fallback?') || url === '/api/fallback') return [fallbackEntry]
      if (url === '/api/fallback/routing') return routing()
      if (url === '/api/fallback/token-usage') return { totalBudget: 0, totalUsed: 0, models: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      if (url === '/api/settings/min-reliability-floor') return { floor: null }
      if (url === '/api/settings/provider-moment-attribution') return { enabled: false }
      return {}
    })
  }

  it('shows the failed routing read instead of a selected Balanced/default state, then recovers', async () => {
    localStorage.setItem('librepool.routingMoreOptions.collapsed', '0')
    let failing = true
    mockFallback(async () => {
      if (failing) throw new Error('routing down')
      return { strategy: 'priority', scores: [], keySelectionStrategy: 'auto', exploreEnabled: false }
    })
    await mount(<FallbackPage />)
    expect(alerts()).toContain('routing down')
    expect(container.textContent).not.toContain('Balanced')
    expect(container.querySelector('select')).toBeNull()

    failing = false
    await retryButton()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Manual')
    const keySelect = [...container.querySelectorAll('select')].find(s => s.querySelector('option[value="round-robin"]'))
    expect(keySelect).not.toBeNull()
    expect((keySelect as HTMLSelectElement).disabled).toBe(false)
  })

  it('indicates loading while the routing read is pending, with controls still disabled', async () => {
    localStorage.setItem('librepool.routingMoreOptions.collapsed', '0')
    let resolveRouting!: (value: unknown) => void
    mockFallback(() => new Promise(resolve => { resolveRouting = resolve }))
    await mount(<FallbackPage />)
    expect(alerts()).not.toContain('routing down')
    expect(container.textContent).toContain(en.common.loading)
    const keySelect = [...container.querySelectorAll('select')].find(s => s.querySelector('option[value="round-robin"]'))
    expect(keySelect).not.toBeNull()
    expect((keySelect as HTMLSelectElement).disabled).toBe(true)

    await act(async () => {
      resolveRouting({ strategy: 'balanced', scores: [], keySelectionStrategy: 'auto', exploreEnabled: false })
    })
    await flush()
    expect(container.textContent).not.toContain(en.common.loading)
    expect((keySelect as HTMLSelectElement).disabled).toBe(false)
  })
})

describe('AnalyticsPage cache stats query states (#341)', () => {
  it('shows the failed cache stats read instead of hiding the card like a disabled cache, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/analytics/summary')) {
        return { totalRequests: 12, successRate: 90, totalInputTokens: 0, totalOutputTokens: 0, avgLatencyMs: 100, estimatedCostSavings: 1 }
      }
      if (url.startsWith('/api/analytics/wrapped')) return { active: false }
      if (url.startsWith('/api/cache/stats')) {
        if (failing) throw new Error('cache down')
        return { enabled: true, hitRate: 0.5, savedTokens: 1200, lookupHits: 4, lookupMisses: 4, estimatedRequestsSaved: 3 }
      }
      if (url.startsWith('/api/analytics/requests')) return { rows: [], total: 0 }
      if (url.startsWith('/api/analytics/error-distribution')) return { byStatus: [], byPlatform: [] }
      if (url.startsWith('/api/analytics/search')) return { totals: { searches: 0 } }
      return []
    })
    await mount(<AnalyticsPage />)
    expect(alerts()).toContain('cache down')
    expect(container.textContent).not.toContain(en.analytics.cacheHitRate)

    failing = false
    await retryButton()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain(en.analytics.cacheHitRate)
    expect(container.textContent).toContain('50%')
  })

  it('still omits the cache card without an error when the cache is genuinely disabled', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url.startsWith('/api/analytics/summary')) {
        return { totalRequests: 0, successRate: 0, totalInputTokens: 0, totalOutputTokens: 0, avgLatencyMs: 0, estimatedCostSavings: 0 }
      }
      if (url.startsWith('/api/analytics/wrapped')) return { active: false }
      if (url.startsWith('/api/cache/stats')) return { enabled: false }
      if (url.startsWith('/api/analytics/requests')) return { rows: [], total: 0 }
      if (url.startsWith('/api/analytics/error-distribution')) return { byStatus: [], byPlatform: [] }
      if (url.startsWith('/api/analytics/search')) return { totals: { searches: 0 } }
      return []
    })
    await mount(<AnalyticsPage />)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).not.toContain(en.analytics.cacheHitRate)
  })
})
