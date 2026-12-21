// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import type { Conversation, ConversationSummary } from '@/lib/playground-conversations'
import PlaygroundPage from './PlaygroundPage'

let root: Root
let container: HTMLDivElement
let client: QueryClient

const summary: ConversationSummary = {
  id: 1, title: 'Renamed title', model: null, messageCount: 2, createdAt: 1, updatedAt: 2,
}
const conversation: Conversation = {
  id: 1,
  title: 'Renamed title',
  model: null,
  systemPrompt: null,
  createdAt: 1,
  updatedAt: 2,
  messages: [
    { role: 'user', content: 'Hello there' },
    { role: 'assistant', content: 'Hi' },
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
  localStorage.setItem('playground.conversationId', '1')
  localStorage.setItem('playground.sidebarOpen', 'true')
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  client = new QueryClient({ defaultOptions: { queries: { enabled: false } } })
  client.setQueryData(['playground-conversations'], [summary])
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

type ConversationPut = { title?: string; messages?: Array<{ content?: string }> }

async function mountWithRenamedConversation(
  puts: Array<ConversationPut>,
  extraFetch?: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  rejectTitle?: string | readonly string[],
  holdRejectedRename?: Promise<void>,
  holdSuccessTitle?: string,
  holdSuccessGate?: Promise<void>,
) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (init?.method === 'PUT' && url.endsWith('/api/conversations/1')) {
      const body = JSON.parse(String(init.body))
      puts.push(body)
      const rejectedTitles = rejectTitle === undefined
        ? []
        : Array.isArray(rejectTitle) ? rejectTitle : [rejectTitle]
      if (rejectedTitles.includes(body.title)) {
        if (holdRejectedRename) await holdRejectedRename
        return Response.json({ error: { message: 'rename rejected' } }, { status: 500 })
      }
      if (holdSuccessTitle !== undefined && body.title === holdSuccessTitle && holdSuccessGate) {
        await holdSuccessGate
      }
      return Response.json({ ...conversation, title: body.title, messages: body.messages ?? conversation.messages })
    }
    if (url.endsWith('/api/conversations/1')) return Response.json(conversation)
    if (extraFetch) return extraFetch(input, init)
    return Response.json({})
  }))
  await act(async () => root.render(
    <QueryClientProvider client={client}>
      <I18nProvider initialLocale="en"><PlaygroundPage /></I18nProvider>
    </QueryClientProvider>,
  ))
  await vi.waitFor(() => expect(container.textContent).toContain('Hi'))
  return Array.from(container.querySelectorAll('button'))
    .find(button => button.textContent?.trim() === en.playgroundSessions.newChat)!
}

it('keeps a renamed title when leaving the conversation via New chat', async () => {
  const puts: Array<ConversationPut> = []
  const newChat = await mountWithRenamedConversation(puts)
  await act(async () => newChat.click())

  await vi.waitFor(() => expect(puts.length).toBeGreaterThan(0))
  expect(puts[0].title).toBe('Renamed title')
})

it('keeps a renamed title when a streamed reply lands after New chat', async () => {
  const puts: Array<ConversationPut> = []
  let releaseReply!: () => void
  const replyGate = new Promise<void>(resolve => { releaseReply = resolve })
  const newChat = await mountWithRenamedConversation(puts, async (input) => {
    if (String(input).endsWith('/v1/chat/completions')) {
      await replyGate
      return Response.json({
        choices: [{ message: { role: 'assistant', content: 'late reply' }, finish_reason: 'stop' }],
      })
    }
    return Response.json({})
  })

  const textarea = container.querySelector<HTMLTextAreaElement>('[data-testid="liquid-composer"] textarea')!
  const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(textarea, 'follow up')
    textarea.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    textarea.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await act(async () => newChat.click())
  releaseReply()

  await vi.waitFor(() => {
    const replyPut = puts.find(body => body.messages?.some((m: { content?: string }) => m.content === 'late reply'))
    expect(replyPut).toBeTruthy()
  })
  for (const body of puts) {
    expect(body.title).toBe('Renamed title')
  }
})

it('does not persist a failed rename on a later save', async () => {
  const puts: Array<ConversationPut> = []
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  const newChat = await mountWithRenamedConversation(puts, undefined, 'Rejected title')

  const conversationButton = Array.from(container.querySelectorAll('button'))
    .find(button => button.textContent?.trim() === 'Renamed title')!
  await act(async () => {
    conversationButton.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
  const renameInput = container.querySelector<HTMLInputElement>(
    `input[aria-label="${en.playgroundSessions.renamePlaceholder}"]`,
  )!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(renameInput, 'Rejected title')
    renameInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })

  await vi.waitFor(() => expect(puts.some(body => body.title === 'Rejected title')).toBe(true))
  await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(
    '[playground] could not rename the conversation', expect.anything(),
  ))
  await act(async () => newChat.click())

  await vi.waitFor(() => {
    const flushPut = puts.find(body => body.messages)
    expect(flushPut).toBeTruthy()
  })
  const flushPut = puts.find(body => body.messages)
  expect(flushPut?.title).toBe('Renamed title')
})

