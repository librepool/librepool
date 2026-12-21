// @vitest-environment jsdom
//
// #364: a failed or still-loading auth-status read must not render the
// password prompt for an OIDC passwordless account, and an
// `oidc_reauth_required` response must reach the re-verify affordance even
// when the status query cannot confirm the account type.
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { apiFetch } from '@/lib/api'
import { CopyKeyDialog } from './copy-key-dialog'

vi.mock('@/lib/api', () => ({ apiFetch: vi.fn() }))
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }))
vi.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogPopup: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}))

const apiFetchMock = vi.mocked(apiFetch)
let root: Root
let container: HTMLDivElement
const onOpenChange = vi.fn()

const oidcStatus = {
  needsSetup: false,
  authenticated: true,
  email: 'ops@example.com',
  authSource: 'oidc',
  hasLocalPassword: false,
  oidc: { enabled: true, providerName: 'Okta', passwordLoginDisabled: true, autoRedirect: false, canAutoProvision: true },
}
const passwordStatus = {
  needsSetup: false,
  authenticated: true,
  email: 'ops@example.com',
  authSource: 'password',
  hasLocalPassword: true,
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  apiFetchMock.mockReset()
  onOpenChange.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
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

function mount() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <CopyKeyDialog keyId={1} maskedKey="sk-...1234" onOpenChange={onOpenChange} />
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
}

function buttonsWithText(text: string | RegExp) {
  return [...container.querySelectorAll('button')].filter(b =>
    typeof text === 'string' ? b.textContent?.includes(text) : text.test(b.textContent ?? ''),
  )
}

describe('CopyKeyDialog auth-status states (#364)', () => {
  it('shows the status error with retry and no password field, then the OIDC re-verify button', async () => {
    let failing = true
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/status') {
        if (failing) throw new Error('status read failed')
        return oidcStatus
      }
      return {}
    })
    mount()
    await flush()

    expect(container.querySelector('#reveal-password')).toBeNull()
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('status read failed')
    expect(buttonsWithText('Try again')).toHaveLength(1)
    expect(buttonsWithText(/Re-verify with/i)).toHaveLength(0)

    failing = false
    await act(async () => { buttonsWithText('Try again')[0].click() })
    await flush()

    expect(container.querySelector('#reveal-password')).toBeNull()
    expect(container.querySelector('[role="alert"]')).toBeNull()
    expect(buttonsWithText(/Re-verify with Okta/i)).toHaveLength(1)
  })

  it('shows loading instead of the password field while auth status is unresolved', async () => {
    let resolveStatus: ((value: unknown) => void) | undefined
    apiFetchMock.mockImplementation((url: string) => {
      if (url === '/api/auth/status') return new Promise(resolve => { resolveStatus = resolve })
      return Promise.resolve({})
    })
    mount()
    await flush()

    expect(container.querySelector('#reveal-password')).toBeNull()
    expect(container.textContent).toContain('Loading')
    expect(buttonsWithText('Copy key')).toHaveLength(0)

    await act(async () => {
      resolveStatus?.(oidcStatus)
      await new Promise(r => setTimeout(r, 0))
    })
    await flush()

    expect(container.querySelector('#reveal-password')).toBeNull()
    expect(buttonsWithText(/Re-verify with Okta/i)).toHaveLength(1)
  })

  it('switches to the re-verify button when reveal answers oidc_reauth_required', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/status') return passwordStatus
      if (url === '/api/keys/1/reveal') {
        throw Object.assign(new Error('Use SSO to re-authenticate'), { status: 403, code: 'oidc_reauth_required' })
      }
      return {}
    })
    mount()
    await flush()

    const password = container.querySelector<HTMLInputElement>('#reveal-password')
    expect(password).not.toBeNull()
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(password, 'hunter2')
      password!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    })
    await flush()

    expect(container.querySelector('#reveal-password')).toBeNull()
    expect(buttonsWithText(/Re-verify with/i)).toHaveLength(1)
    expect(container.textContent).toContain('Use SSO to re-authenticate')
  })
})
