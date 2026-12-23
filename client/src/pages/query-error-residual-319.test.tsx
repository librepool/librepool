// @vitest-environment jsdom
//
// #319: a failed query must show the error and a retry instead of claiming the
// page/sidebar is empty (or silently shrinking options / vanishing).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { DecisionModelsView } from '@/components/decision-models'
import { DecisionRoutingPopover } from '@/components/decision-routing-popover'
import { ChainManager } from '@/components/chain-manager'
import { BackupsSection } from '@/components/keys/backups-section'
import { ClientProfilesSection } from '@/components/keys/client-profiles-section'
import PlaygroundPage from './PlaygroundPage'
import type { DecisionRoutingStatus } from '@/lib/routing'
import type { DecisionModel } from '@/lib/decision'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getToken: () => null,
}))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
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

async function retry(rootNode: ParentNode = container) {
  const button = [...rootNode.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
  expect(button, 'Try again button').toBeDefined()
  await act(async () => { button!.click() })
  await flush()
}

const decisionModel: DecisionModel = {
  id: 1, platform: 'cloudflare', modelId: '@cf/cloudflare/clef-flash', displayName: 'Clef Flash', priority: 0,
  enabled: true, quotaLabel: '', contextWindow: 24576, keyCount: 1, healthyKeyCount: 1, decisionsThisMonth: 0,
}

describe('DecisionModelsView query error (#319)', () => {
  it('shows the failed /api/decisions/models read instead of the empty state, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/decisions/models') {
        if (failing) throw new Error('decisions down')
        return []
      }
      return {}
    })
    await mount(<DecisionModelsView />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('decisions down')
    expect(container.textContent).not.toContain('No decision models yet')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No decision models yet')
  })

  it('keeps cached decision models when a background refetch fails', async () => {
    let failing = false
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/decisions/models') {
        if (failing) throw new Error('poll failed')
        return [decisionModel]
      }
      return {}
    })
    await mount(<DecisionModelsView />)
    expect(container.textContent).toContain('Clef Flash')

    failing = true
    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: ['decision-models'] })
    })
    await flush()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Clef Flash')
  })
})

describe('Playground conversation sidebar query error (#319)', () => {
  it('shows the failed /api/conversations read instead of no saved conversations, then recovers', async () => {
    localStorage.setItem('playground.sidebarOpen', 'true')
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/conversations') {
        if (failing) throw new Error('conversations down')
        return []
      }
      if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
      if (url === '/api/media') return { models: [] }
      if (url === '/api/search/engines') return []
      if (url === '/api/search/status') {
        return { status: 'needs_configuration', engines: [], missing_from_catalog: [], catalog: {} }
      }
      if (url === '/api/fallback') return []
      if (url === '/api/profiles') return []
      return {}
    })
    await mount(<PlaygroundPage />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('conversations down')
    expect(container.textContent).not.toContain('No saved conversations yet.')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No saved conversations yet.')
  })
})

describe('DecisionRoutingPopover query error (#319)', () => {
  it('shows the failed decision-model read and retry instead of only Auto, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/decisions/models') {
        if (failing) throw new Error('decision models down')
        return [decisionModel]
      }
      return {}
    })
    const status: DecisionRoutingStatus = {
      model: 'auto', minProbability: 0.5, ready: true, hasModels: true, keyPlatforms: ['cloudflare'],
      counts: { smartest: 0, fastest: 0, balanced: 0, reliable: 0 }, fallbacks: {},
    }
    await mount(<DecisionRoutingPopover status={status} onSave={() => {}} saving={false} />)
    const adjust = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Adjust'))!
    await act(async () => { adjust.click() })
    await flush()

    expect(document.body.textContent).toContain('decision models down')
    expect(document.body.querySelector('select')).toBeNull()
    expect(document.body.textContent).not.toContain('Auto (first available)')

    failing = false
    await retry(document.body)
    expect(document.body.textContent).not.toContain('decision models down')
    const select = document.body.querySelector('select')!
    expect(select.getAttribute('aria-label')).toBe('Decision model')
    expect([...select.options].map(o => o.textContent)).toContain('Clef Flash')
  })
})

