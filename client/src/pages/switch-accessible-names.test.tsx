// @vitest-environment jsdom
//
// #43 (T35): switches on the Models surfaces must expose their visible English
// label as the accessible name, not just an unlabeled role=switch control.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import ModelDetailPage from './ModelDetailPage'
import EmbeddingsPage from './EmbeddingsPage'
import FusionPage from './FusionPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
})

beforeEach(() => {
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
  for (let i = 0; i < 10; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function render(node: React.ReactNode, route = '/') {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={[route]}>{node}</MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

function switchesNamed(name: string): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('[role="switch"]')]
    .filter(el => el.getAttribute('aria-label') === name)
}

describe('Models switches have English accessible names (#43)', () => {
  it('names the ModelDetail capability and chain switches', async () => {
    const rows = [{
      modelDbId: 5, platform: 'groq', modelId: 'llama-x', displayName: 'Llama X', canonicalId: 'llama-x',
      priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1, sizeLabel: 'Large',
      rpmLimit: null, rpdLimit: null, monthlyTokenBudget: '0', contextWindow: 128000,
      supportsVision: false, supportsTools: true, penalty: 0, rateLimitHits: 0,
      egress: null,
    }]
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

    render(
      <Routes><Route path="/models/chat/:id" element={<ModelDetailPage />} /></Routes>,
      '/models/chat/llama-x',
    )
    await flush()

    expect(container.textContent).toContain('Provider settings')
    expect(switchesNamed('Tools')).toHaveLength(1)
    expect(switchesNamed('Vision')).toHaveLength(1)
    expect(switchesNamed('In chain')).toHaveLength(1)
  })

  it('names Embeddings provider switches with the model and platform', async () => {
    const families = [{
      family: 'built-in',
      dimensions: 768,
      maxInputTokens: null,
      isDefault: true,
      providers: [1, 2].map((id, i) => ({
        id,
        platform: id === 1 ? 'local' : 'custom',
        modelId: `fixture-${id}`,
        displayName: `Fixture ${id}`,
        priority: i + 1,
        enabled: true,
        quotaLabel: '',
        keyCount: 1,
        isCustom: id !== 1,
      })),
    }]
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/embeddings/usage') return { families: [] }
      if (url === '/api/embeddings') return { defaultFamily: 'built-in', families }
      return {}
    })

    render(<EmbeddingsPage />, '/models/embeddings')
    await flush()

    expect(switchesNamed('Enable Fixture 1 from local')).toHaveLength(1)
    expect(switchesNamed('Enable Fixture 2 from custom')).toHaveLength(1)
  })

  it('names the Fusion expose-panel switch', async () => {
    const config = { mode: 'explicit', models: ['live-model'], judge: null, k: 4, strategy: 'synthesize', expose_panel: false }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/fusion') return { config, maxK: 8 }
      if (url === '/api/settings/unify') return { enabled: false }
      if (url === '/api/fallback') {
        return [{ modelDbId: 1, platform: 'groq', modelId: 'live-model', displayName: 'Live Model', enabled: true, keyCount: 1 }]
      }
      return {}
    })

    render(<FusionPage />, '/models/fusion')
    await flush()

    expect(container.textContent).toContain('Expose panel details')
    expect(switchesNamed('Expose panel details')).toHaveLength(1)
  })
})
