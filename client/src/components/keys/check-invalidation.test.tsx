// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { ProviderList } from './provider-list'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

let root: Root
let container: HTMLDivElement
let client: QueryClient
let spy: ReturnType<typeof vi.spyOn>

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
  vi.mocked(apiFetch).mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  spy = vi.spyOn(client, 'invalidateQueries')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks() })

const KEY = {
  id: 1, platform: 'apinex', label: 'APINex key', maskedKey: '***', baseUrl: null,
  enabled: true, status: 'healthy', keyless: false, exportable: true,
  createdAt: '2026-10-01 00:00:00', lastCheckedAt: null, lastHealthError: null,
  modelScopeJson: null, cooldowns: [{ source: 'checkin' }],
}

function mockApi(method = 'GET') {
  vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
    const m = init?.method ?? 'GET'
    if (path === '/api/keys') return [KEY]
    if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
    if (path === '/api/settings/proxy') return { proxyUrl: '', enabled: false, bypassPlatforms: [], active: false }
    if (path === '/api/keys/keyless-available') return { providers: [] }
    if (path === '/api/keys/providers') return []
    if (path === '/api/models') return []
    if (m === method) return { ok: true }
    return []
  })
}

async function flush() {
  await act(async () => {
    for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0))
  })
}

async function mountList() {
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

describe('key check mutations invalidate fallback (#511)', () => {
  it('checkKey invalidates fallback, keys and health', async () => {
    mockApi()
    await mountList()
    const check = container.querySelector<HTMLButtonElement>('button[aria-label="Check now"]')
    expect(check).toBeTruthy()
    await act(async () => { check!.click() })
    await flush()
    const keys = spy.mock.calls.map((c: unknown[]) => (c[0] as { queryKey?: unknown[] } | undefined)?.queryKey?.[0])
    expect(keys).toEqual(expect.arrayContaining(['fallback', 'keys', 'health']))
  })

  it('resumeCheckinKey invalidates fallback, keys and health', async () => {
    mockApi()
    await mountList()
    const resume = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.trim() === 'Resume key')
    expect(resume).toBeTruthy()
    await act(async () => { resume!.click() })
    await flush()
    const keys = spy.mock.calls.map((c: unknown[]) => (c[0] as { queryKey?: unknown[] } | undefined)?.queryKey?.[0])
    expect(keys).toEqual(expect.arrayContaining(['fallback', 'keys', 'health']))
  })
})
