// @vitest-environment jsdom
// #87: the navbar dropdowns are lazy-loaded on first open. The first click
// records the pending menu key, mounts the chunk, and relies on the
// defaultOpen/onOpenChange handshake to actually show the menu — cover that
// handshake for the section, account and mobile triggers.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { Navbar } from '@/App'

let authStatusResponse: () => Promise<unknown> = async () => ({
  needsSetup: false, authenticated: true, email: 'user@example.com', hasLocalPassword: true,
})

const apiFetchMock = vi.fn(async (url: string) => {
  if (url === '/api/auth/status') return authStatusResponse()
  if (url === '/api/premium') return null
  return []
})

vi.mock('@/lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api')>()
  return { ...actual, apiFetch: (url: string, ...args: unknown[]) => apiFetchMock(url, ...args) }
})

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia
  HTMLElement.prototype.scrollIntoView ??= () => {}
})

beforeEach(() => {
  apiFetchMock.mockClear()
  authStatusResponse = async () => ({
    needsSetup: false, authenticated: true, email: 'user@example.com', hasLocalPassword: true,
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  document.body.innerHTML = ''
})

async function flush() {
  for (let i = 0; i < 12; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function mountNavbar() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <MemoryRouter initialEntries={['/models/chat']}>
            <Navbar />
          </MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

function menuTexts() {
  return [...document.querySelectorAll('[role="menuitem"]')].map(el => el.textContent ?? '')
}

async function clickTrigger(label: string, index = 0) {
  const buttons = [...container.querySelectorAll<HTMLButtonElement>(`button[aria-label="${label}"]`)]
  const trigger = buttons[index]
  expect(trigger, `trigger ${label} #${index}`).toBeDefined()
  await act(async () => { trigger!.click() })
  await flush()
}

describe('lazy navbar menus first-open handshake (#87)', () => {
  it('opens the section menu on its first click', async () => {
    await mountNavbar()
    expect(menuTexts()).toEqual([])

    await clickTrigger('Browse model types')

    const items = menuTexts()
    expect(items).toContain('Chat models')
    expect(items).toContain('Fusion')
  })

  it('opens the account menu on its first click', async () => {
    await mountNavbar()
    // Account (desktop) and mobile share the same accessible label; the account
    // trigger comes first in the DOM.
    await clickTrigger('Open navigation menu', 0)

    const items = menuTexts()
    expect(items).toContain('Settings')
    expect(items).toContain('Check for updates')
    expect(items).toContain('Sign out')
  })

  it('opens the mobile menu on its first click', async () => {
    await mountNavbar()
    await clickTrigger('Open navigation menu', 1)

    const items = menuTexts()
    expect(items).toContain('Models')
    expect(items).toContain('Analytics')
    expect(items).toContain('Settings')
  })
})

describe('account menu credential items vs auth-status query (#364)', () => {
  it('hides Change email/password while auth status is loading', async () => {
    let resolveStatus: ((value: unknown) => void) | undefined
    authStatusResponse = () => new Promise(resolve => { resolveStatus = resolve })
    await mountNavbar()
    await clickTrigger('Open navigation menu', 0)

    let items = menuTexts()
    expect(items).toContain('Settings')
    expect(items.some(text => text.includes('Change email'))).toBe(false)
    expect(items.some(text => text.includes('Change password'))).toBe(false)

    resolveStatus?.({ needsSetup: false, authenticated: true, email: 'user@example.com', authSource: 'oidc', hasLocalPassword: false })
    await flush()
    items = menuTexts()
    expect(items.some(text => text.includes('Change email'))).toBe(false)
    expect(items.some(text => text.includes('Change password'))).toBe(false)
  })

  it('hides Change email/password when auth status fails and shows them when a local password is confirmed', async () => {
    authStatusResponse = async () => { throw new Error('status read failed') }
    await mountNavbar()
    await clickTrigger('Open navigation menu', 0)

    expect(menuTexts()).toContain('Sign out')
    expect(menuTexts().some(text => text.includes('Change email'))).toBe(false)
    expect(menuTexts().some(text => text.includes('Change password'))).toBe(false)

    act(() => root.unmount())
    container.remove()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    authStatusResponse = async () => ({
      needsSetup: false, authenticated: true, email: 'user@example.com', authSource: 'password', hasLocalPassword: true,
    })
    await mountNavbar()
    await clickTrigger('Open navigation menu', 0)

    expect(menuTexts().some(text => text.includes('Change email'))).toBe(true)
    expect(menuTexts().some(text => text.includes('Change password'))).toBe(true)
  })
})
