// @vitest-environment jsdom
//
// #352: the auto-backup schedule form must not render (or be savable) with
// fabricated defaults while the schedule query is loading or after it fails —
// Save PUTs the whole schedule and would overwrite the stored one.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { BackupsSection } from './backups-section'

const apiFetchMock = vi.fn()
vi.mock('@/lib/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

let root: Root
let container: HTMLDivElement
let puts: unknown[]

const storedSchedule = { enabled: true, time: '04:30', intervalDays: 7, backupPath: 'nightly' }

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  puts = []
  apiFetchMock.mockReset()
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

function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en"><MemoryRouter><BackupsSection /></MemoryRouter></I18nProvider>
      </QueryClientProvider>,
    )
  })
}

function expand() {
  const header = container.querySelector<HTMLButtonElement>('button[aria-expanded]')!
  act(() => { header.click() })
}

function saveButton() {
  return [...container.querySelectorAll('button')].find(b => b.textContent?.includes('Save schedule'))
}

describe('BackupsSection auto-backup schedule query gate (#352)', () => {
  it('shows an error and no savable form when the schedule GET fails', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/backups/schedule' && init?.method === 'PUT') { puts.push(JSON.parse(String(init.body))); return {} }
      if (url === '/api/backups/schedule') throw new Error('Failed to fetch')
      if (url.startsWith('/api/backups/tables')) return { tables: [] }
      return { items: [], total: 0 }
    })
    render(); expand(); await flush()
    expect(container.querySelector('[role="alert"]')).not.toBeNull()
    expect(saveButton()).toBeUndefined()
    expect(puts).toHaveLength(0)
  })

  it('renders a loading state without Save while the schedule GET is pending', async () => {
    apiFetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/backups/schedule' && init?.method === 'PUT') { puts.push(JSON.parse(String(init.body))); return Promise.resolve({}) }
      if (url === '/api/backups/schedule') return new Promise(() => {})
      if (url.startsWith('/api/backups/tables')) return Promise.resolve({ tables: [] })
      return Promise.resolve({ items: [], total: 0 })
    })
    render(); expand(); await flush()
    expect(container.textContent).toContain('Loading')
    expect(saveButton()).toBeUndefined()
    expect(puts).toHaveLength(0)
  })

  it('keeps the loaded form when a background refetch fails', async () => {
    let gets = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/backups/schedule' && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)))
        return { schedule: JSON.parse(String(init.body)) }
      }
      if (url === '/api/backups/schedule') {
        gets += 1
        if (gets === 1) return { schedule: storedSchedule }
        throw new Error('Failed to fetch')
      }
      if (url.startsWith('/api/backups/tables')) return { tables: [] }
      return { items: [], total: 0 }
    })
    render(); expand(); await flush()
    const save = saveButton()
    expect(save).toBeDefined()
    await act(async () => { save!.click() })
    await flush()
    // The save succeeded and invalidated the schedule query; its refetch failed
    // but the already-loaded data must keep the form mounted.
    expect(puts).toEqual([storedSchedule])
    expect(gets).toBe(2)
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(container.querySelector('input[value="04:30"]')).not.toBeNull()
  })

  it('seeds the stored schedule once loaded and saves the edited values', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/backups/schedule' && init?.method === 'PUT') {
        puts.push(JSON.parse(String(init.body)))
        return { schedule: JSON.parse(String(init.body)) }
      }
      if (url === '/api/backups/schedule') return { schedule: storedSchedule }
      if (url.startsWith('/api/backups/tables')) return { tables: [] }
      return { items: [], total: 0 }
    })
    render(); expand(); await flush()
    const save = saveButton()
    expect(save).toBeDefined()
    await act(async () => { save!.click() })
    await flush()
    expect(puts).toEqual([storedSchedule])
  })
})
