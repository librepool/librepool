// @vitest-environment jsdom
//
// #380: a Fusion answer grounded on a Playground web search must carry the
// source metadata in the live trace and in the saved transcript, just like the
// plain chat stream does.
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement
let client: QueryClient

interface SavedMessage {
  role: string
  content: string
  meta?: {
    webSearch?: {
      engine: string
      latency: number
      sources: Array<{ title: string; url: string }>
    }
  }
}

interface SavedBody {
  title?: string
  model?: string | null
  systemPrompt?: string | null
  messages: SavedMessage[]
}

function streamOf(...chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
  })
}

const fallbackRows = [{
  modelDbId: 1, priority: 1, enabled: true, platform: 'groq', modelId: 'llama-3.3-70b-versatile',
  canonicalId: 'llama-3.3-70b-versatile', displayName: 'llama-3.3-70b-versatile', sizeLabel: 'Large',
  intelligenceRank: 1, supportsVision: false, keyCount: 1,
}]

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
  client.setQueryData(['fallback'], fallbackRows)
  client.setQueryData(['search-engines'], [{
    id: 1, platform: 'tavily', engineId: 'tavily-search', displayName: 'Tavily', priority: 1,
    enabled: true, quotaLabel: 'free', creditsPerQuery: 1, features: null, premiumSince: null,
    keyCount: 1, healthyKeyCount: 1, searchesThisMonth: 0,
  }])
  client.setQueryData(['search-status'], {
    status: 'ready',
    engines: [{ engine: 'tavily-search', platform: 'tavily', state: 'ready' }],
    missing_from_catalog: [],
    catalog: { appliedVersion: '1', appliedTier: 'free', lastSyncMs: 1, lastError: null },
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  client.clear()
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function stubFetch(model: 'fusion' | 'plain', puts: SavedBody[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    if (url.endsWith('/v1/search')) {
      return Response.json({
        query: 'What is new?',
        provider: 'tavily',
        engine: 'tavily-search',
        results: [{
          title: 'Example Source', url: 'https://example.com/page', content: 'Fresh details', score: 0.9,
        }],
      })
    }
    if (url.endsWith('/v1/chat/completions')) {
      const frame = JSON.stringify({ choices: [{ delta: { content: 'Grounded answer.' } }] })
      if (model === 'fusion') {
        return new Response(streamOf(
          `data: ${JSON.stringify({ _fusion: { event: 'panel', platform: 'groq', model: 'llama-3.3-70b-versatile', status: 'ok', content: 'Panel view' } })}\n\n`,
          `data: ${frame}\n\n`,
          'data: [DONE]\n\n',
        ), { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      }
      return new Response(streamOf(`data: ${frame}\n\n`, 'data: [DONE]\n\n'), {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream', 'X-Routed-Via': 'groq/llama-3.3-70b-versatile' },
      })
    }
    if (url.endsWith('/api/conversations') && method === 'POST') {
      return Response.json({ id: 77, title: 'What is new?', model, systemPrompt: null, createdAt: 1, updatedAt: 1, messages: [] })
    }
    if (url.endsWith('/api/conversations/77') && method === 'PUT') {
      const body = JSON.parse(String(init?.body)) as SavedBody
      puts.push(body)
      return Response.json({ id: 77, title: body.title, model: body.model, systemPrompt: body.systemPrompt, createdAt: 1, updatedAt: 2, messages: body.messages })
    }
    return Response.json({})
  }))
}

async function sendGroundedQuestion() {
  const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setter.call(textarea, 'What is new?')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  const send = container.querySelector<HTMLButtonElement>(`button[aria-label="${en.playground.send}"]`)!
  await act(async () => send.click())
}

async function renderWithSearch(model: 'fusion' | 'plain') {
  localStorage.setItem('playground.model', model)
  localStorage.setItem('playground.webSearch', '1')
  localStorage.setItem('playground.settingsOpen', 'true')
  const puts: SavedBody[] = []
  stubFetch(model, puts)
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  await sendGroundedQuestion()
  await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0))
  return puts
}

describe('Playground Fusion web-search metadata (#380)', () => {
  it('shows the sources trace and saves meta.webSearch for a streaming fusion answer', async () => {
    const puts = await renderWithSearch('fusion')
    await vi.waitFor(() => expect(container.textContent).toContain('Grounded answer.'))

    const traceButton = [...container.querySelectorAll('button')]
      .find(button => button.textContent?.includes('1 web sources'))
    expect(traceButton, 'sources trace button').toBeDefined()
    const sourceLink = container.querySelector<HTMLAnchorElement>('a[href="https://example.com/page"]')
    expect(sourceLink?.textContent).toBe('Example Source')

    const saved = puts.find(body => body.messages.some(m => m.content === 'Grounded answer.'))
    expect(saved).toBeTruthy()
    const assistant = saved!.messages.find(m => m.role === 'assistant' && m.content === 'Grounded answer.')!
    expect(assistant.meta?.webSearch).toMatchObject({
      engine: 'Tavily',
      sources: [{ title: 'Example Source', url: 'https://example.com/page' }],
    })
    expect(typeof assistant.meta?.webSearch?.latency).toBe('number')
  })

  it('keeps the same source metadata on the non-fusion stream', async () => {
    const puts = await renderWithSearch('plain')
    await vi.waitFor(() => expect(container.textContent).toContain('Grounded answer.'))
    expect(container.textContent).toContain('1 web sources')

    const saved = puts.find(body => body.messages.some(m => m.content === 'Grounded answer.'))
    const assistant = saved!.messages.find(m => m.role === 'assistant' && m.content === 'Grounded answer.')!
    expect(assistant.meta?.webSearch).toMatchObject({
      engine: 'Tavily',
      sources: [{ title: 'Example Source', url: 'https://example.com/page' }],
    })
  })
})
