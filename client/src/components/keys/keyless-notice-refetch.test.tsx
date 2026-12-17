// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { AddKeyForm } from './add-key-form'
import { KeylessNotice } from './keyless-notice'
import { ProviderList } from './provider-list'
import { invalidateKeyQueries } from '@/lib/keys'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  vi.mocked(apiFetch).mockReset()
  client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

// #385: ['keyless-available'] drives the no-key notice, but only the notice's
// own mutations ever invalidated it — an Add key or a delete left the notice
// showing yesterday's count until a reload. Every key mutation must refresh it.
describe('key mutations refresh the no-key notice (#385)', () => {
  const UNLICENSED = {
    hasKey: false,
    maskedKey: null,
    license: null,
    catalog: { baseUrl: '', appliedVersion: null, appliedTier: null, lastSyncMs: null, lastError: null },
    siteUrl: 'https://librepool.com',
  }

  beforeEach(() => {
    vi.mocked(apiFetch).mockReset().mockResolvedValue(UNLICENSED)
  })

  it('adds a key through the form and refetches the keyless list', async () => {
    const testClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })

    // Mock the API for this specific test BEFORE rendering
    vi.mocked(apiFetch).mockImplementation(async (path: string, _init?: RequestInit) => {
      const url = new URL(path, 'http://localhost')
      const pathname = url.pathname
      if (pathname === '/api/keys/keyless-available') {
        return { providers: [{ platform: 'kilo', name: 'Kilo' }] }
      }
      if (pathname === '/api/keys' && (!_init || _init.method === 'GET')) {
        return []
      }
      if (_init?.method === 'POST') return { id: 1 }
      return []
    })

    await act(async () => {
      root.render(
        <QueryClientProvider client={testClient}>
          <I18nProvider initialLocale="en">
            <KeylessNotice />
            <AddKeyForm onSuccess={() => {}} initialPlatform="groq" />
          </I18nProvider>
        </QueryClientProvider>,
      )
      await new Promise(r => setTimeout(r, 0))
    })

    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keyInput, 'gsk_form_key')
      keyInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Platform"]')!
    await act(async () => trigger.click())
    const groq = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.trim() === 'Groq')!
    await act(async () => { groq.click() })
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 20))
    })
    const paths = vi.mocked(apiFetch).mock.calls.map(([path]) => path)
    expect(paths).toContain('/api/keys/keyless-available')
  })

  // Deleting the last key of a no-key provider is the case where the notice
  // must APPEAR (not just shrink), so the delete path needs its own pin.
  it('deleting the last key of a no-key provider refetches the keyless list and hides the notice', async () => {
    let fetchCount = 0
    vi.mocked(apiFetch).mockImplementation(async (path: string, _init?: RequestInit) => {
      if (path === '/api/keys/keyless-available') {
        fetchCount++
        // First call returns the provider, second call (after invalidation) returns empty
        if (fetchCount === 1) {
          return { providers: [{ platform: 'kilo', name: 'Kilo' }] }
        } else {
          return { providers: [] }
        }
      }
      if (path === '/api/keys') {
        return [
          { id: 1, platform: 'custom', label: 'Kilo', maskedKey: '***', baseUrl: 'http://localhost:8686/v1', enabled: true, status: 'healthy', keyless: false, modelScopeJson: null },
        ]
      }
      if (path.startsWith('/api/keys/')) {
        return { success: true }
      }
      return { providers: [], keys: [], quotaStates: [] }
    })
    client.setQueryData(['keyless-available'], { providers: [{ platform: 'kilo', name: 'Kilo' }] })

    const node = (
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <KeylessNotice />
          <ProviderList onAddKey={() => {}} />
        </I18nProvider>
      </QueryClientProvider>
    )
    await act(async () => {
      root.render(<>{node as ReactNode}</>)
      await new Promise(r => setTimeout(r, 50))
    })

    // Notice initially shows the provider
    expect(container.textContent).toContain('No-key providers available (1)')

    // Simulate the delete mutation completing and calling invalidateKeyQueries
    invalidateKeyQueries(client)
    await act(async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)) })

    // The keyless endpoint was re-fetched after the invalidation
    expect(fetchCount).toBeGreaterThan(1)
    // Notice should be empty now
    expect(container.textContent).not.toContain('No-key providers available')
  })

  it('bulk-deleting the last key of a no-key provider refetches the keyless list (#485)', async () => {
    let keylessFetches = 0
    let deleted = false
    vi.mocked(apiFetch).mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/keys/keyless-available') {
        keylessFetches++
        return { providers: deleted ? [] : [{ platform: 'kilo', name: 'Kilo' }] }
      }
      if (path === '/api/keys') {
        return deleted ? [] : [
          { id: 1, platform: 'kilo', label: 'Kilo key', maskedKey: '***', baseUrl: null, enabled: true, status: 'healthy', keyless: false, exportable: true, createdAt: '2026-10-01 00:00:00', lastCheckedAt: null, lastHealthError: null, modelScopeJson: null },
        ]
      }
      if (path === '/api/keys/1' && init?.method === 'DELETE') {
        deleted = true
        return { success: true }
      }
      if (path === '/api/health') return { platforms: [], keys: [], quotaStates: [] }
      if (path === '/api/settings/proxy') return { proxyUrl: '', enabled: false, bypassPlatforms: [], active: false }
      if (path === '/api/keys/providers') return []
      if (path === '/api/models') return []
      if (path.startsWith('/api/keys/')) return {}
      return { providers: [], keys: [], quotaStates: [] }
    })
    client.setQueryData(['keyless-available'], { providers: [{ platform: 'kilo', name: 'Kilo' }] })

    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <KeylessNotice />
            <ProviderList onAddKey={() => {}} />
          </I18nProvider>
        </QueryClientProvider>,
      )
      await new Promise(r => setTimeout(r, 50))
    })
    await act(async () => { for (let i = 0; i < 4; i++) await new Promise(r => setTimeout(r, 0)) })
    expect(container.textContent).toContain('No-key providers available (1)')

    const checkbox = container.querySelector<HTMLInputElement>('input[type="checkbox"][aria-label="Select this key"]')
    expect(checkbox).toBeTruthy()
    expect(container.textContent).toContain('Kilo key')
    await act(async () => { checkbox!.click() })
    await act(async () => { for (let i = 0; i < 2; i++) await new Promise(r => setTimeout(r, 0)) })
    const deleteAll = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.trim() === 'Delete all')
    expect(deleteAll).toBeTruthy()
    await act(async () => { deleteAll!.click() })
    const confirm = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.trim() === 'Delete 1?')!
    await act(async () => {
      confirm.click()
      await new Promise(r => setTimeout(r, 30))
    })

    expect(deleted).toBe(true)
    expect(keylessFetches).toBeGreaterThan(1)
    expect(container.textContent).not.toContain('No-key providers available')
  })
})
