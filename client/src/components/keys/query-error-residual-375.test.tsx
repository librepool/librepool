// @vitest-environment jsdom
//
// #375: query-error residual — a failed read must render an error with retry
// instead of a permanent Loading/spinner, an empty route section, or a Save
// that reports success from an empty catalog.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import type { ApiKey } from '../../../../shared/types'
import { EditModelsDialog } from './edit-models-dialog'
import { ProxySettingsSection } from './proxy-settings-section'
import { AddKeyForm } from './add-key-form'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }))
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  DialogClose: ({ children }: { children: ReactNode }) => <button>{children}</button>,
}))

let root: Root
let container: HTMLDivElement
let client: QueryClient

const groqKey = {
  id: 7,
  platform: 'groq',
  label: 'Groq',
  maskedKey: '***',
  modelScope: null,
} as ApiKey

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  vi.mocked(apiFetch).mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  client.clear()
  container.remove()
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 8; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

function mount(component: ReactNode) {
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><MemoryRouter>{component}</MemoryRouter></I18nProvider>
      </QueryClientProvider>,
    )
  })
}

function saveButton(): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.trim() === 'Save')
  expect(button, 'Save button').toBeTruthy()
  return button!
}

function tryAgainButton(scope: ParentNode = container): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.includes('Try again'))
}

function patches() {
  return vi.mocked(apiFetch).mock.calls
    .filter(([, init]) => init?.method === 'PATCH')
    .map(([path, init]) => ({ path, body: JSON.parse(String(init!.body)) }))
}

describe('EditModelsDialog query errors (#375)', () => {
  it.each([
    ['all-mode', null],
    ['scoped', ['m1']],
  ])('a rejecting /api/models read shows the error and retry instead of Loading forever, and disables Save (%s)', async (_label, modelScope) => {
    vi.mocked(apiFetch).mockImplementation(async path => {
      if (path === '/api/models') throw new Error('models down')
      return { ok: true }
    })
    mount(<EditModelsDialog apiKey={{ ...groqKey, modelScope }} onOpenChange={() => {}} />)
    await flush()

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('models down')
    expect(tryAgainButton()).toBeDefined()
    expect(container.textContent).not.toContain('Loading…')
    expect(saveButton().disabled).toBe(true)
    act(() => { saveButton().click() })
    await flush()
    expect(patches()).toEqual([])
  })

  it('recovers when the retry resolves the catalog', async () => {
    let failing = true
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/models') {
        if (failing) throw new Error('models down')
        return [{ platform: 'groq', modelId: 'm1', displayName: 'Model One', sizeLabel: 'Small', contextWindow: 4096 }]
      }
      return { ok: true }
    })
    mount(<EditModelsDialog apiKey={groqKey} onOpenChange={() => {}} />)
    await flush()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()

    failing = false
    await act(async () => { tryAgainButton()!.click() })
    await flush()

    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Model One')
    expect(saveButton().disabled).toBe(false)
  })

  it('an all-mode key with a successfully loaded empty catalog submits null, not []', async () => {
    vi.mocked(apiFetch).mockImplementation(async path => {
      if (path === '/api/models') return []
      return { ok: true }
    })
    mount(<EditModelsDialog apiKey={groqKey} onOpenChange={() => {}} />)
    await flush()

    expect(container.textContent).not.toContain('Loading…')
    expect(container.querySelector('[role="alert"]')).toBeNull()
    act(() => { saveButton().click() })
    await flush()

    expect(patches()).toEqual([{ path: '/api/keys/7', body: { modelScope: null } }])
  })

  it('happy path still sends the selected ids on save', async () => {
    vi.mocked(apiFetch).mockImplementation(async path => {
      if (path === '/api/models') {
        return [
          { platform: 'groq', modelId: 'm1', displayName: 'Model One', sizeLabel: 'Small', contextWindow: 4096 },
          { platform: 'groq', modelId: 'm2', displayName: 'Model Two', sizeLabel: 'Small', contextWindow: 4096 },
        ]
      }
      return { ok: true }
    })
    mount(<EditModelsDialog apiKey={groqKey} onOpenChange={() => {}} />)
    await flush()

    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')]
    // First checkbox is "Select all", then one per candidate.
    expect(boxes.length).toBe(3)
    // Starting in all-mode, unchecking m1 switches to a scoped save of the rest.
    act(() => { boxes[1].click() })
    act(() => { saveButton().click() })
    await flush()

    expect(patches()).toEqual([{ path: '/api/keys/7', body: { modelScope: ['m2'] } }])
  })

  it('happy path all-mode key saves null when the catalog resolved', async () => {
    vi.mocked(apiFetch).mockImplementation(async path => {
      if (path === '/api/models') {
        return [{ platform: 'groq', modelId: 'm1', displayName: 'Model One', sizeLabel: 'Small', contextWindow: 4096 }]
      }
      return { ok: true }
    })
    mount(<EditModelsDialog apiKey={groqKey} onOpenChange={() => {}} />)
    await flush()
    act(() => { saveButton().click() })
    await flush()

    expect(patches()).toEqual([{ path: '/api/keys/7', body: { modelScope: null } }])
  })
})

