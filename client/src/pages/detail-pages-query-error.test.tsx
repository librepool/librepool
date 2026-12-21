// @vitest-environment jsdom
//
// #291: a failed detail-page fetch must show the error and a retry, not the
// false "model not found" empty state.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import ModelDetailPage from './ModelDetailPage'
import EmbeddingDetailPage from './EmbeddingDetailPage'
import MediaDetailPage from './MediaDetailPage'

const apiFetchMock = vi.mocked(apiFetch)
vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))

let root: Root
let container: HTMLDivElement
let failing: boolean

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
  failing = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  apiFetchMock.mockReset()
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

function mount(entry: string, routePath: string, element: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={[entry]}>
            <Routes><Route path={routePath} element={element} /></Routes>
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

async function clickRetry() {
  const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
  expect(retry).toBeDefined()
  await act(async () => { retry!.click() })
  await flush()
}

describe('ModelDetailPage query error (#291)', () => {
  it('reports the fetch failure instead of model not found, then recovers on retry', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles/active') return { activeProfileId: 3 }
      if (url === '/api/fallback?profile=3') {
        if (failing) throw new Error('chain down')
        return [{
          modelDbId: 5, platform: 'groq', modelId: 'llama-x', displayName: 'Llama X', canonicalId: 'llama-x',
          priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
          rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128000,
          supportsVision: false, supportsTools: true, penalty: 0, rateLimitHits: 0,
        }]
      }
      if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
      if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: true, bypassPlatforms: [] }
      if (url === '/api/settings/unify') return { enabled: true, overrides: { merges: [], splits: [] } }
      return {}
    })
    mount('/models/chat/llama-x', '/models/chat/:id', <ModelDetailPage />)
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('chain down')
    expect(container.textContent).not.toContain('modelNotFound')
    expect(container.textContent).not.toContain('not found')

    failing = false
    await clickRetry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('llama-x')
  })
})

describe('EmbeddingDetailPage query error (#291)', () => {
  it('reports the fetch failure instead of model not found, then recovers on retry', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/embeddings') {
        if (failing) throw new Error('embeddings down')
        return {
          defaultFamily: 'my-emb',
          families: [{
            family: 'my-emb', dimensions: 768, maxInputTokens: null, isDefault: true,
            providers: [{ id: 1, platform: 'openai', modelId: 'text-embedding-3-small', displayName: 'Emb', priority: 1, enabled: true, quotaLabel: '', keyCount: 1 }],
          }],
        }
      }
      if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
      return {}
    })
    mount('/models/embeddings/my-emb', '/models/embeddings/:id', <EmbeddingDetailPage />)
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('embeddings down')
    expect(container.textContent).not.toContain('not found')

    failing = false
    await clickRetry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('text-embedding-3-small')
    expect(container.textContent).toContain('768d')
  })
})

