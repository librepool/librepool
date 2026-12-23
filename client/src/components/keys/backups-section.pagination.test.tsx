// @vitest-environment jsdom
//
// #332: deleting the last item on a page beyond the new last page must clamp
// back to a valid page and show its items instead of a dead-end empty state.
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
  getToken: () => null,
}))

let root: Root
let container: HTMLDivElement
let backups: Array<Record<string, unknown>>

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

function makeBackup(id: number) {
  return {
    id,
    filename: `backup-${id}.sql`,
    filesize: 1024,
    isFull: true,
    source: 'manual',
    createdAt: '2026-12-15T00:00:00.000Z',
    tables: ['models'],
  }
}

beforeEach(() => {
  backups = Array.from({ length: 11 }, (_, i) => makeBackup(i + 1))
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  apiFetchMock.mockReset()
  apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.startsWith('/api/backups?')) {
      const parsed = new URL(url, 'http://localhost')
      const page = Number(parsed.searchParams.get('page'))
      const pageSize = Number(parsed.searchParams.get('pageSize'))
      const start = (page - 1) * pageSize
      return { items: backups.slice(start, start + pageSize), total: backups.length }
    }
    if (url.startsWith('/api/backups/') && init?.method === 'DELETE') {
      const id = Number(url.split('/').pop())
      backups = backups.filter(b => b.id !== id)
      return {}
    }
    if (url === '/api/backups/tables') return { tables: ['models'] }
    if (url === '/api/backups/schedule') return { schedule: { enabled: false, time: '03:00', intervalDays: 1, backupPath: '' } }
    return {}
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

async function flush() {
  for (let i = 0; i < 10; i++) {
    await act(async () => { await new Promise(r => setTimeout(r, 0)) })
  }
}

function button(text: string) {
  return [...container.querySelectorAll('button')].find(b => b.textContent?.trim() === text || b.getAttribute('aria-label') === text)
}

describe('BackupsSection pagination clamp (#332)', () => {
  it('returns to page 1 items after deleting the only backup on page 2', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
    act(() => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nProvider initialLocale="en"><MemoryRouter><BackupsSection /></MemoryRouter></I18nProvider>
        </QueryClientProvider>,
      )
    })
    act(() => { container.querySelector<HTMLButtonElement>('button[aria-expanded]')!.click() })
    await flush()

    const next = button('Next')!
    await act(async () => { next.click() })
    await flush()
    expect(container.textContent).toContain('backup-11.sql')

    const del = button('Delete backup')!
    act(() => { del.click() })
    act(() => { button('Confirm')!.click() })
    await flush()

    expect(container.textContent).not.toContain('No backups yet')
    expect(container.textContent).toContain('backup-1.sql')
  })
})
