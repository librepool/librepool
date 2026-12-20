// @vitest-environment jsdom
//
// #335: the remaining dashboard surfaces must show a failed query instead of a
// false empty/default state (auto/off/Disabled/0 keys), and copy-key must say
// why it cannot copy.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { AnthropicSection } from '@/components/keys/anthropic-section'
import { AgentCompatibilitySection } from '@/components/keys/agent-compatibility-section'
import { PenaltyInspector } from '@/components/penalty-inspector'
import { ReliabilityFloorControl } from '@/components/reliability-floor-control'
import { CommandPalette } from '@/components/command-palette'
import { ExportKeysDialog } from '@/components/keys/export-keys-dialog'
import { COMMAND_PALETTE_EVENT } from '@/components/command-palette-state'

const apiFetchMock = vi.fn()
const toastErrorMock = vi.fn()
const toastSuccessMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
  getToken: () => null,
}))
vi.mock('@/lib/toast', () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
    info: vi.fn(),
  },
}))
vi.mock('@/theme-context', () => ({
  useTheme: () => ({ resolvedDark: false, setTheme: vi.fn() }),
}))

let root: Root
let container: HTMLDivElement
let queryClient: QueryClient

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  ;(globalThis as unknown as Record<string, unknown>).__SERVER_PORT__ = '3001'
  HTMLElement.prototype.scrollIntoView ??= () => {}
  window.matchMedia ??= vi.fn().mockReturnValue({ matches: false, addEventListener() {}, removeEventListener() {} })
  globalThis.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} }
})

beforeEach(() => {
  localStorage.clear()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 }, mutations: { retry: false } },
  })
  apiFetchMock.mockReset()
  toastErrorMock.mockReset()
  toastSuccessMock.mockReset()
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
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

async function mount(element: React.ReactNode) {
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <I18nProvider initialLocale="en">
          <MemoryRouter>{element}</MemoryRouter>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

async function retry(rootNode: ParentNode = container) {
  const button = [...rootNode.querySelectorAll('button')].find(b => b.textContent?.includes('Try again'))
  expect(button, 'Try again button').toBeDefined()
  await act(async () => { button!.click() })
  await flush()
}

async function retryAll(rootNode: ParentNode = container) {
  const buttons = [...rootNode.querySelectorAll('button')].filter(b => b.textContent?.includes('Try again'))
  expect(buttons.length, 'Try again buttons').toBeGreaterThan(0)
  for (const button of buttons) {
    await act(async () => { button.click() })
  }
  await flush()
}

const geminiMap = { default: 'auto', pro: 'auto', flash: 'auto', flashLite: 'auto' }

describe('AnthropicSection query error (#335)', () => {
  it('shows the failed read instead of an editable-looking auto form, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/anthropic-map') {
        if (failing) throw new Error('anthropic map down')
        return { map: { default: 'auto', opus: 'auto', sonnet: 'auto', haiku: 'auto' } }
      }
      if (url === '/api/fallback') {
        if (failing) throw new Error('fallback down')
        return [{ modelId: 'm1', displayName: 'Model One', enabled: true }]
      }
      return {}
    })
    await mount(<AnthropicSection />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('down')
    expect(container.querySelectorAll('[role="combobox"]').length).toBe(0)

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelectorAll('[role="combobox"]').length).toBe(4)
  })

  it('waits for the models read before rendering the form', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/anthropic-map') {
        return { map: { default: 'auto', opus: 'auto', sonnet: 'auto', haiku: 'auto' } }
      }
      if (url === '/api/fallback') return new Promise(() => {})
      return {}
    })
    await mount(<AnthropicSection />)

    expect(container.querySelectorAll('[role="combobox"]').length).toBe(0)
    expect(container.textContent).toContain('Loading')
  })
})

