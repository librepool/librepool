// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { I18nProvider } from '@/i18n'
import { toast } from '@/lib/toast'
import { DictationButton } from './dictation-button'

const getUserMedia = vi.fn()
let root: Root
let container: HTMLDivElement

function stream() {
  const track = { stop: vi.fn() }
  return { getTracks: () => [track], track }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

function fakeRecorderClass(options: { throwOnConstruct?: boolean; throwOnStart?: boolean } = {}) {
  const instances: Array<{ stream: MediaStream; state: string; start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; ondataavailable: unknown; onstop: unknown }> = []
  class FakeRecorder {
    static isTypeSupported() { return true }
    state = 'inactive'
    ondataavailable: ((e: { data: Blob }) => void) | null = null
    onstop: (() => void) | null = null
    mimeType = 'audio/webm'
    stream: MediaStream
    constructor(s: MediaStream) {
      if (options.throwOnConstruct) throw new Error('constructor boom')
      this.stream = s
    }
    start = vi.fn(() => {
      if (options.throwOnStart) throw new Error('start boom')
      this.state = 'recording'
    })
    stop = vi.fn(() => {
      this.state = 'inactive'
      this.ondataavailable?.({ data: new Blob(['audio']) })
      this.onstop?.()
    })
    static instances = instances
  }
  // Push instances via a wrapper to capture construction on both throw/success paths.
  const Wrapped = new Proxy(FakeRecorder, {
    construct(target, args) {
      const instance = Reflect.construct(target, args) as FakeRecorder
      instances.push(instance as never)
      return instance
    },
  })
  return { Recorder: Wrapped as unknown as typeof MediaRecorder, instances }
}

async function mount(overrides: Partial<Parameters<typeof DictationButton>[0]> = {}) {
  container = document.body.appendChild(document.createElement('div'))
  root = createRoot(container)
  const onText = vi.fn()
  const onStreamChange = vi.fn()
  const onPhaseChange = vi.fn()
  await act(async () => root.render(
    <I18nProvider initialLocale="en">
      <DictationButton
        model="whisper"
        apiKey="gateway-key"
        onText={onText}
        onStreamChange={onStreamChange}
        onPhaseChange={onPhaseChange}
        {...overrides}
      />
    </I18nProvider>,
  ))
  const button = container.querySelector<HTMLButtonElement>('button')!
  return { button, onText, onStreamChange, onPhaseChange }
}

beforeAll(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia } })
})

beforeEach(() => {
  getUserMedia.mockReset()
  vi.spyOn(toast, 'error').mockReturnValue(0)
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ text: 'ok' })))
})

