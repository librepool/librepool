// @vitest-environment jsdom
// #452: every custom endpoint group shares platform 'custom', so the per-group
// "Route via proxy" checkbox toggled one platform-wide entry and flipped every
// custom endpoint at once. A named group must toggle only its own endpoint(s).
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { ProviderList } from './provider-list'
import type { ApiKey } from '../../../../shared/types'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

const apiKey = (over: Partial<ApiKey>): ApiKey => ({
  id: 1, platform: 'custom', label: 'Custom', maskedKey: 'cust…0000', baseUrl: null,
  status: 'healthy', enabled: true, keyless: false, exportable: true,
  createdAt: '2026-10-01 00:00:00', lastCheckedAt: null, lastHealthError: null,
  groupLabel: null, ...over,
})

// Two named groups, one base URL each — the repro's "Work" and "Home".
const keys: ApiKey[] = [
  apiKey({ id: 1, platform: 'custom', label: 'Work relay', maskedKey: 'work…0001', baseUrl: 'https://work.example/v1', groupLabel: 'Work' }),
  apiKey({ id: 2, platform: 'custom', label: 'Home relay', maskedKey: 'home…0002', baseUrl: 'https://home.example/v1', groupLabel: 'Home' }),
  apiKey({ id: 3, platform: 'custom', label: 'Loose relay', maskedKey: 'loose…0003', baseUrl: 'https://loose.example/v1', groupLabel: null }),
]

let root: Root
let container: HTMLDivElement
let client: QueryClient
let bypassPlatforms: string[]

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })

beforeEach(() => {
  bypassPlatforms = []
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.mocked(apiFetch).mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/keys') return keys
    if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
    if (path === '/api/settings/proxy') {
      if (init?.method === 'PUT') {
        const body = JSON.parse(String((init as RequestInit & { body?: string }).body)) as { bypassPlatforms: string[] }
        bypassPlatforms = body.bypassPlatforms
        return { proxyUrl: 'http://proxy:8080', enabled: true, bypassPlatforms, active: false }
      }
      return { proxyUrl: 'http://proxy:8080', enabled: true, bypassPlatforms, active: false }
    }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
  vi.restoreAllMocks()
})

async function flush() {
  for (let i = 0; i < 4; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function mount() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <ProviderList onAddKey={() => {}} />
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

async function openGroupMenu(groupLabel: string) {
  // Each group header carries its own three-dot trigger.
  const triggers = [...container.querySelectorAll<HTMLButtonElement>('button[aria-label="Provider actions"]')]
  const header = [...container.querySelectorAll('h3')].find(el => el.textContent === groupLabel)
  expect(header, groupLabel).toBeTruthy()
  const row = header!.closest('div.flex.items-center')!
  const trigger = [...row.querySelectorAll<HTMLButtonElement>('button[aria-label="Provider actions"]')][0]
  expect(trigger, groupLabel).toBeTruthy()
  expect(triggers.length).toBeGreaterThanOrEqual(3)
  // A menu left open from a previous step would swallow this trigger click as
  // a toggle-to-close.
  if (document.querySelector('[role="menu"]')) {
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })) })
    await flush()
  }
  await act(async () => { trigger.click() })
  await flush()
}

/** The per-group "Route via proxy" checkbox item of the open menu. */
function routeViaProxy(): HTMLElement | undefined {
  return [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"]')]
    .find(el => el.textContent?.includes('Route via proxy'))
}

function savedBypass(): string[] | null {
  const calls = vi.mocked(apiFetch).mock.calls
    .filter(([path, init]) => path === '/api/settings/proxy' && (init as RequestInit | undefined)?.method === 'PUT')
  if (calls.length === 0) return null
  return JSON.parse(String((calls[calls.length - 1][1] as RequestInit & { body?: string }).body)).bypassPlatforms as string[]
}

describe('ProviderList custom endpoint "Route via proxy" (#452)', () => {
  // The default (unnamed) Custom group keeps the platform-wide 'custom' entry:
  // toggling it must write ['custom'] and leave the named groups' scoped
  // entries untouched.
  it('the default unnamed Custom group toggles the platform-wide entry', async () => {
    bypassPlatforms = ['custom:https://work.example/v1']
    await mount()

    await openGroupMenu('Custom (OpenAI-compatible)')
    const platformWide = routeViaProxy()!
    expect(platformWide.getAttribute('aria-checked')).toBe('true')
    await act(async () => { platformWide.click() })
    await flush()

    expect([...savedBypass()!].sort()).toEqual(['custom', 'custom:https://work.example/v1'])

    // Back to routed: only the platform-wide entry goes, the named scope stays.
    await openGroupMenu('Custom (OpenAI-compatible)')
    await act(async () => { routeViaProxy()!.click() })
    await flush()
    expect(savedBypass()).toEqual(['custom:https://work.example/v1'])
  }, 15_000)

  it('toggling one group toggles only its own endpoint scope', async () => {
    await mount()
    expect(bypassPlatforms).toEqual([])

    // Turn "Route via proxy" OFF for Work — the entry added must be scoped to
    // Work's endpoint only, so Home's checkbox cannot read as bypassed too.
    await openGroupMenu('Work')
    const work = routeViaProxy()!
    expect(work.getAttribute('aria-checked')).toBe('true')
    await act(async () => { work.click() })
    await flush()

    expect(savedBypass()).toEqual(['custom:https://work.example/v1'])
    expect(savedBypass()).not.toContain('custom')

    // Work now reads bypassed, Home still routes via proxy.
    expect(routeViaProxy()?.getAttribute('aria-checked')).toBe('false')

    // Route Work back: only the scoped entry goes, and nothing else is added.
    await act(async () => { routeViaProxy()!.click() })
    await flush()
    expect(savedBypass()).toEqual([])
  }, 15_000)

  it('a platform-wide custom entry marks every named custom group bypassed', async () => {
    bypassPlatforms = ['custom']
    await mount()

    await openGroupMenu('Work')
    expect(routeViaProxy()?.getAttribute('aria-checked')).toBe('false')
  }, 15_000)

  it('a saved scoped entry is removed again without touching the other group', async () => {
    bypassPlatforms = ['custom:https://work.example/v1']
    await mount()

    await openGroupMenu('Work')
    expect(routeViaProxy()?.getAttribute('aria-checked')).toBe('false')
    await act(async () => { routeViaProxy()!.click() })
    await flush()

    // Route Work back through the proxy: the saved scoped entry goes, nothing
    // else is added.
    expect(savedBypass()).toEqual([])
  }, 15_000)
})