describe('AgentCompatibilitySection query error (#335)', () => {
  it('shows the failed reads instead of off/auto defaults and an empty token list, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (failing) {
        if (url === '/api/settings/gemini-map') throw new Error('gemini down')
        if (url === '/api/settings/agent-compatibility') throw new Error('compatibility down')
        if (url === '/api/settings/enable-mcp') throw new Error('mcp down')
        if (url === '/api/fallback') throw new Error('fallback down')
        if (url === '/api/settings/url-tokens') throw new Error('tokens down')
      }
      if (url === '/api/settings/gemini-map') return { map: geminiMap }
      if (url === '/api/settings/agent-compatibility') {
        return { ollamaEmulation: 'key-required', exposeClaudeDiscoveryAliases: true }
      }
      if (url === '/api/settings/enable-mcp') return { enabled: true }
      if (url === '/api/fallback') return [{ modelId: 'm1', displayName: 'Model One', enabled: true }]
      if (url === '/api/settings/url-tokens') {
        return {
          tokens: [{
            id: 1, label: 'Laptop', tokenPrefix: 'lp_abc', createdAt: '',
            lastUsedAt: null, revokedAt: null,
          }],
        }
      }
      return {}
    })
    await mount(<AgentCompatibilitySection />)

    const alerts = [...container.querySelectorAll('[role="alert"]')].map(a => a.textContent).join(' ')
    expect(alerts).toContain('gemini down')
    expect(alerts).toContain('compatibility down')
    expect(alerts).toContain('tokens down')
    expect(container.querySelectorAll('[role="switch"]').length).toBe(0)
    expect(container.querySelectorAll('[role="combobox"]').length).toBe(0)
    expect(container.textContent).not.toContain('Laptop')

    failing = false
    await retryAll()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Laptop')
    expect(container.querySelectorAll('[role="switch"]').length).toBe(2)
    expect(container.querySelectorAll('[role="combobox"]').length).toBe(5)
  })
})

describe('PenaltyInspector query error (#335)', () => {
  it('shows the poll failure with retry instead of vanishing like no penalties', async () => {
    localStorage.setItem('librepool.penaltyInspector.collapsed', '0')
    let failing = true
    const row = {
      modelDbId: 1,
      platform: 'groq',
      modelId: 'llama-test',
      displayName: 'Penalized Model',
      enabled: true,
      fallbackEnabled: true,
      priority: 1,
      penalty: { hits: 1, value: 3, rateLimitFactor: 1 },
      cooldowns: [],
      recentErrors: [],
      recentErrorCount: 0,
      reasons: ['penalty'],
    }
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/fallback/penalty-inspector') {
        if (failing) throw new Error('penalty down')
        return { generatedAtMs: Date.now(), lookbackMinutes: 30, rows: [row] }
      }
      return {}
    })
    await mount(<PenaltyInspector />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('penalty down')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.textContent).toContain('Penalized Model')
  })
})

describe('ReliabilityFloorControl query error (#335)', () => {
  it('shows the failed settings read instead of claiming the floor is Disabled, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/settings/min-reliability-floor') {
        if (failing) throw new Error('floor down')
        return { floor: 0.8 }
      }
      return {}
    })
    await mount(<ReliabilityFloorControl />)

    expect(container.querySelector('[role="alert"]')?.textContent).toContain('floor down')
    expect(container.querySelector('input')).toBeNull()
    expect(container.textContent).not.toContain('Disabled')

    failing = false
    await retry()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect((container.querySelector('input') as HTMLInputElement).value).toBe('0.8')
  })
})

describe('CommandPalette query error (#335)', () => {
  it('shows the failed model index with retry and reports copy-key failure instead of silently ignoring it', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/fallback') {
        if (failing) throw new Error('fallback down')
        return [{
          modelDbId: 1, platform: 'groq', modelId: 'm1', displayName: 'Recovered Model',
          priority: 1, enabled: true, keyCount: 1, intelligenceRank: 1, speedRank: 1,
          sizeLabel: 'Large', rpmLimit: null,
        }]
      }
      if (url === '/api/settings/api-key') {
        if (failing) throw new Error('key down')
        return { apiKey: 'unified-key' }
      }
      return {}
    })
    await mount(<CommandPalette />)
    await act(async () => { window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT)) })
    await flush()

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('fallback down')
    expect(dialog.textContent).not.toContain('Recovered Model')

    const input = dialog.querySelector('input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'zzzz-no-match')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    expect(dialog.textContent).toContain('fallback down')
    expect(dialog.textContent).not.toContain('No results')

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, '')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()

    const copyKey = [...dialog.querySelectorAll('button[role="option"]')]
      .find(b => b.textContent?.includes('Copy API key')) as HTMLButtonElement
    expect(copyKey).toBeDefined()
    await act(async () => { copyKey.click() })
    await flush()
    expect(toastErrorMock).toHaveBeenCalled()
    expect(String(toastErrorMock.mock.calls[0][0])).toContain('key down')

    // Reopen and recover both reads.
    await act(async () => { window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT)) })
    await flush()
    failing = false
    await retry(document.body)
    expect(document.body.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('Recovered Model')
  })
})