it('does not send an optimistic rename on a save that starts while rename is in flight', async () => {
  const puts: Array<ConversationPut> = []
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  let releaseRename!: () => void
  const renameGate = new Promise<void>(resolve => { releaseRename = resolve })
  const newChat = await mountWithRenamedConversation(puts, undefined, 'Rejected title', renameGate)

  const conversationButton = Array.from(container.querySelectorAll('button'))
    .find(button => button.textContent?.trim() === 'Renamed title')!
  await act(async () => {
    conversationButton.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
  })
  const renameInput = container.querySelector<HTMLInputElement>(
    `input[aria-label="${en.playgroundSessions.renamePlaceholder}"]`,
  )!
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  await act(async () => {
    setValue.call(renameInput, 'Rejected title')
    renameInput.dispatchEvent(new Event('input', { bubbles: true }))
  })
  await act(async () => {
    renameInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
  })
  await vi.waitFor(() => expect(puts.some(body => body.title === 'Rejected title')).toBe(true))

  // Start a transcript save while the rename PUT is still pending.
  await act(async () => newChat.click())
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))
  expect(puts.some(body => body.messages)).toBe(false)

  releaseRename()
  await vi.waitFor(() => expect(puts.some(body => body.messages)).toBe(true))
  await vi.waitFor(() => expect(errorSpy).toHaveBeenCalled())
  expect(puts.find(body => body.messages)?.title).toBe('Renamed title')
})

it('ignores a superseded rename failure after a newer rename succeeds', async () => {
  const puts: Array<ConversationPut> = []
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const newChat = await mountWithRenamedConversation(puts, undefined, 'First title', firstGate)

  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  const startRename = async (title: string) => {
    const row = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Renamed title')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${en.playgroundSessions.renamePlaceholder}"]`,
    )!
    await act(async () => {
      setValue.call(input, title)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
  }

  // First rename is held and will fail; second rename is submitted and
  // succeeds while the first PUT is still pending.
  await startRename('First title')
  await vi.waitFor(() => expect(puts.some(body => body.title === 'First title')).toBe(true))
  await startRename('Second title')
  await vi.waitFor(() => expect(puts.some(body => body.title === 'Second title')).toBe(true))
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

  // The superseded first rename now fails: it must not roll back the map.
  releaseFirst()
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

  await act(async () => newChat.click())
  await vi.waitFor(() => expect(puts.some(body => body.messages)).toBe(true))
  expect(puts.find(body => body.messages)?.title).toBe('Second title')
  errorSpy.mockRestore()
})

it('rolls overlapping failed renames back to the last server-confirmed title', async () => {
  const puts: Array<ConversationPut> = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  const newChat = await mountWithRenamedConversation(puts, undefined, ['First title', 'Second title'], firstGate)

  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  const startRename = async (current: string, title: string) => {
    const row = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === current)!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${en.playgroundSessions.renamePlaceholder}"]`,
    )!
    await act(async () => {
      setValue.call(input, title)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
  }

  // First rename is held and will fail; second rename starts while the first
  // is still pending and fails immediately (latest, so its rollback runs).
  // Then the first fails too (superseded, no rollback). The rollback must land
  // on the server-confirmed original title, not the first optimistic title.
  await startRename('Renamed title', 'First title')
  await vi.waitFor(() => expect(puts.some(body => body.title === 'First title')).toBe(true))
  await startRename('Renamed title', 'Second title')
  await vi.waitFor(() => expect(puts.some(body => body.title === 'Second title')).toBe(true))
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

  releaseFirst()
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

  await act(async () => newChat.click())
  await vi.waitFor(() => expect(puts.some(body => body.messages)).toBe(true))
  expect(puts.find(body => body.messages)?.title).toBe('Renamed title')
})

it('records a superseded rename success so a later failed rename rolls back to it', async () => {
  const puts: Array<ConversationPut> = []
  vi.spyOn(console, 'error').mockImplementation(() => {})
  let releaseSuccess!: () => void
  let releaseFailure!: () => void
  const successGate = new Promise<void>(resolve => { releaseSuccess = resolve })
  const failureGate = new Promise<void>(resolve => { releaseFailure = resolve })
  const newChat = await mountWithRenamedConversation(
    puts, undefined, 'Second title', failureGate, 'First title', successGate,
  )

  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!
  const startRename = async (title: string) => {
    const row = Array.from(container.querySelectorAll('button'))
      .find(button => button.textContent?.trim() === 'Renamed title')!
    await act(async () => {
      row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    })
    const input = container.querySelector<HTMLInputElement>(
      `input[aria-label="${en.playgroundSessions.renamePlaceholder}"]`,
    )!
    await act(async () => {
      setValue.call(input, title)
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    })
  }

  // The older rename is held and will succeed; the newer rename is also held
  // and will fail. The older success lands while the newer rename is pending,
  // so it is superseded but still the server-confirmed title.
  await startRename('First title')
  await vi.waitFor(() => expect(puts.some(body => body.title === 'First title')).toBe(true))
  await startRename('Second title')
  await vi.waitFor(() => expect(puts.some(body => body.title === 'Second title')).toBe(true))

  releaseSuccess()
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))
  releaseFailure()
  await act(async () => new Promise(resolve => setTimeout(resolve, 25)))

  await act(async () => newChat.click())
  await vi.waitFor(() => expect(puts.some(body => body.messages)).toBe(true))
  expect(puts.find(body => body.messages)?.title).toBe('First title')
})
