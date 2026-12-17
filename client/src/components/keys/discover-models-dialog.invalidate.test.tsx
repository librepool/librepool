// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { DiscoverModelsDialog } from './discover-models-dialog'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))

let root: Root
let container: HTMLDivElement
beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.mocked(apiFetch).mockReset() })

describe('DiscoverModelsDialog cache invalidation', () => {
  it('invalidates embeddings and media when registering discovered models (#501)', async () => {
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/keys/custom/discover-models') {
        return {
          baseUrl: 'https://relay.example/v1', keyId: 1, total: 1, registeredCount: 0,
          models: [{ id: 'text-embedding-3-small', ownedBy: null, registered: false, kind: 'embedding' }],
        }
      }
      return { created: 1 }
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const spy = vi.spyOn(client, 'invalidateQueries')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <DiscoverModelsDialog open onOpenChange={() => {}} endpoint={{ keyId: 1 }} />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    await act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)) })
    const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    await act(async () => { boxes[boxes.length - 1].click() })
    const add = [...document.querySelectorAll('button')].find(b => /Add|Register|selected/i.test(b.textContent ?? '') && !/Cancel/i.test(b.textContent ?? ''))
      ?? [...document.querySelectorAll('button')].find(b => /add/i.test(b.textContent ?? ''))!
    await act(async () => { add.click(); for (let i=0;i<5;i++) await new Promise(r => setTimeout(r, 0)) })
    await act(async () => { await new Promise(r => setTimeout(r, 30)) })
    const keys = spy.mock.calls.map(c => c[0]?.queryKey?.[0])
    expect(keys).toEqual(expect.arrayContaining(['embeddings', 'media', 'keys', 'fallback']))
  })
})
