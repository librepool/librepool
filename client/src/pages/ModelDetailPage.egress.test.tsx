// @vitest-environment jsdom
//
// #321: the per-model egress URL field must never be initialized with the
// masked password the server returned; the saved mask is shown beside it and
// an untouched field keeps the stored credential.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import ModelDetailPage from './ModelDetailPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement

const masked = 'socks5h://alice:***@127.0.0.1:7890'
const rows = [{
  modelDbId: 5, platform: 'groq', modelId: 'llama-x', displayName: 'Llama X', canonicalId: 'llama-x',
  priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
  rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128000,
  supportsVision: false, supportsTools: true, penalty: 0, rateLimitHits: 0,
  egress: { mode: 'proxy', proxyUrl: masked },
}]

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/settings/unify') return { enabled: true, overrides: { merges: [], splits: [] } }
    if (url === '/api/profiles/active') return { activeProfileId: 3 }
    if (url === '/api/fallback?profile=3') return rows
    if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
    if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
    if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
    if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: true, bypassPlatforms: [] }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

describe('ModelDetailPage egress proxy (#321)', () => {
  it('does not seed the editable input with the masked password', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <MemoryRouter initialEntries={['/models/chat/llama-x']}>
              <Routes><Route path="/models/chat/:id" element={<ModelDetailPage />} /></Routes>
            </MemoryRouter>
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()
    const toggle = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Proxy settings'))
    expect(toggle).toBeTruthy()
    await act(async () => { toggle!.click() })
    await flush()

    const input = container.querySelector<HTMLInputElement>('input[placeholder="socks5h://127.0.0.1:7890"]')
    expect(input).not.toBeNull()
    expect(input!.value).toBe('')
    expect([...container.querySelectorAll('input')].some(i => i.value.includes('***'))).toBe(false)
    expect(container.textContent).toContain(masked)
  })
})
