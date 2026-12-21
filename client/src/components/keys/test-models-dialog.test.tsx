// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { toast } from '@/lib/toast'
import type { Model } from '@librepool/shared/types'
import { TestModelsDialog } from './test-models-dialog'
import { selectTestableModels } from '@/lib/test-models'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogClose: ({ children }: { children: ReactNode }) => <button>{children}</button>,
}))

function model(over: Partial<Model> & Pick<Model, 'id' | 'platform' | 'modelId'>): Model {
  return {
    displayName: over.modelId, intelligenceRank: 50, speedRank: 50, sizeLabel: 'M',
    rpmLimit: null, rpdLimit: null, tpmLimit: null, tpdLimit: null, monthlyTokenBudget: '0',
    contextWindow: null, enabled: true, supportsVision: false, supportsTools: true,
    ...over,
  }
}

const ENDPOINT_SCOPE = 'https://relay.example/v1'

const MODELS: Model[] = [
  model({ id: 1, platform: 'groq', modelId: 'llama-8b', displayName: 'Llama 8B', intelligenceRank: 40 }),
  model({ id: 2, platform: 'groq', modelId: 'llama-70b', displayName: 'Llama 70B', intelligenceRank: 12 }),
  model({ id: 3, platform: 'google', modelId: 'gemini-flash', displayName: 'Gemini Flash', intelligenceRank: 8 }),
  // One endpoint (one base_url) pooling two credentials (#382): each model row
  // is bound to ONE key, but both keys serve both models in routing.
  model({ id: 4, platform: 'custom', modelId: 'relay-a-model', displayName: 'Relay A model', keyId: 7, endpointScope: ENDPOINT_SCOPE, keyCount: 2 }),
  model({ id: 5, platform: 'custom', modelId: 'relay-b-model', displayName: 'Relay B model', keyId: 8, endpointScope: ENDPOINT_SCOPE, keyCount: 2 }),
]

describe('selectTestableModels', () => {
  it('keeps one provider, smartest first', () => {
    expect(selectTestableModels(MODELS, 'groq').map(m => m.modelId)).toEqual(['llama-70b', 'llama-8b'])
  })
  it('narrows a custom endpoint to the models bound to that key when no scope is known (legacy)', () => {
    expect(selectTestableModels(MODELS, 'custom', 7).map(m => m.modelId)).toEqual(['relay-a-model'])
  })
  // #382: both keys of one endpoint share its model list, so filtering on the
  // clicked key alone hid half the endpoint.
  it('lists every model of a custom endpoint, whatever key was clicked', () => {
    for (const keyId of [7, 8]) {
      expect(selectTestableModels(MODELS, 'custom', keyId, ENDPOINT_SCOPE).map(m => m.modelId))
        .toEqual(['relay-a-model', 'relay-b-model'])
    }
  })
  it('keeps legacy key-bound custom models without an endpoint scope', () => {
    const models = [...MODELS, model({ id: 6, platform: 'custom', modelId: 'legacy-relay', displayName: 'Legacy relay', keyId: 7 })]
    expect(selectTestableModels(models, 'custom', 7, ENDPOINT_SCOPE).map(m => m.modelId))
      .toEqual(['legacy-relay', 'relay-a-model', 'relay-b-model'])
    expect(selectTestableModels(models, 'custom', 8, ENDPOINT_SCOPE).map(m => m.modelId))
      .toEqual(['relay-a-model', 'relay-b-model'])
  })
})

