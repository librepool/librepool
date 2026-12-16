// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { I18nProvider } from '@/i18n'
import { ModelCombobox } from './model-combobox'

const ON_SELECT = vi.fn()

function mount(node: React.ReactNode) {
  root.render(<I18nProvider initialLocale="en">{node}</I18nProvider>)
}

let root: Root
let container: HTMLDivElement

beforeAll(() => {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
})

beforeEach(() => {
  ON_SELECT.mockReset()
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
})

const OPTIONS = [
  { value: 'groq', label: 'Groq' },
  { value: 'cerebras', label: 'Cerebras' },
]

// #387: the picker exposed no combobox/listbox semantics, so assistive tech
// never learned what was selected or which option Enter would pick.
describe('ModelCombobox combobox semantics (#387)', () => {
  it('exposes combobox -> listbox -> option wiring and the selected option', async () => {
    await act(async () => {
      mount(<ModelCombobox value="groq" options={OPTIONS} onSelect={ON_SELECT} ariaLabel="Model" placeholder="Search" emptyText="No match" triggerPlaceholder="Pick" />)
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!.click()
    })

    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!
    const listboxId = input.getAttribute('aria-controls')!
    const listbox = document.getElementById(listboxId)!
    expect(listbox.getAttribute('role')).toBe('listbox')
    expect(input.getAttribute('aria-expanded')).toBe('true')

    const options = [...listbox.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options).toHaveLength(2)
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(options[1].getAttribute('aria-selected')).toBe('false')
    // The decorative check icon is not announced.
    expect(options[0].querySelector('svg')!.getAttribute('aria-hidden')).toBe('true')

    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1].id)
  })

  it('announces the empty result state', async () => {
    await act(async () => {
      mount(<ModelCombobox value="groq" options={OPTIONS} onSelect={ON_SELECT} ariaLabel="Model" placeholder="Search" emptyText="No match" triggerPlaceholder="Pick" />)
    })
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Model"]')!.click()
    })
    const input = document.querySelector<HTMLInputElement>('input[role="combobox"]')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'zzz')
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const status = document.querySelector('[role="status"]')!
    expect(status.textContent).toBe('No match')
    expect(document.querySelector('[role="option"]')).toBeNull()
  })
})
