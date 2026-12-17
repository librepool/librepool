// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { ModelScopeDialog } from './model-scope-dialog'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn(async () => ({})) }))

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})
afterEach(() => { act(() => root.unmount()); container.remove(); vi.mocked(apiFetch).mockClear() })

describe('ModelScopeDialog', () => {
  it('invalidates fallback (and keys/health) after saving the scope (#503)', async () => {
    client = new QueryClient()
    const spy = vi.spyOn(client, 'invalidateQueries')
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en">
            <ModelScopeDialog
              apiKey={{ id: 1, platform: 'groq', label: 'k', maskedKey: '***', enabled: true, status: 'healthy', modelScope: [] } as never}
              onOpenChange={() => {}}
            />
          </I18nProvider>
        </QueryClientProvider>,
      )
    })
    const save = [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Save')!
    await act(async () => { save.click(); await new Promise(r => setTimeout(r, 0)) })
    const keys = spy.mock.calls.map(c => c[0]?.queryKey?.[0])
    expect(keys).toContain('fallback')
    expect(keys).toEqual(expect.arrayContaining(['keys', 'health']))
  })
})
