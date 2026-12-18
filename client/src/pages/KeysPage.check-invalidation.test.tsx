// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import KeysPage from './KeysPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/components/keys/add-key-dialog', () => ({ AddKeyDialog: () => null }))
vi.mock('@/components/keys/quota-signals-section', () => ({ QuotaSignalsSection: () => null }))
vi.mock('@/components/keys/unified-key-section', () => ({ UnifiedKeySection: () => null }))
vi.mock('@/components/keys/client-profiles-section', () => ({ ClientProfilesSection: () => null }))
vi.mock('@/components/keys/proxy-settings-section', () => ({ ProxySettingsSection: () => null }))
vi.mock('@/components/keys/backups-section', () => ({ BackupsSection: () => null }))
vi.mock('@/components/keys/anthropic-section', () => ({ AnthropicSection: () => null }))
vi.mock('@/components/keys/provider-list', () => ({ ProviderList: () => null }))
vi.mock('@/components/keys/provider-checklist-section', () => ({ ProviderChecklistSection: () => null }))
vi.mock('@/components/keys/export-keys-dialog', () => ({ ExportKeysDialog: () => null }))
vi.mock('@/components/keys/agent-compatibility-section', () => ({ AgentCompatibilitySection: () => null }))

let root: Root
let container: HTMLDivElement
beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
beforeEach(() => {
  vi.mocked(apiFetch).mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.restoreAllMocks() })

it('Check all invalidates fallback, keys and health (#511)', async () => {
  vi.mocked(apiFetch).mockImplementation(async (path: string) => {
    if (path === '/api/keys') {
      return [{ id: 1, platform: 'groq', label: 'k', maskedKey: '***', baseUrl: null, enabled: true, status: 'healthy', keyless: false, modelScopeJson: null }]
    }
    if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
    return { ok: true }
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  const spy = vi.spyOn(client, 'invalidateQueries')
  await act(async () => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={['/keys']}>
            <Routes><Route path="/keys" element={<KeysPage />} /></Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  const btn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.trim() === 'Check all')
  expect(btn).toBeTruthy()
  await act(async () => { btn!.click() })
  for (let i = 0; i < 6; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  const keys = spy.mock.calls.map(c => c[0]?.queryKey?.[0])
  expect(keys).toEqual(expect.arrayContaining(['fallback', 'keys', 'health']))
})
