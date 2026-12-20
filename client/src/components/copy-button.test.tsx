// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import { CopyButton } from './copy-button'
import { Markdown } from './markdown'

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
})

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: vi.fn().mockResolvedValue(undefined) },
  })
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

describe('CopyButton localized labels (#259)', () => {
  it('uses localized default Copy and Copied labels under a non-English locale', async () => {
    act(() => root.render(
      <I18nProvider initialLocale="fr">
        <CopyButton text="hello" />
      </I18nProvider>,
    ))
    const button = container.querySelector('button')!
    await vi.waitFor(() => expect(button.getAttribute('aria-label')).toBe('Copier'))
    expect(button.getAttribute('aria-label')).not.toBe('Copy')

    await act(async () => {
      button.click()
      await Promise.resolve()
    })
    expect(button.getAttribute('aria-label')).toBe('Copié')
  })

  it('labels markdown code-block copy buttons from the locale', async () => {
    act(() => root.render(
      <I18nProvider initialLocale="fr">
        <Markdown>{'```js\nconst x = 1\n```'}</Markdown>
      </I18nProvider>,
    ))
    await vi.waitFor(() => {
      const labels = [...container.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))
      expect(labels).toContain('Copier le code')
    })
    const labels = [...container.querySelectorAll('button')].map(b => b.getAttribute('aria-label'))
    expect(labels).not.toContain('Copy code')
  })
})