describe('TestModelsDialog', () => {
  let root: Root
  let container: HTMLDivElement
  let queryClient: QueryClient
  const onOpenChange = vi.fn()
  beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })
  beforeEach(() => {
    vi.mocked(apiFetch).mockReset()
    vi.mocked(toast.success).mockReset()
    vi.mocked(toast.error).mockReset()
    vi.mocked(toast.info).mockReset()
    onOpenChange.mockReset()
    container = document.createElement('div'); document.body.appendChild(container); root = createRoot(container)
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } } })
  })
  afterEach(() => { act(() => root.unmount()); container.remove() })
  async function flush() { for (let i = 0; i < 4; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) }) }
  async function mount(platform: string, keyId?: number, endpointScope?: string) {
    act(() => root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <TestModelsDialog platform={platform} keyId={keyId} endpointScope={endpointScope} label="Groq" onOpenChange={onOpenChange} />
        </I18nProvider>
      </QueryClientProvider>,
    ))
    await flush()
  }
  async function remountWithNewMock(platform: string, keyId?: number, endpointScope?: string) {
    queryClient.invalidateQueries({ queryKey: ['models'] })
    await mount(platform, keyId, endpointScope)
  }
  const testButtons = () => [...container.querySelectorAll<HTMLButtonElement>('button[aria-label^="Test "]')]

  it('lists only the provider\'s models and fires the pinned test for the clicked one', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      if (path === '/api/models/2/test') return { success: true, modelId: 'llama-70b', latencyMs: 321 }
      throw new Error(`unexpected ${path}`)
    })
    await mount('groq')
    const list = container.querySelector('[data-testid="test-models-list"]')!
    expect(list.textContent).toContain('Llama 70B')
    expect(list.textContent).toContain('Llama 8B')
    expect(list.textContent).not.toContain('Gemini Flash')
    expect(list.textContent).not.toContain('Relay A model')

    act(() => { testButtons()[0].click() })
    await flush()
    const testCalls = vi.mocked(apiFetch).mock.calls.filter(([p]) => String(p).endsWith('/test'))
    expect(testCalls).toEqual([['/api/models/2/test', { method: 'POST', timeoutMs: null }]])
    expect(list.textContent).toContain('Pass')
    expect(list.textContent).toContain('321ms')
    expect(toast.success).toHaveBeenCalledTimes(1)
  })

  it('shows the provider\'s reason on a failed test and does not re-fire within the throttle window', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      if (path === '/api/models/3/test') return { success: false, modelId: 'gemini-flash', latencyMs: 40, error: 'Google API error 429: quota' }
      throw new Error(`unexpected ${path}`)
    })
    await mount('google')
    act(() => { testButtons()[0].click() })
    await flush()
    expect(container.textContent).toContain('Failed')
    expect(container.textContent).toContain('Google API error 429: quota')
    expect(toast.error).toHaveBeenCalledTimes(1)

    // Second click inside the 5s window is refused client-side (no second request).
    act(() => { testButtons()[0].click() })
    await flush()
    const testCalls = vi.mocked(apiFetch).mock.calls.filter(([p]) => String(p).endsWith('/test'))
    expect(testCalls).toHaveLength(1)
    expect(toast.error).toHaveBeenCalledTimes(2)
    expect(vi.mocked(toast.error).mock.calls[1][0]).toMatch(/wait \d+s/)
  })

  it('shows a calm paused notice when the model key is on cooldown', async () => {
    const resumeAt = Date.now() + 6 * 60_000
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      if (path === '/api/keys') return [{ id: 1, platform: 'groq', enabled: true, status: 'healthy', cooldowns: [{ modelId: 'llama-70b', source: 'heuristic', expiresAtMs: resumeAt, remainingMs: 6 * 60_000 }] }]
      if (path === '/api/keys/providers') return { providers: [{ platform: 'openrouter', name: 'OpenRouter', kind: 'chat', supportsChat: true, configured: false, modelCount: 20, bestRank: 5 }] }
      if (path === '/api/models/2/test') return {
        success: false,
        modelId: 'llama-70b',
        latencyMs: 0,
        reason: 'paused',
        pausedKeyCount: 1,
        retryAtMs: resumeAt,
        error: '1 key is paused by provider free limits and comes back in about 6 minutes. Add keys from more providers in Keys.',
      }
      throw new Error(`unexpected ${path}`)
    })
    await mount('groq')
    act(() => { testButtons()[0].click() })
    await flush()
    expect(container.textContent).toContain('Paused until')
    expect(container.textContent).toContain('1 key is paused by free limits.')
    expect(container.textContent).toContain('Add more providers')
    expect(container.textContent).not.toContain('Failed')
    expect(toast.info).toHaveBeenCalledTimes(1)
    expect(toast.error).not.toHaveBeenCalled()
  })

  // #382: both keys of one endpoint share its model list, so filtering on the
  // clicked key alone hid half the endpoint.
  it('lists the whole endpoint from either of its keys', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      return MODELS
    })
    for (const keyId of [7, 8]) {
      await mount('custom', keyId, ENDPOINT_SCOPE)
      const labels = testButtons().map(b => b.getAttribute('aria-label'))
      expect(labels, `key ${keyId}`).toEqual([`${'Test Relay A model'}`, 'Test Relay B model'])
    }
    // The server's keyCount per row keeps the button enabled; with no usable
    // key it is 0 and testing must be disabled rather than 429-toasted.
    await mount('custom', 7, ENDPOINT_SCOPE)
    expect(testButtons().every(b => !b.disabled)).toBe(true)
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS.map(m => m.platform === 'custom' ? { ...m, keyCount: 0 } : m)
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      return []
    })
    await remountWithNewMock('custom', 7, ENDPOINT_SCOPE)
    expect(testButtons().length).toBe(2)
    expect(testButtons().every(b => b.disabled)).toBe(true)
  })

  it('lists only the opened custom endpoint\'s search engines and decision models (#566)', async () => {
    const engine = (id: number, displayName: string, endpointScope: string) => ({
      id, platform: 'custom', engineId: `engine-${id}`, displayName, priority: 1, enabled: true,
      quotaLabel: 'custom endpoint', creditsPerQuery: null, features: null, premiumSince: null,
      keyCount: 1, healthyKeyCount: 1, searchesThisMonth: 0, endpointScope,
    })
    const decision = (id: number, displayName: string, endpointScope: string) => ({
      id, platform: 'custom', modelId: `decision-${id}`, displayName, priority: 1, enabled: true,
      quotaLabel: 'custom endpoint', contextWindow: null, keyCount: 1, healthyKeyCount: 1,
      decisionsThisMonth: 0, decisionFormat: 'decide', endpointScope,
    })
    const engines = [engine(10, 'Search A', ENDPOINT_SCOPE), engine(11, 'Search B', 'https://relay-b.example/v1')]
    const decisions = [decision(20, 'Decision A', ENDPOINT_SCOPE), decision(21, 'Decision B', 'https://relay-b.example/v1')]
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === '/api/search/engines') return engines
      if (path === '/api/decisions/models') return decisions
      return []
    })

    await mount('custom', 7, ENDPOINT_SCOPE)
    let labels = testButtons().map(b => b.getAttribute('aria-label'))
    expect(labels).toContain('Test Search A')
    expect(labels).toContain('Test Decision A')
    expect(labels).not.toContain('Test Search B')
    expect(labels).not.toContain('Test Decision B')

    await remountWithNewMock('groq')
    labels = testButtons().map(b => b.getAttribute('aria-label'))
    expect(labels.some(l => l?.includes('Search') || l?.includes('Decision'))).toBe(false)
  })

  it('says so when a custom key has no models yet', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      return MODELS
    })
    await mount('custom', 99)
    expect(container.querySelector('[data-testid="test-models-list"]')).toBeNull()
    expect(container.textContent).toContain('No models configured for this provider.')
  })

  it('shows a failed models read instead of claiming this provider has no models, then recovers', async () => {
    let failing = true
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') {
        if (failing) throw new Error('models down')
        return []
      }
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      return []
    })
    await mount('groq')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('models down')
    expect(container.textContent).not.toContain('No models configured for this provider.')

    failing = false
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    await flush()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('No models configured for this provider.')
  })

  it.each([
    ['/api/search/engines', 'engines down'],
    ['/api/decisions/models', 'decisions down'],
  ])('shows a failed %s read instead of a silently shortened list, then recovers', async (failingPath, message) => {
    let failing = true
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') return MODELS
      if (path === failingPath) {
        if (failing) throw new Error(message)
        return []
      }
      if (path === '/api/search/engines') return []
      if (path === '/api/decisions/models') return []
      return []
    })
    await mount('groq')
    expect(container.querySelector('[role="alert"]')?.textContent).toContain(message)
    expect(container.querySelector('[data-testid="test-models-list"]')).toBeNull()

    failing = false
    const retry = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
    expect(retry).toBeDefined()
    await act(async () => { retry!.click() })
    await flush()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('[data-testid="test-models-list"]')).not.toBeNull()
  })
})
