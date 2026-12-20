// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import EmbeddingsPage from './EmbeddingsPage'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

function family(name: string, ...ids: number[]) {
  return {
    family: name,
    dimensions: 768,
    maxInputTokens: null,
    isDefault: name === 'built-in',
    providers: ids.map((id, i) => ({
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
  }
}

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient
let families: ReturnType<typeof family>[]
let saves: { defaultFamily?: string }[]

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  families = [family('built-in', 1), family('custom-a', 2), family('custom-b', 3)]
  saves = []
  let defaultFamily = 'built-in'
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, options?: RequestInit) => {
    if (url === '/api/embeddings/usage') return { families: [] }
    if (url === '/api/embeddings' && options?.method === 'PUT') {
      const body = JSON.parse(String(options.body)) as { defaultFamily?: string }
      saves.push(body)
      if (body.defaultFamily) {
        if (!families.some(f => f.family === body.defaultFamily)) throw new Error('Unknown family')
        defaultFamily = body.defaultFamily
      }
      return { success: true }
    }
    if (url === '/api/embeddings') return { defaultFamily, families }
    if (url.startsWith('/api/embeddings/custom/') && options?.method === 'DELETE') {
      const id = Number(url.split('/').at(-1))
      families = families
        .map(f => ({ ...f, providers: f.providers.filter(p => p.id !== id) }))
        .filter(f => f.providers.length > 0)
      return { success: true }
    }
    throw new Error(`Unexpected fixture request: ${url}`)
  })
})

afterEach(async () => {
  await act(async () => root.unmount())
  queryClient.clear()
  container.remove()
})

async function settleUntil(assertion: () => void) {
  await vi.waitFor(async () => {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
    assertion()
  }, { timeout: 1_000 })
}

function card(name: string): HTMLElement {
  const link = [...container.querySelectorAll('section a')].find(a => a.textContent === name)
  if (!link) throw new Error(`Missing family: ${name}`)
  return link.closest('section')!
}

function button(scope: Element, label: string): HTMLButtonElement {
  const target = [...scope.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
  if (!target) throw new Error(`Missing button: ${label}`)
  return target
}

async function renderPage() {
  await act(async () => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <MemoryRouter><EmbeddingsPage /></MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await settleUntil(() => expect(card('built-in').textContent).toContain('Default · auto'))
}

async function click(scope: Element, label: string) {
  await act(async () => {
    button(scope, label).click()
    await new Promise(r => setTimeout(r, 0))
  })
}

async function removeFirstProvider(familyName: string) {
  await click(card(familyName), 'Remove')
  await click(card(familyName), 'Confirm')
}

describe('EmbeddingsPage custom provider removal', () => {
  // #610: deleting a custom embedding provider can delete the endpoint's
  // key row server-side; the delete mutation must invalidate the key-set
  // queries, not just embeddings.
  it('invalidates key queries when a custom provider is removed (#610)', async () => {
    await renderPage()
    const spy = vi.spyOn(queryClient, 'invalidateQueries')
    await removeFirstProvider('custom-a')
    await settleUntil(() => expect(container.querySelector('a[href$="/custom-a"]')).toBeNull())
    const keys = spy.mock.calls.map(c => (c[0] as { queryKey?: unknown[] } | undefined)?.queryKey?.[0])
    expect(keys).toEqual(expect.arrayContaining(['keys', 'health', 'fallback', 'keyless-available']))
  })

  it('falls back to the saved default when the pending default family disappears', async () => {
    await renderPage()
    await click(card('custom-a'), 'Make default')
    expect(card('custom-a').textContent).toContain('Default · auto')
    await removeFirstProvider('custom-a')

    await settleUntil(() => expect(container.querySelector('a[href$="/custom-a"]')).toBeNull())
    expect(card('built-in').textContent).toContain('Default · auto')
    // The floating bar may still be in its exit animation.
    const save = [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save changes')
    expect(save?.disabled ?? true).toBe(true)
    expect(saves).toEqual([])
  })

  it('keeps a pending default for another family', async () => {
    await renderPage()
    await click(card('custom-b'), 'Make default')
    await removeFirstProvider('custom-a')

    await settleUntil(() => expect(container.querySelector('a[href$="/custom-a"]')).toBeNull())
    expect(card('custom-b').textContent).toContain('Default · auto')
    await settleUntil(() => expect(button(container, 'Save changes').disabled).toBe(false))
    await click(container, 'Save changes')
    await settleUntil(() => expect(saves).toEqual([{ defaultFamily: 'custom-b' }]))
  })

  it('keeps a pending default when another provider still serves the same family', async () => {
    families[1] = family('custom-a', 2, 4)
    await renderPage()
    await click(card('custom-a'), 'Make default')
    await removeFirstProvider('custom-a')

    await settleUntil(() => expect(card('custom-a').textContent).not.toContain('fixture-2'))
    expect(card('custom-a').textContent).toContain('fixture-4')
    expect(card('custom-a').textContent).toContain('Default · auto')
  })
})