afterEach(() => {
  act(() => root?.unmount())
  container?.remove()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it('ignores a second click while microphone permission is pending (#305)', async () => {
  const pending = deferred<ReturnType<typeof stream>>()
  getUserMedia.mockReturnValue(pending.promise)
  const { Recorder, instances } = fakeRecorderClass()
  vi.stubGlobal('MediaRecorder', Recorder)
  const onStreamChange = vi.fn()
  const { button } = await mount({ onStreamChange })

  await act(async () => { button.click(); button.click() })
  expect(getUserMedia).toHaveBeenCalledTimes(1)

  const s = stream()
  await act(async () => { pending.resolve(s); await pending.promise })
  expect(instances).toHaveLength(1)
  expect(instances[0].start).toHaveBeenCalledTimes(1)
  expect(onStreamChange).toHaveBeenCalledTimes(1)
  expect(onStreamChange).toHaveBeenCalledWith(s)
  expect(s.track.stop).not.toHaveBeenCalled()
})

it('stops a late stream and does not construct a recorder after unmount (#305)', async () => {
  const pending = deferred<ReturnType<typeof stream>>()
  getUserMedia.mockReturnValue(pending.promise)
  const { Recorder, instances } = fakeRecorderClass()
  vi.stubGlobal('MediaRecorder', Recorder)
  const onStreamChange = vi.fn()
  const { button } = await mount({ onStreamChange })

  await act(async () => { button.click() })
  act(() => root.unmount())
  const s = stream()
  await act(async () => { pending.resolve(s); await pending.promise })

  expect(s.track.stop).toHaveBeenCalled()
  expect(instances).toHaveLength(0)
  expect(onStreamChange).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})

it('stops the stream and shows an error when MediaRecorder construction throws (#305)', async () => {
  const pending = deferred<ReturnType<typeof stream>>()
  getUserMedia.mockReturnValue(pending.promise)
  const { Recorder } = fakeRecorderClass({ throwOnConstruct: true })
  vi.stubGlobal('MediaRecorder', Recorder)
  const { button } = await mount()

  await act(async () => { button.click() })
  const s = stream()
  await act(async () => { pending.resolve(s); await pending.promise })

  expect(s.track.stop).toHaveBeenCalled()
  expect(toast.error).toHaveBeenCalled()
  expect(button.dataset.phase).toBe('idle')
})

it('cleans up the recorder and notifies onStreamChange(null) when recorder.start throws (#305)', async () => {
  const pending = deferred<ReturnType<typeof stream>>()
  getUserMedia.mockReturnValue(pending.promise)
  const { Recorder, instances } = fakeRecorderClass({ throwOnStart: true })
  vi.stubGlobal('MediaRecorder', Recorder)
  const onStreamChange = vi.fn()
  const { button } = await mount({ onStreamChange })
  const fetchSpy = vi.mocked(globalThis.fetch)

  await act(async () => { button.click() })
  const s = stream()
  await act(async () => { pending.resolve(s); await pending.promise })

  expect(s.track.stop).toHaveBeenCalled()
  expect(instances).toHaveLength(1)
  expect(instances[0].ondataavailable).toBeNull()
  expect(instances[0].onstop).toBeNull()
  expect(onStreamChange).toHaveBeenCalledTimes(1)
  expect(onStreamChange).toHaveBeenCalledWith(null)
  expect(toast.error).toHaveBeenCalled()
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(button.dataset.phase).toBe('idle')
})


it('does not call parent callbacks or transcribe when unmounted while recording (#305)', async () => {
  const pending = deferred<ReturnType<typeof stream>>()
  getUserMedia.mockReturnValue(pending.promise)
  const { Recorder } = fakeRecorderClass()
  vi.stubGlobal('MediaRecorder', Recorder)
  const onStreamChange = vi.fn()
  const onText = vi.fn()
  const onPhaseChange = vi.fn()
  const { button } = await mount({ onStreamChange, onText, onPhaseChange })

  await act(async () => { button.click() })
  const s = stream()
  await act(async () => { pending.resolve(s); await pending.promise })
  onStreamChange.mockClear()
  const fetchSpy = vi.mocked(globalThis.fetch)
  fetchSpy.mockClear()

  act(() => root.unmount())
  expect(s.track.stop).toHaveBeenCalled()
  expect(onStreamChange).not.toHaveBeenCalled()
  expect(fetchSpy).not.toHaveBeenCalled()
  expect(onText).not.toHaveBeenCalled()
})

it('aborts an in-flight transcription on unmount without onText or a toast', async () => {
  getUserMedia.mockResolvedValue(stream())
  const { Recorder } = fakeRecorderClass()
  vi.stubGlobal('MediaRecorder', Recorder)
  let seenSignal: AbortSignal | undefined
  const fetchSpy = vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    seenSignal = init?.signal ?? undefined
    const fail = () => reject(seenSignal?.reason ?? new DOMException('Aborted', 'AbortError'))
    if (!seenSignal) return
    if (seenSignal.aborted) fail()
    else seenSignal.addEventListener('abort', fail, { once: true })
  }))
  vi.stubGlobal('fetch', fetchSpy)
  const { button, onText } = await mount()

  await act(async () => { button.click() })
  await act(async () => { button.click() })
  expect(fetchSpy).toHaveBeenCalledTimes(1)
  expect(button.dataset.phase).toBe('transcribing')
  expect(seenSignal?.aborted).toBe(false)

  act(() => root.unmount())
  expect(seenSignal?.aborted).toBe(true)
  await act(async () => { await Promise.resolve() })
  expect(onText).not.toHaveBeenCalled()
  expect(toast.error).not.toHaveBeenCalled()
})

it('times out a wedged transcription, reports it, and returns to idle', async () => {
  vi.useFakeTimers()
  getUserMedia.mockResolvedValue(stream())
  const { Recorder } = fakeRecorderClass()
  vi.stubGlobal('MediaRecorder', Recorder)
  vi.stubGlobal('fetch', vi.fn((_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    const fail = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    if (!signal) return
    if (signal.aborted) fail()
    else signal.addEventListener('abort', fail, { once: true })
  })))
  const { button, onText } = await mount()

  await act(async () => { button.click() })
  await act(async () => { button.click() })
  expect(button.dataset.phase).toBe('transcribing')

  await act(async () => { await vi.advanceTimersByTimeAsync(60_000) })
  expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('timed out'))
  expect(button.dataset.phase).toBe('idle')
  expect(onText).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

it('sends the unified gateway key and never the dashboard session token', async () => {
  localStorage.setItem('librepool_dashboard_token', 'dashboard-session')
  getUserMedia.mockResolvedValue(stream())
  const { Recorder } = fakeRecorderClass()
  vi.stubGlobal('MediaRecorder', Recorder)
  const fetchSpy = vi.fn().mockResolvedValue(Response.json({ text: 'hello' }))
  vi.stubGlobal('fetch', fetchSpy)
  const { button, onText } = await mount()

  await act(async () => { button.click() })
  await act(async () => { button.click() })
  const [, init] = fetchSpy.mock.calls[0]
  expect((init as RequestInit).headers).toEqual({ Authorization: 'Bearer gateway-key' })
  expect(onText).toHaveBeenCalledWith('hello')
})
