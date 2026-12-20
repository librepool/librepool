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

async function openAndPick(builtin: boolean) {
  vi.mocked(apiFetch).mockImplementation(async (path: string) => {
    if (path === '/api/keys/custom/discover-models') {
      return {
        baseUrl: 'https://relay.example/v1', keyId: 1, total: 1, registeredCount: 0,
        models: [{ id: 'qwen-vl', ownedBy: null, registered: false, contextWindow: 32768, vision: true }],
      }
    }
    return { created: 1 }
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <I18nProvider initialLocale="en">
          <DiscoverModelsDialog open onOpenChange={() => {}} endpoint={{ keyId: 1 }} builtin={builtin} />
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await act(async () => { for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)) })
  const boxes = [...document.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
  await act(async () => { boxes[boxes.length - 1].click() })
  const add = [...document.querySelectorAll('button')].find(b => /Add|Register|selected/i.test(b.textContent ?? '') && !/Cancel/i.test(b.textContent ?? ''))
    ?? [...document.querySelectorAll('button')].find(b => /add/i.test(b.textContent ?? ''))!
  await act(async () => { add.click(); for (let i = 0; i < 5; i++) await new Promise(r => setTimeout(r, 0)) })
  await act(async () => { await new Promise(r => setTimeout(r, 30)) })
}

describe('DiscoverModelsDialog metadata forwarding (#273)', () => {
  it('sends contextWindow and supportsVision when registering a discovered custom model', async () => {
    await openAndPick(false)
    const call = vi.mocked(apiFetch).mock.calls.find(c => c[0] === '/api/keys/custom')
    expect(call).toBeTruthy()
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect(body.models).toEqual([{ model: 'qwen-vl', contextWindow: 32768, supportsVision: true }])
  })

  it('sends contextWindow and vision when registering a discovered built-in model', async () => {
    await openAndPick(true)
    const call = vi.mocked(apiFetch).mock.calls.find(c => c[0] === '/api/keys/discovered-models')
    expect(call).toBeTruthy()
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect(body.models).toEqual([{ model: 'qwen-vl', contextWindow: 32768, vision: true }])
  })
})
