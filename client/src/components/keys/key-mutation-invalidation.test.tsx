// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { ProviderList } from './provider-list'
import { EditModelsDialog } from './edit-models-dialog'
import type { ApiKey } from '../../../../shared/types'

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
  id: 1, platform: 'groq', label: 'Groq key', maskedKey: '***', baseUrl: null,
  enabled: true, status: 'healthy', keyless: false, exportable: true,
  createdAt: '2026-10-01 00:00:00', lastCheckedAt: null, lastHealthError: null,
  modelScopeJson: null, modelScope: null,
}

function mockApi() {
  vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
    if (path === '/api/keys') return [KEY]
    if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
    if (path === '/api/settings/proxy') return { proxyUrl: '', enabled: false, bypassPlatforms: [], active: false }
    if (path === '/api/keys/keyless-available') return { providers: [] }
    if (path === '/api/keys/providers') return []
    if (path === '/api/models') return [
      { platform: 'groq', modelId: 'm1', displayName: 'Model 1', sizeLabel: 'Small', contextWindow: 4096 },
    ]
    if (init?.method === 'PATCH' || init?.method === 'POST' || init?.method === 'DELETE') return { ok: true }
    return []
  })
}

async function flush() {
  await act(async () => { for (let i = 0; i < 6; i++) await new Promise(r => setTimeout(r, 0)) })
}

function invalidatedKeys(): unknown[] {
  return spy.mock.calls.map((c: unknown[]) => (c[0] as { queryKey?: unknown[] } | undefined)?.queryKey?.[0])
}

describe('key mutations refresh every key-dependent query (#609)', () => {
  it('togglePlatform and setKeyEnabled invalidate models, media, embeddings, decision-models and keyless-available', async () => {
    mockApi()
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
    const switches = [...container.querySelectorAll<HTMLElement>('[data-slot="switch"]')]
    expect(switches.length).toBeGreaterThanOrEqual(2)
    await act(async () => { switches[0]!.click() })
    await flush()
    expect(invalidatedKeys()).toEqual(expect.arrayContaining([
      'models', 'embeddings', 'media', 'decision-models', 'keyless-available', 'keys-providers',
    ]))
    spy.mockClear()
    await act(async () => { switches[1]!.click() })
    await flush()
    expect(invalidatedKeys()).toEqual(expect.arrayContaining([
      'models', 'embeddings', 'media', 'decision-models', 'keyless-available', 'keys-providers',
    ]))
  })

  it('EditModelsDialog save invalidates fallback and model queries', async () => {
    mockApi()
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <EditModelsDialog apiKey={KEY as unknown as ApiKey} onOpenChange={() => {}} />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()
    const save = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.trim() === 'Save')
    expect(save).toBeTruthy()
    await act(async () => { save!.click() })
    await flush()
    expect(invalidatedKeys()).toEqual(expect.arrayContaining([
      'fallback', 'models', 'embeddings', 'media', 'decision-models', 'keyless-available',
    ]))
  })
})
