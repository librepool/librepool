// @vitest-environment jsdom
//
// #267: an exclude-only keyword rule means "all catalog models minus the
// excluded words", so the chain-manager editor must render its live preview
// for an exclude-only draft instead of hiding the section.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ChainManager } from './chain-manager'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  localStorage.setItem('librepool.chainManager.collapsed', '0')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string) => {
    if (url === '/api/profiles') {
      return [{
        id: 2,
        name: 'custom',
        emoji: '',
        color: '',
        type: 'custom',
        is_favorite: 0,
        sort_order: 0,
        auto_sort: null,
        layout_config: null,
        auto_include_new_models: 1,
        include_keywords: null,
        exclude_keywords: null,
        created_at: '',
      }]
    }
    if (url === '/api/profiles/active') return { activeProfileId: 2 }
    if (url === '/api/fallback') {
      return [
        { modelId: 'qwen3-coder', displayName: 'Qwen Coder' },
        { modelId: 'qwen3-coder-mini', displayName: 'Qwen Mini' },
        { modelId: 'llama-3.3', displayName: 'Llama' },
      ]
    }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  setter.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ChainManager exclude-only rules preview (#267)', () => {
  it('renders matching catalog models for an exclude-only draft and leaves exclusions out', async () => {
    act(() => {
      root.render(
        <QueryClientProvider client={queryClient}>
          <I18nProvider initialLocale="en">
            <ChainManager />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await flush()

    const rulesButton = [...container.querySelectorAll('button')]
      .find(b => b.getAttribute('aria-label') === 'Keyword rules')
    expect(rulesButton).toBeDefined()
    await act(async () => { rulesButton!.click() })
    await flush()

    const excludeInput = [...container.querySelectorAll('input')]
      .find(input => input.placeholder === 'mini') as HTMLInputElement | undefined
    expect(excludeInput).toBeDefined()
    await act(async () => { setInputValue(excludeInput!, 'mini') })
    await flush()

    expect(container.textContent).toContain('Matches now: 2')
    expect(container.textContent).toContain('qwen3-coder')
    expect(container.textContent).toContain('llama-3.3')
    expect(container.textContent).not.toContain('qwen3-coder-mini')
    expect(container.textContent).not.toContain('No catalog model matches these words.')
  })
})
