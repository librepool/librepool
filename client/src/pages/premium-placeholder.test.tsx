// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import en from '../i18n/locales/en.json'
import PremiumPage from './PremiumPage'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

const UNLICENSED = {
  hasKey: false,
  maskedKey: null,
  license: null,
  catalog: { baseUrl: '', appliedVersion: null, appliedTier: null, lastSyncMs: null, lastError: null },
  siteUrl: 'https://librepool.com',
}

beforeEach(() => {
  vi.mocked(apiFetch).mockReset().mockResolvedValue(UNLICENSED)
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

// #404: the activation field hardcoded a fla_-prefixed placeholder and never
// read premium.licenseKeyPlaceholder, so no locale could translate it and the
// prefix did not match the lp_ keys the catalog mints.
describe('PremiumPage license key placeholder (#404)', () => {
  it('renders the translated placeholder, which starts with lp_', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    client.setQueryData(['premium'], UNLICENSED)
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <PremiumPage />
          </I18nProvider>
        </QueryClientProvider>,
      )
      await new Promise(r => setTimeout(r, 0))
    })

    const placeholder = [...container.querySelectorAll('input')]
      .map(input => input.getAttribute('placeholder'))
      .find(value => value?.includes('XXX'))
    expect(placeholder).toBe(en.premium.licenseKeyPlaceholder)
    expect(placeholder!.startsWith('lp_')).toBe(true)
  })
})
