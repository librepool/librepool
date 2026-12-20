// @vitest-environment jsdom
//
// #291: a failed GET /api/premium must show an error with retry instead of a
// permanent skeleton.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import PremiumPage from './PremiumPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

let root: Root
let container: HTMLDivElement
let failing: boolean

const UNLICENSED = {
  hasKey: false,
  maskedKey: null,
  license: null,
  catalog: { baseUrl: '', appliedVersion: null, appliedTier: null, lastSyncMs: null, lastError: null },
  siteUrl: 'https://librepool.com',
}

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  failing = true
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async () => {
    if (failing) throw new Error('premium down')
    return UNLICENSED
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const apiFetchMock = vi.mocked(apiFetch)

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

describe('PremiumPage query error (#291)', () => {
  it('shows the error and a retry instead of an endless skeleton', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <PremiumPage />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('premium down')
    expect(container.querySelector('[data-slot="skeleton"]')).toBeNull()
    expect(container.textContent).not.toContain('Catalog feed')

    failing = false
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    await flush()

    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Catalog feed')
  })
})
