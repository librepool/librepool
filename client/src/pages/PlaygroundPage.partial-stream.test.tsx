// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement
let client: QueryClient

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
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

const frame = (payload: unknown) => `data: ${JSON.stringify(payload)}\n\n`

/** An SSE body that delivers every frame, then errors on the next read. */
function erroringStream(frames: string[], error = new Error('connection dropped mid-stream')): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  let index = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < frames.length) controller.enqueue(encoder.encode(frames[index++]))
      else controller.error(error)
    },
  })
}

async function renderPlayground(model: string, stream: ReadableStream<Uint8Array>) {
  const puts: Array<Record<string, unknown>> = []
  localStorage.setItem('playground.model', model)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/v1/chat/completions')) {
      return new Response(stream, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Routed-Via': 'groq/test-model' },
      })
    }
    if (url.endsWith('/api/conversations') && method === 'GET') {
      return Response.json([])
    }
    if (url.endsWith('/api/conversations') && method === 'POST') {
      const body = JSON.parse(String(init?.body))
      return Response.json({
        id: 1,
        title: body.title,
        model: body.model,
        systemPrompt: body.systemPrompt,
        createdAt: 1,
        updatedAt: 2,
        messages: body.messages ?? [],
      })
    }
    if (url.endsWith('/api/conversations/1') && method === 'PUT') {
      const body = JSON.parse(String(init?.body))
      puts.push(body)
      return Response.json({
        id: 1,
        title: body.title,
        model: body.model,
        systemPrompt: body.systemPrompt,
        createdAt: 1,
        updatedAt: 2,
        messages: body.messages ?? [],
      })
    }
    return Response.json({})
  }))
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  return puts
}

async function sendMessage(text = 'Hello') {
  const input = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(input, text)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const send = container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.send}"]`)!
  await act(async () => send.click())
}

it('keeps the partial reply and reasoning when the chat stream errors mid-answer (#220)', async () => {
  const puts = await renderPlayground('auto', erroringStream([
    frame({ choices: [{ index: 0, delta: { reasoning_content: 'weighing options' }, finish_reason: null }] }),
    frame({ choices: [{ index: 0, delta: { content: 'Partial ' }, finish_reason: null }] }),
    frame({ choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: null }] }),
  ]))
  await sendMessage()

  await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0))
  const saved = puts[puts.length - 1].messages
  expect(saved).toEqual([
    expect.objectContaining({ role: 'user', content: 'Hello' }),
    expect.objectContaining({ role: 'assistant', content: 'Partial answer', reasoning: 'weighing options' }),
    expect.objectContaining({ role: 'assistant', isError: true, content: 'connection dropped mid-stream' }),
  ])
  expect(container.textContent).toContain('Partial answer')
  expect(container.textContent).toContain('connection dropped mid-stream')
})

it('keeps fusion panel entries and partial answer when the fusion stream errors mid-answer (#220)', async () => {
  const puts = await renderPlayground('fusion', erroringStream([
    frame({ _fusion: { event: 'panel', platform: 'groq', model: 'panel-a', status: 'ok', content: 'panel answer' } }),
    frame({ _fusion: { event: 'judge', platform: 'openrouter', model: 'judge-x' } }),
    frame({ choices: [{ index: 0, delta: { content: 'Partial fusion' }, finish_reason: null }] }),
  ]))
  await sendMessage()

  await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0))
  const saved = puts[puts.length - 1].messages
  expect(saved).toEqual([
    expect.objectContaining({ role: 'user', content: 'Hello' }),
    expect.objectContaining({
      role: 'assistant',
      content: 'Partial fusion',
      meta: expect.objectContaining({
        fusionPanel: [expect.objectContaining({ platform: 'groq', model: 'panel-a', content: 'panel answer' })],
        fusionJudge: { platform: 'openrouter', model: 'judge-x' },
      }),
    }),
    expect.objectContaining({ role: 'assistant', isError: true, content: 'connection dropped mid-stream' }),
  ])
  expect(container.textContent).toContain('Partial fusion')
  expect(container.textContent).toContain('panel answer')
})