const proxySettings = {
  proxyUrl: 'http://proxy.local:3128',
  storedProxyUrl: 'http://proxy.local:3128',
  proxySource: 'dashboard',
  proxyMode: 'forward',
  fetchRelayTokenConfigured: false,
  enabled: true,
  bypassPlatforms: [],
  active: true,
}

describe('ProxySettingsSection secondary query errors (#375)', () => {
  it('shows the /api/keys read failure with retry instead of silently hiding the route switches', async () => {
    let failing = true
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/settings/proxy') return proxySettings
      if (path === '/api/keys') {
        if (failing) throw new Error('keys read down')
        return [{ id: 1, platform: 'groq', label: 'groq' }]
      }
      if (path === '/api/fallback') return []
      return []
    })
    mount(<ProxySettingsSection />)
    await flush()

    const alert = [...container.querySelectorAll('[role="alert"]')].find(a => a.textContent?.includes('keys read down'))
    expect(alert, 'keys read error alert').toBeDefined()
    expect(container.textContent).not.toContain('Route via proxy')

    failing = false
    await act(async () => { tryAgainButton(alert!)!.click() })
    await flush()

    expect(container.textContent).not.toContain('keys read down')
    expect(container.textContent).toContain('Route via proxy')
    expect(container.textContent).toContain('Groq')
  })

  it('shows the /api/fallback read failure with retry instead of an empty model-routes section', async () => {
    let failing = true
    const routed = [{
      modelDbId: 5,
      platform: 'groq',
      modelId: 'm1',
      displayName: 'Routed Model',
      enabled: true,
      egress: { mode: 'proxy', proxyUrl: 'socks5://127.0.0.1:1080' },
    }]
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/settings/proxy') return proxySettings
      if (path === '/api/keys') return []
      if (path === '/api/fallback') {
        if (failing) throw new Error('fallback read down')
        return routed
      }
      return []
    })
    mount(<ProxySettingsSection />)
    await flush()

    const alert = [...container.querySelectorAll('[role="alert"]')].find(a => a.textContent?.includes('fallback read down'))
    expect(alert, 'fallback read error alert').toBeDefined()
    expect(container.textContent).not.toContain('Models with their own route')

    failing = false
    await act(async () => { tryAgainButton(alert!)!.click() })
    await flush()

    expect(container.textContent).not.toContain('fallback read down')
    expect(container.textContent).toContain('Models with their own route')
    expect(container.textContent).toContain('Routed Model')
  })
})

describe('AddKeyForm /api/keys query error (#375)', () => {
  it('surfaces the failed keys read with retry instead of silently dropping added-provider markers', async () => {
    let failing = true
    vi.mocked(apiFetch).mockImplementation(async (path: string) => {
      if (path === '/api/keys') {
        if (failing) throw new Error('keys read down')
        return [{ id: 1, platform: 'groq', label: 'groq' }]
      }
      if (path === '/api/fallback') return []
      return []
    })
    mount(<AddKeyForm onSuccess={() => {}} />)
    await flush()

    const alert = container.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('keys read down')
    expect(tryAgainButton()).toBeDefined()

    // The disabled hide-added filter never advertises a no-op while the read failed.
    const hideAdded = container.querySelector<HTMLInputElement>('#hide-added-platforms')
    if (hideAdded) expect(hideAdded.disabled).toBe(true)

    failing = false
    await act(async () => { tryAgainButton()!.click() })
    await flush()
    expect(container.querySelector('[role="alert"]')).toBeNull()

    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Platform"]')!
    act(() => { trigger.click() })
    const groq = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find(b => b.textContent?.includes('Groq'))
    expect(groq?.textContent).toContain('Added')
  })
})