describe('detail-page unified-key query error (#364)', () => {
  it('ModelDetailPage reports a failed key read instead of a YOUR_API_KEY snippet, then recovers on retry', async () => {
    let keyFailing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles/active') return { activeProfileId: 3 }
      if (url === '/api/fallback?profile=3') {
        return [{
          modelDbId: 5, platform: 'groq', modelId: 'llama-x', displayName: 'Llama X', canonicalId: 'llama-x',
          priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
          rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128000,
          supportsVision: false, supportsTools: true, penalty: 0, rateLimitHits: 0,
        }]
      }
      if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      if (url === '/api/settings/api-key') {
        if (keyFailing) throw new Error('unified key down')
        return { apiKey: 'sk-test' }
      }
      if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: true, bypassPlatforms: [] }
      if (url === '/api/settings/unify') return { enabled: true, overrides: { merges: [], splits: [] } }
      return {}
    })
    mount('/models/chat/llama-x', '/models/chat/:id', <ModelDetailPage />)
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unified key down')
    expect(container.textContent).not.toContain('YOUR_API_KEY')

    keyFailing = false
    await clickRetry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('sk-test')
  })

  it('EmbeddingDetailPage reports a failed key read instead of a YOUR_API_KEY snippet, then recovers on retry', async () => {
    let keyFailing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/embeddings') {
        return {
          defaultFamily: 'my-emb',
          families: [{
            family: 'my-emb', dimensions: 768, maxInputTokens: null, isDefault: true,
            providers: [{ id: 1, platform: 'openai', modelId: 'text-embedding-3-small', displayName: 'Emb', priority: 1, enabled: true, quotaLabel: '', keyCount: 1 }],
          }],
        }
      }
      if (url === '/api/settings/api-key') {
        if (keyFailing) throw new Error('unified key down')
        return { apiKey: 'sk-test' }
      }
      return {}
    })
    mount('/models/embeddings/my-emb', '/models/embeddings/:id', <EmbeddingDetailPage />)
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unified key down')
    expect(container.textContent).not.toContain('YOUR_API_KEY')

    keyFailing = false
    await clickRetry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('sk-test')
  })

  it('MediaDetailPage reports a failed key read instead of a YOUR_API_KEY snippet, then recovers on retry', async () => {
    let keyFailing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/media') {
        return {
          models: [{
            id: 1, modality: 'image', displayName: 'my-image', modelId: 'gpt-image-1',
            platform: 'openai', enabled: true, keyCount: 1, quotaLabel: '',
          }],
        }
      }
      if (url === '/api/settings/api-key') {
        if (keyFailing) throw new Error('unified key down')
        return { apiKey: 'sk-test' }
      }
      return {}
    })
    mount('/models/image/my-image', '/models/image/:id', <MediaDetailPage modality="image" />)
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('unified key down')
    expect(container.textContent).not.toContain('YOUR_API_KEY')

    keyFailing = false
    await clickRetry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('sk-test')
  })
})

describe('MediaDetailPage query error (#291)', () => {
  it('reports the fetch failure instead of model not found, then recovers on retry', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/media') {
        if (failing) throw new Error('media down')
        return {
          models: [{
            id: 1, modality: 'image', displayName: 'my-image', modelId: 'gpt-image-1',
            platform: 'openai', enabled: true, keyCount: 1, quotaLabel: '',
          }],
        }
      }
      if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
      return {}
    })
    mount('/models/image/my-image', '/models/image/:id', <MediaDetailPage modality="image" />)
    await flush()

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('media down')
    expect(container.textContent).not.toContain('not found')

    failing = false
    await clickRetry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('gpt-image-1')
  })
})


// #185: React Router already decodes the :id param; decoding it a second time
// mangled or threw on ids that legitimately contain percent escapes.
describe('detail pages do not double-decode route params (#185)', () => {
  it('keeps a %XX model id intact on ModelDetailPage', async () => {
    failing = false
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/profiles/active') return { activeProfileId: 3 }
      if (url === '/api/fallback?profile=3') return [{
        modelDbId: 5, platform: 'groq', modelId: 'foo%20bar', displayName: 'PctModel', canonicalId: 'foo%20bar',
        priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
        rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128000,
        supportsVision: false, supportsTools: true, penalty: 0, rateLimitHits: 0,
      }]
      if (url === '/api/fallback/routing') return { strategy: 'balanced', scores: [] }
      if (url === '/api/fallback/rate-limit-usage') return { rows: [] }
      if (url === '/api/settings/api-key') return { apiKey: 'sk-test' }
      if (url === '/api/settings/proxy') return { proxyUrl: '', enabled: true, bypassPlatforms: [] }
      if (url === '/api/settings/unify') return { enabled: true, overrides: { merges: [], splits: [] } }
      return {}
    })
    mount('/models/chat/foo%2520bar', '/models/chat/:id', <ModelDetailPage />)
    await flush()
    expect(container.textContent).toContain('PctModel')
    expect(container.textContent).toContain('foo%20bar')
  })
})
