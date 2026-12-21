// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { MemoryRouter } from 'react-router-dom'
import { I18nProvider } from '@/i18n'
import en from '@/i18n/locales/en.json'
import { ErrorBoundary } from './error-boundary'

let root: Root
let container: HTMLDivElement
let shouldThrow = true

function CrashingPage() {
  if (shouldThrow) throw new Error('render crash')
  return <p>Recovered page</p>
}

beforeAll(() => {
  ;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  shouldThrow = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

describe('ErrorBoundary', () => {
  it('resets an ordinary render crash on Try again without reloading', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const reload = vi.fn()
    const originalLocation = window.location
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { ...originalLocation, reload },
    })
    try {
      await act(async () => {
        root.render(
          <I18nProvider initialLocale="en">
            <MemoryRouter>
              <ErrorBoundary><CrashingPage /></ErrorBoundary>
            </MemoryRouter>
          </I18nProvider>,
        )
      })
      expect(container.textContent).toContain(en.errors.boundaryTitle)

      shouldThrow = false
      const retry = [...container.querySelectorAll('button')]
        .find(button => button.textContent?.includes(en.errors.tryAgain))
      expect(retry, 'Try again button').toBeDefined()
      await act(async () => { retry!.click() })

      expect(reload).not.toHaveBeenCalled()
      expect(container.textContent).toContain('Recovered page')
    } finally {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: originalLocation,
      })
    }
  })
})
