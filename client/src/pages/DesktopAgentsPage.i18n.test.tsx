// @vitest-environment jsdom
//
// #388: the Agents page surfaces and guide steps must follow the active locale
// instead of showing hardcoded English.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { DesktopAgentsPage } from './DesktopAgentsPage'
import type { AgentSetupBridge } from '../../../shared/agent-setup'

vi.mock('@/lib/api', () => ({
  apiFetch: vi.fn(async () => []),
  getToken: () => null,
}))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

beforeEach(() => {
  localStorage.clear()
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  })
})

afterEach(() => {
  act(() => root.unmount())
  queryClient.clear()
  container.remove()
  vi.restoreAllMocks()
})

const bridge: AgentSetupBridge = {
  details: vi.fn(async () => ({ ok: true as const, files: [] })),
  connect: vi.fn(async () => ({ ok: true as const, files: [{ path: '/tmp/config.json' }] })),
  launch: vi.fn(async () => ({ ok: true as const, files: [] })),
}

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function mount() {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="zh-CN">
          <DesktopAgentsPage bridge={bridge} />
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

function card(id: string) {
  return container.querySelector(`[data-agent="${id}"]`)!
}

async function openCard(id: string) {
  const button = card(id).querySelector<HTMLButtonElement>('button.connect')!
  await act(async () => { button.click() })
  await flush()
}

describe('DesktopAgentsPage localization (#388)', () => {
  it('localizes every route label, including the terminal fallback', async () => {
    await mount()
    expect(card('cline').querySelector('.route')?.textContent).toBe('编辑器')
    expect(card('kilo').querySelector('.route')?.textContent).toBe('编辑器 / CLI')
    expect(card('opencode').querySelector('.route')?.textContent).toBe('CLI / 桌面端')
    expect(card('zcode').querySelector('.route')?.textContent).toBe('桌面端 / CLI')
    expect(card('openclaw').querySelector('.route')?.textContent).toBe('智能体')
    expect(card('dyad').querySelector('.route')?.textContent).toBe('桌面端')
    expect(card('claude').querySelector('.route')?.textContent).toBe('终端')
    expect(container.textContent).not.toContain('Editor / CLI')
    expect(container.textContent).not.toContain('CLI / Desktop')
  })

  it('localizes the Cursor setup step and Roo import step', async () => {
    await mount()
    await openCard('cursor')
    expect(card('cursor').textContent).toContain('Cursor 设置 → 模型 → 覆盖 OpenAI 基础 URL')
    expect(card('cursor').textContent).not.toContain('Cursor Settings → Models → Override OpenAI Base URL')

    await openCard('roo')
    expect(card('roo').textContent).toContain('Roo 设置 → 导入')
    expect(card('roo').textContent).not.toContain('Roo Settings → Import')
  })
})
