// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { AddKeyForm } from './add-key-form'
import { KeylessNotice } from './keyless-notice'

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
  it('adds a key through the form and refetches the keyless list', async () => {
    vi.mocked(apiFetch).mockImplementation(((path: string, init?: RequestInit) => {
      if (path === '/api/keys/keyless-available') {
        return Promise.resolve({ providers: [{ platform: 'kilo', name: 'Kilo' }] })
      }
      if (init?.method === 'POST') return Promise.resolve({ id: 1 })
      return Promise.resolve([])
    }) as never)
    client.setQueryData(['keyless-available'], { providers: [{ platform: 'kilo', name: 'Kilo' }] })

    const node = (
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <KeylessNotice />
          <AddKeyForm onSuccess={() => {}} initialPlatform="groq" />
        </I18nProvider>
      </QueryClientProvider>
    )
    await act(async () => {
      root.render(<>{node as ReactNode}</>)
      await new Promise(r => setTimeout(r, 10))
    })
    vi.mocked(apiFetch).mockClear()

    const keyInput = container.querySelector<HTMLInputElement>('input[type="password"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(keyInput, 'gsk_form_key')
      keyInput.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await new Promise(r => setTimeout(r, 20))
    })

    // The keyless endpoint was re-fetched after the add.
    const paths = vi.mocked(apiFetch).mock.calls.map(([path]) => path)
    expect(paths).toContain('/api/keys/keyless-available')
  })
})
