// @vitest-environment jsdom
//
// #379: openConversation() awaits GET /api/conversations/:id and then wrote
// the result unconditionally. An out-of-order response (two quick sidebar
// clicks, or a slow restore) must not replace the conversation the person
// actually chose, and a response landing after New chat / delete must not
// resurrect the old conversation or toast a stale failure.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import type { Conversation, ConversationSummary } from '@/lib/playground-conversations'
import PlaygroundPage from './PlaygroundPage'

const mocks = vi.hoisted(() => ({
  apiFetchMock: vi.fn(),
  toastError: vi.fn(),
  toastSuccess: vi.fn(),
  toastInfo: vi.fn(),
}))

vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => mocks.apiFetchMock(...args),
  getToken: () => null,
}))
vi.mock('@/lib/toast', () => ({
  toast: {
    error: mocks.toastError,
    success: mocks.toastSuccess,
    info: mocks.toastInfo,
  },
}))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

const summaries: ConversationSummary[] = [
  { id: 1, title: 'Alpha', model: null, messageCount: 1, createdAt: 1, updatedAt: 1 },
  { id: 2, title: 'Bravo', model: 'model-b', messageCount: 1, createdAt: 2, updatedAt: 2 },
  { id: 3, title: 'Charlie', model: 'model-c', messageCount: 1, createdAt: 3, updatedAt: 3 },
]

const conversations: Record<number, Conversation> = {
  1: {
    id: 1, title: 'Alpha', model: 'model-a', systemPrompt: 'prompt-a',
    createdAt: 1, updatedAt: 1,
    messages: [{ role: 'user', content: 'ALPHA BODY' }],
  },
  2: {
    id: 2, title: 'Bravo', model: 'model-b', systemPrompt: 'prompt-b',
    createdAt: 2, updatedAt: 2,
    messages: [{ role: 'user', content: 'BRAVO BODY' }],
  },
  3: {
    id: 3, title: 'Charlie', model: 'model-c', systemPrompt: 'prompt-c',
    createdAt: 3, updatedAt: 3,
    messages: [{ role: 'user', content: 'CHARLIE BODY' }],
  },
}

interface Deferred<T> {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (reason: unknown) => void
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('playground.sidebarOpen', 'true')
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  mocks.apiFetchMock.mockReset()
  mocks.toastError.mockReset()
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
  document.body.innerHTML = ''
  localStorage.clear()
})

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
  }
}

async function mountPlayground() {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

function titleButton(title: string) {
  return [...container.querySelectorAll('button')]
    .find(button => button.textContent?.trim() === title)
}

function newChatButton() {
  return [...container.querySelectorAll('button')]
    .find(button => button.textContent?.trim() === en.playgroundSessions.newChat)
}

function setupApi(deleted: Set<number> = new Set(), overrides: {
  reads?: Map<number, Deferred<Conversation>>
} = {}) {
  mocks.apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url === '/api/conversations' && (!init?.method || init.method === 'GET')) {
      return summaries.filter(summary => !deleted.has(summary.id))
    }
    const match = /^\/api\/conversations\/(\d+)$/.exec(url)
    if (match) {
      const id = Number(match[1])
      if (init?.method === 'DELETE') {
        deleted.add(id)
        return { success: true }
      }
      if (!init?.method || init.method === 'GET') {
        const pending = overrides.reads?.get(id)
        if (pending) return pending.promise
        return conversations[id]
      }
    }
    if (url === '/api/settings/api-key') return { apiKey: 'gateway-key' }
    if (url === '/api/media') return { models: [] }
    if (url === '/api/search/engines') return []
    if (url === '/api/search/status') {
      return { status: 'needs_configuration', engines: [], missing_from_catalog: [], catalog: {} }
    }
    if (url === '/api/fallback') return []
    if (url === '/api/profiles') return []
    return {}
  })
}

async function openFromSidebar(title: string) {
  const button = titleButton(title)
  expect(button, `${title} sidebar button`).toBeDefined()
  await act(async () => { button!.click() })
  await flush()
}