describe('CommandPalette copy-key states (#335)', () => {
  it('keeps the empty state after a failed refetch when stale data is still shown', async () => {
    let failing = false
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/fallback') {
        if (failing) throw new Error('refetch down')
        return []
      }
      if (url === '/api/settings/api-key') return {}
      return {}
    })
    await mount(<CommandPalette />)
    await act(async () => { window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT)) })
    await flush()

    failing = true
    await act(async () => { await queryClient.refetchQueries({ queryKey: ['fallback'] }) })
    await flush()
    const dialog = document.body.querySelector('[role="dialog"]')!
    // Stale data is still shown, so there is no error banner...
    expect(dialog.querySelector('[role="alert"]')).toBeNull()
    const input = dialog.querySelector('input')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'zzzz-no-match')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await flush()
    // ...and a no-match filter still gets the empty-state message, not a blank list.
    expect(dialog.textContent).toContain('No results')
  })

  it('stays silent when no key is configured or the key read is still pending', async () => {
    let hang = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/fallback') return []
      if (url === '/api/settings/api-key') {
        if (hang) return new Promise(() => {})
        return {}
      }
      return {}
    })
    await mount(<CommandPalette />)
    await act(async () => { window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT)) })
    await flush()
    let dialog = document.body.querySelector('[role="dialog"]')!
    let copyKey = [...dialog.querySelectorAll('button[role="option"]')]
      .find(b => b.textContent?.includes('Copy API key')) as HTMLButtonElement
    expect(copyKey).toBeDefined()
    await act(async () => { copyKey.click() })
    await flush()
    expect(toastErrorMock).not.toHaveBeenCalled()

    hang = false
    await act(async () => { window.dispatchEvent(new Event(COMMAND_PALETTE_EVENT)) })
    await flush()
    dialog = document.body.querySelector('[role="dialog"]')!
    copyKey = [...dialog.querySelectorAll('button[role="option"]')]
      .find(b => b.textContent?.includes('Copy API key')) as HTMLButtonElement
    expect(copyKey).toBeDefined()
    await act(async () => { copyKey.click() })
    await flush()
    expect(toastErrorMock).not.toHaveBeenCalled()
  })
})

describe('ExportKeysDialog query error (#335)', () => {
  it('shows the failed /api/keys read with retry instead of 0 keys, keeping export disabled, then recovers', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/status') {
        return { authSource: 'password', hasLocalPassword: true }
      }
      if (url === '/api/keys') {
        if (failing) throw new Error('keys down')
        return [{
          id: 1, platform: 'groq', key: 'gsk_x', status: 'healthy', exportable: true,
          label: 'Main',
        }]
      }
      return {}
    })
    await mount(<ExportKeysDialog open onOpenChange={() => {}} />)

    const alert = document.body.querySelector('[role="alert"]')
    expect(alert?.textContent).toContain('keys down')
    expect(document.body.textContent).not.toContain('0 keys')
    const download = [...document.body.querySelectorAll('button')]
      .find(b => b.textContent?.includes('Download')) as HTMLButtonElement
    expect(download).toBeDefined()
    expect(download.disabled).toBe(true)

    failing = false
    await retry(document.body)
    expect(document.body.querySelector('[role="alert"]')).toBeNull()
    expect(document.body.textContent).toContain('1 key')
    const recovered = [...document.body.querySelectorAll('button')]
      .find(b => b.textContent?.includes('Download')) as HTMLButtonElement
    expect(recovered.disabled).toBe(false)
  })
})
