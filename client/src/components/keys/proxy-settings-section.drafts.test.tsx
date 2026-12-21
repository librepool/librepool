// @vitest-environment jsdom
//
// #333: toggle writes (enabled switch, bypass switches) must not reset unsaved
// proxy URL/mode/token drafts — only an explicit form submit may.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ProxySettingsSection } from './proxy-settings-section'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

interface ProxySettingsResponse {
  proxyUrl: string
  storedProxyUrl: string
  proxySource: string
  proxyMode: string
  fetchRelayTokenConfigured: boolean
  enabled: boolean
  bypassPlatforms: string[]
  active: boolean
}

let root: Root
let container: HTMLDivElement
let puts: Array<Record<string, unknown>>
let current: ProxySettingsResponse

const baseSettings = {
  proxyUrl: 'http://old-proxy.local:3128',
  storedProxyUrl: 'http://old-proxy.local:3128',
  proxySource: 'dashboard',
  proxyMode: 'fetch-relay',
  fetchRelayTokenConfigured: true,
  enabled: true,
  bypassPlatforms: [],
  active: true,
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  puts = []
  current = { ...baseSettings }
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/settings/proxy' && init?.method === 'PUT') {
      const body = JSON.parse(String(init.body))
      puts.push(body)
      if ('proxyUrl' in body) current = { ...current, storedProxyUrl: body.proxyUrl, proxyUrl: body.proxyUrl }
      if ('proxyMode' in body) current = { ...current, proxyMode: body.proxyMode }
      if ('enabled' in body) current = { ...current, enabled: body.enabled }
      if ('bypassPlatforms' in body) current = { ...current, bypassPlatforms: body.bypassPlatforms }
      if ('fetchRelayToken' in body) current = { ...current, fetchRelayTokenConfigured: true }
      return current
    }
    if (url === '/api/settings/proxy') return current
    if (url === '/api/keys') return [{ platform: 'groq', label: 'groq' }]
    if (url === '/api/fallback') return []
    return []
  })
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><MemoryRouter><ProxySettingsSection /></MemoryRouter></I18nProvider>
      </QueryClientProvider>,
    )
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

function setInput(input: HTMLInputElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new Event('input', { bubbles: true }))
}

describe('ProxySettingsSection keeps drafts across toggle saves (#333)', () => {
  it('keeps typed URL and relay token when a bypass switch is toggled', async () => {
    await flush()
    const urlInput = container.querySelector<HTMLInputElement>('input.font-mono:not([type="password"])')!
    const tokenInput = container.querySelector<HTMLInputElement>('input[type="password"]')!
    expect(urlInput.value).toBe('http://old-proxy.local:3128')
    setInput(urlInput, 'http://new-proxy.local:8080')
    setInput(tokenInput, 'relay-secret-draft')

    const switches = [...container.querySelectorAll<HTMLElement>('[role="switch"]')]
    expect(switches.length).toBeGreaterThan(1)
    await act(async () => { switches[1].click() })
    await flush()

    expect(puts).toHaveLength(1)
    expect(puts[0]).toEqual({ bypassPlatforms: ['groq'] })
    expect(container.querySelector<HTMLInputElement>('input.font-mono:not([type="password"])')!.value).toBe('http://new-proxy.local:8080')
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('relay-secret-draft')
  })

  it('still resets the saved URL and clears the relay token on explicit submit', async () => {
    await flush()
    const urlInput = container.querySelector<HTMLInputElement>('input.font-mono:not([type="password"])')!
    const tokenInput = container.querySelector<HTMLInputElement>('input[type="password"]')!
    setInput(urlInput, 'http://new-proxy.local:8080')
    setInput(tokenInput, 'relay-secret-saved')

    const save = [...container.querySelectorAll('button')].find(b => b.textContent === 'Save')!
    await act(async () => { save.click() })
    await flush()

    expect(puts).toHaveLength(1)
    expect(puts[0]).toMatchObject({ proxyUrl: 'http://new-proxy.local:8080', fetchRelayToken: 'relay-secret-saved' })
    expect(container.querySelector<HTMLInputElement>('input.font-mono:not([type="password"])')!.value).toBe('http://new-proxy.local:8080')
    expect(container.querySelector<HTMLInputElement>('input[type="password"]')!.value).toBe('')
  })
})