describe('Playground open conversation staleness (#379)', () => {
  it('keeps the newest sidebar selection when an older read resolves last', async () => {
    const reads = new Map<number, Deferred<Conversation>>([
      [2, deferred<Conversation>()],
      [3, deferred<Conversation>()],
    ])
    setupApi(new Set(), { reads })
    await mountPlayground()

    await openFromSidebar('Bravo')
    await openFromSidebar('Charlie')
    expect(mocks.apiFetchMock.mock.calls.some(([url]) => url === '/api/conversations/2')).toBe(true)
    expect(mocks.apiFetchMock.mock.calls.some(([url]) => url === '/api/conversations/3')).toBe(true)

    // Charlie (the later click) resolves first.
    await act(async () => { reads.get(3)!.resolve(conversations[3]) })
    await flush()
    expect(container.textContent).toContain('CHARLIE BODY')
    expect(localStorage.getItem('playground.conversationId')).toBe('3')
    expect(localStorage.getItem('playground.model')).toBe('model-c')
    expect(localStorage.getItem('playground.systemPrompt')).toBe('prompt-c')

    // Bravo's older, slower response arrives last: it must be ignored.
    await act(async () => { reads.get(2)!.resolve(conversations[2]) })
    await flush()
    expect(container.textContent).toContain('CHARLIE BODY')
    expect(container.textContent).not.toContain('BRAVO BODY')
    expect(localStorage.getItem('playground.conversationId')).toBe('3')
    expect(localStorage.getItem('playground.model')).toBe('model-c')
    expect(localStorage.getItem('playground.systemPrompt')).toBe('prompt-c')
  })

  it('ignores a pending open that resolves after New chat', async () => {
    localStorage.setItem('playground.model', 'auto')
    localStorage.setItem('playground.systemPrompt', '')
    const reads = new Map<number, Deferred<Conversation>>([[2, deferred<Conversation>()]])
    setupApi(new Set(), { reads })
    await mountPlayground()

    await openFromSidebar('Bravo')
    const newChat = newChatButton()
    expect(newChat, 'New chat button').toBeDefined()
    await act(async () => { newChat!.click() })
    await flush()

    await act(async () => { reads.get(2)!.resolve(conversations[2]) })
    await flush()

    expect(container.textContent).toContain(en.playground.emptyTitle)
    expect(container.textContent).not.toContain('BRAVO BODY')
    expect(localStorage.getItem('playground.conversationId')).toBeNull()
    expect(localStorage.getItem('playground.model')).toBe('auto')
    expect(localStorage.getItem('playground.systemPrompt')).toBe('')
  })

  it('does not adopt a pending open of a conversation deleted meanwhile', async () => {
    localStorage.setItem('playground.model', 'auto')
    localStorage.setItem('playground.systemPrompt', '')
    const deleted = new Set<number>()
    const reads = new Map<number, Deferred<Conversation>>([[2, deferred<Conversation>()]])
    setupApi(deleted, { reads })
    await mountPlayground()

    await openFromSidebar('Bravo')

    const row = [...container.querySelectorAll('li')]
      .find(li => li.textContent?.includes('Bravo'))
    expect(row, 'Bravo sidebar row').toBeDefined()
    const trigger = row!.querySelector<HTMLButtonElement>(
      `button[aria-label="${en.playgroundSessions.actions}"]`,
    )
    expect(trigger, 'Bravo actions trigger').not.toBeNull()
    await act(async () => { trigger!.click() })
    await flush()

    const menuItem = (text: string) => [...document.body.querySelectorAll('[data-slot="dropdown-menu-item"]')]
      .find(item => item.textContent?.trim() === text)
    const deleteItem = menuItem(en.common.delete)
    expect(deleteItem, 'Delete menu item').toBeDefined()
    await act(async () => { (deleteItem as HTMLElement).click() })
    await flush()
    const confirmItem = menuItem(en.common.confirm)
    expect(confirmItem, 'Confirm menu item').toBeDefined()
    await act(async () => { (confirmItem as HTMLElement).click() })
    await flush()

    expect(deleted.has(2)).toBe(true)
    expect(mocks.apiFetchMock.mock.calls.some(([url, init]) =>
      url === '/api/conversations/2' && (init as RequestInit | undefined)?.method === 'DELETE')).toBe(true)

    await act(async () => { reads.get(2)!.resolve(conversations[2]) })
    await flush()

    expect(container.textContent).not.toContain('BRAVO BODY')
    expect(localStorage.getItem('playground.conversationId')).toBeNull()
    expect(localStorage.getItem('playground.model')).toBe('auto')
    expect(localStorage.getItem('playground.systemPrompt')).toBe('')
  })

  it('does not toast a stale failed read after leaving the conversation', async () => {
    const reads = new Map<number, Deferred<Conversation>>([[2, deferred<Conversation>()]])
    setupApi(new Set(), { reads })
    await mountPlayground()

    await openFromSidebar('Bravo')
    const newChat = newChatButton()
    expect(newChat, 'New chat button').toBeDefined()
    await act(async () => { newChat!.click() })
    await flush()

    await act(async () => { reads.get(2)!.reject(new Error('stale open failed')) })
    await flush()

    expect(mocks.toastError).not.toHaveBeenCalled()
    expect(localStorage.getItem('playground.conversationId')).toBeNull()
  })

  it('still reports a failed read that is still the current open', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    const reads = new Map<number, Deferred<Conversation>>([[2, deferred<Conversation>()]])
    setupApi(new Set(), { reads })
    await mountPlayground()

    await openFromSidebar('Bravo')
    await act(async () => { reads.get(2)!.reject(new Error('open failed')) })
    await flush()

    expect(mocks.toastError).toHaveBeenCalledWith(en.playgroundSessions.loadFailed)
    expect(localStorage.getItem('playground.conversationId')).toBeNull()
    errorSpy.mockRestore()
  })
})