describe('ChainManager query error (#319)', () => {
  it('renders the profiles error with retry instead of vanishing, then recovers', async () => {
    localStorage.setItem('librepool.chainManager.collapsed', '0')
    let failing = true
    const chain = {
      id: 2, name: 'custom', emoji: '', color: '', type: 'custom', is_favorite: 0, sort_order: 0,
      auto_sort: null, layout_config: null, auto_include_new_models: 1,
      include_keywords: null, exclude_keywords: null, created_at: '',
    }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles') {
        if (failing) throw new Error('profiles down')
        return [chain]
      }
      if (url === '/api/profiles/active') return { activeProfileId: 2 }
      return {}
    })
    await mount(<ChainManager />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('profiles down')
    expect(container.textContent).toContain('Fallback chains')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('custom')
  })

  it('keeps the collapse toggle and collapsed state when profiles fail to load', async () => {
    localStorage.setItem('librepool.chainManager.collapsed', '0')
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles') throw new Error('profiles down')
      if (url === '/api/profiles/active') return { activeProfileId: 2 }
      return {}
    })
    await mount(<ChainManager />)

    const toggle = container.querySelector('button[aria-expanded]')
    expect(toggle).not.toBeNull()
    expect(toggle!.getAttribute('aria-expanded')).toBe('true')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('profiles down')

    await act(async () => { (toggle as HTMLButtonElement).click() })
    await flush()
    expect(container.querySelector('button[aria-expanded]')!.getAttribute('aria-expanded')).toBe('false')
    expect(container.querySelector('[role="alert"]')).toBeNull()
  })
})

describe('BackupsSection tables query error (#319)', () => {
  it('shows the tables error with retry and disables the table-scoped submit', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/backups/tables') {
        if (failing) throw new Error('tables down')
        return { tables: ['models', 'keys'] }
      }
      if (url === '/api/backups/schedule') {
        return { schedule: { enabled: false, time: '03:00', intervalDays: 1, backupPath: '' } }
      }
      if (url === '/api/backups' && init?.method === 'POST') return {}
      if (url.startsWith('/api/backups?')) return { items: [], total: 0 }
      return {}
    })
    await mount(<BackupsSection />)
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click() })
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('tables down')
    const selectedButton = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.includes('Back up selected')) as HTMLButtonElement
    expect(selectedButton).toBeDefined()
    expect(selectedButton.disabled).toBe(true)
    expect(apiFetchMock.mock.calls.some(([url, init]) => url === '/api/backups' && (init as RequestInit | undefined)?.method === 'POST')).toBe(false)

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('models')
    expect(container.textContent).toContain('keys')
  })

  it('disables the table-scoped submit while the tables read is loading', async () => {
    let hang = false
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/backups/tables') {
        if (hang) return new Promise(() => {})
        return { tables: ['models', 'keys'] }
      }
      if (url === '/api/backups/schedule') {
        return { schedule: { enabled: false, time: '03:00', intervalDays: 1, backupPath: '' } }
      }
      if (url.startsWith('/api/backups?')) return { items: [], total: 0 }
      return {}
    })
    await mount(<BackupsSection />)
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click() })
    await flush()

    // Select a table first so selected.size > 0; only the tablesPending guard
    // can then be what disables the button when the read goes pending again.
    const chip = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.trim() === 'models') as HTMLButtonElement
    expect(chip).toBeDefined()
    await act(async () => { chip.click() })
    await flush()
    const selectedButton = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.includes('Back up selected')) as HTMLButtonElement
    expect(selectedButton.disabled).toBe(false)

    hang = true
    await act(async () => {
      void queryClient.resetQueries({ queryKey: ['backup-tables'] })
    })
    await flush()

    const pendingButton = [...container.querySelectorAll('button')]
      .find(b => b.textContent?.includes('Back up selected')) as HTMLButtonElement
    expect(pendingButton).toBeDefined()
    expect(pendingButton.disabled).toBe(true)
  })
})

describe('ClientProfilesSection query error (#319)', () => {
  it('shows the failed /api/client-profiles read instead of no profiles, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/client-profiles') {
        if (failing) throw new Error('client profiles down')
        return []
      }
      return {}
    })
    await mount(<ClientProfilesSection />)
    const header = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
    await act(async () => { header.click() })
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('client profiles down')
    expect(container.textContent).not.toContain('No client profiles yet.')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No client profiles yet.')
  })
})
