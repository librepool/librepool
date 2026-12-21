// @vitest-environment jsdom
// #450: switching conversations mid-stream is also a loading true→false
// transition. The artifact auto-open must belong to the reply that finished
// here, not a newly opened conversation or an old partial reply left on screen.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import type { Conversation, ConversationSummary } from '@/lib/playground-conversations'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement
let client: QueryClient

const oldPartial = '```html\n<!doctype html><div>old partial artifact</div>\n```'
const existingArtifact = '```html\n<!doctype html><div>existing conversation artifact</div>\n```'
const freshArtifact = '```html\n<!doctype html><div>fresh artifact</div>\n```'

const conversations: ConversationSummary[] = [
  { id: 1, title: 'First chat', model: null, messageCount: 2, createdAt: 1, updatedAt: 2 },
  { id: 2, title: 'Artifact chat', model: null, messageCount: 2, createdAt: 2, updatedAt: 3 },
]

const conversation1: Conversation = {
  id: 1,
  title: 'First chat',
  model: null,
  systemPrompt: null,
  createdAt: 1,
  updatedAt: 2,
  messages: [
    { role: 'user', content: 'Hi' },
    { role: 'assistant', content: 'Hello there' },
  ],
}

const conversation2: Conversation = {
  id: 2,
  title: 'Artifact chat',
  model: null,
  systemPrompt: null,
  createdAt: 2,
  updatedAt: 3,
  messages: [
    { role: 'user', content: 'conversation two marker' },
    { role: 'assistant', content: existingArtifact },
  ],
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  localStorage.setItem('playground.sidebarOpen', 'true')
  localStorage.setItem('playground.conversationId', '1')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['playground-conversations'], conversations)
  client.setQueryData(['unified-key'], { apiKey: 'gateway-key' })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

const tick = () => new Promise(r => setTimeout(r, 20))

const sse = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`

/** A stream that emits one partial delta, then hangs until aborted. */
function hangingStream(content: string, signal: AbortSignal | undefined, abortGate?: Promise<void>) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(sse(content)))
      signal?.addEventListener('abort', () => {
        const fail = () => {
          try { controller.error(new DOMException('Aborted', 'AbortError')) } catch { /* already closed */ }
        }
        if (abortGate) void abortGate.then(fail)
        else fail()
      }, { once: true })
    },
  })
  return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
}

function jsonResponse(body: unknown) {
  return Response.json(body, { status: 200 })
}

async function renderPlayground(chatResponse: (signal?: AbortSignal) => Response, convo2: Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/api/conversations/2')) return convo2
    if (url.endsWith('/api/conversations/1')) {
      if (method === 'PUT') return jsonResponse(conversation1)
      return jsonResponse(conversation1)
    }
    if (url.endsWith('/api/conversations')) {
      if (method === 'POST') return jsonResponse(conversation1)
      return jsonResponse(conversations)
    }
    if (url.endsWith('/v1/chat/completions')) return chatResponse(init?.signal ?? undefined)
    return jsonResponse({})
  })
  vi.stubGlobal('fetch', fetchMock)
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('Hello there'))
  return fetchMock
}

async function sendMessage(text: string) {
  const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(textarea, text)
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
}

const conversationButton = (title: string) =>
  Array.from(container.querySelectorAll('button')).find(button => button.textContent?.trim() === title)!

const artifactPanel = () => container.querySelector('[data-testid="artifact-panel"]')

describe('Playground artifact auto-open (#450)', () => {
  it('does not open the newly opened conversation artifact when switching mid-stream and the transcript lands before loading ends', async () => {
    const abortGate = deferred<void>()
    const convo2 = deferred<Response>()
    await renderPlayground(signal => hangingStream(oldPartial, signal, abortGate.promise), convo2.promise)
    await sendMessage('draw something')
    await vi.waitFor(() => expect(container.textContent).toContain('Open preview'))

    await act(async () => { conversationButton('Artifact chat').click() })
    await act(async () => { convo2.resolve(jsonResponse(conversation2)) })
    await vi.waitFor(() => expect(container.textContent).toContain('conversation two marker'))

    // The aborted send settles AFTER the newly opened transcript is on screen.
    await act(async () => { abortGate.resolve() })
    await act(async () => { await tick() })

    expect(artifactPanel()).toBeNull()
  })

  it('does not open the old partial reply artifact when loading ends before the newly opened transcript arrives', async () => {
    const convo2 = deferred<Response>()
    await renderPlayground(signal => hangingStream(oldPartial, signal), convo2.promise)
    await sendMessage('draw something')
    await vi.waitFor(() => expect(container.textContent).toContain('Open preview'))

    await act(async () => { conversationButton('Artifact chat').click() })
    // The abort lands while the GET for conversation 2 is still pending.
    await act(async () => { await tick() })
    expect(artifactPanel()).toBeNull()

    await act(async () => { convo2.resolve(jsonResponse(conversation2)) })
    await vi.waitFor(() => expect(container.textContent).toContain('conversation two marker'))
    expect(artifactPanel()).toBeNull()
  })

  it('still auto-opens the artifact of a reply that finishes normally', async () => {
    const convo2 = deferred<Response>()
    await renderPlayground(() => new Response(`${sse(freshArtifact)}data: [DONE]\n\n`, {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    }), convo2.promise)

    await sendMessage('draw something')
    await act(async () => { await tick() })
    expect(artifactPanel()).not.toBeNull()

    const panel = artifactPanel()!
    expect(panel.getAttribute('aria-hidden')).toBe('false')
    expect(panel.querySelector('iframe')?.getAttribute('srcdoc')).toContain('fresh artifact')
  })
})
