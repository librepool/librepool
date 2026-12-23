import { useEffect, useRef, useState } from 'react'
import { Loader2, Mic, Square } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'
import { toast } from '@/lib/toast'
import { DICTATION_MAX_RECORDING_BYTES, pickRecordingMimeType, recordingFilename } from '@/lib/transcription'
import { apiFetch } from '@/lib/api'

// The mic in the composer. One click records, the next stops and sends the
// clip to /v1/audio/transcriptions — the gateway's own speech-to-text route,
// so key scope, cooldowns and the Auto/pinned choice all behave exactly as
// they do for an API client. The text comes back into the composer; nothing
// is sent to the chat model until the user presses send.
//
// Without a usable provider, the composer handles the click before audio capture.

export type DictationPhase = 'idle' | 'recording' | 'transcribing'

export interface DictationButtonProps {
  /** Handles the mic click when no provider can transcribe. */
  onUnavailable?: () => void
  /** `auto` or a transcription model id, already resolved against availability. */
  model: string
  /** The unified API key, for the /v1 route. */
  apiKey: string | null | undefined
  disabled?: boolean
  /** Receives the transcript; the composer appends it to what is typed. */
  onText: (text: string) => void
  onPhaseChange?: (phase: DictationPhase) => void
  /** The open microphone stream while recording, null otherwise — for the wave. */
  onStreamChange?: (stream: MediaStream | null) => void
  className?: string
}

export function DictationButton({ onUnavailable, model, apiKey, disabled, onText, onPhaseChange, onStreamChange, className }: DictationButtonProps) {
  const { t } = useI18n()
  const [phase, setPhaseState] = useState<DictationPhase>('idle')
  const [starting, setStarting] = useState(false)
  const recorderRef = useRef<MediaRecorder | null>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const startingRef = useRef(false)
  const mountedRef = useRef(true)
  const chunksRef = useRef<BlobPart[]>([])
  const recordedBytesRef = useRef(0)
  const limitReachedRef = useRef(false)
  const transcribeAbortRef = useRef<AbortController | null>(null)
  const setPhase = (next: DictationPhase) => { setPhaseState(next); onPhaseChange?.(next) }

  // Never leave a microphone open behind an unmounted button, including a
  // stream acquired after unmount while permission was still pending.
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      startingRef.current = false
      transcribeAbortRef.current?.abort()
      transcribeAbortRef.current = null
      const rec = recorderRef.current
      if (rec && rec.state !== 'inactive') rec.stop()
      recorderRef.current = null
      const stream = streamRef.current ?? rec?.stream ?? null
      stream?.getTracks().forEach(track => track.stop())
      streamRef.current = null
    }
  }, [])

  async function start() {
    if (onUnavailable) {
      onUnavailable()
      return
    }
    if (startingRef.current) return
    // A new recording supersedes any in-flight transcription.
    transcribeAbortRef.current?.abort()
    transcribeAbortRef.current = null
    if (typeof MediaRecorder === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      toast.error(t('playground.dictationFailed', { reason: 'MediaRecorder is not supported in this browser' }))
      return
    }
    startingRef.current = true
    setStarting(true)
    let stream: MediaStream | null = null
    let recorder: MediaRecorder | null = null
    try {
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true })
      if (!mountedRef.current || !startingRef.current) {
        acquired.getTracks().forEach(track => track.stop())
        return
      }
      stream = acquired
      streamRef.current = stream
      const mimeType = pickRecordingMimeType(type => MediaRecorder.isTypeSupported(type))
      const activeRecorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined)
      recorder = activeRecorder
      chunksRef.current = []
      recordedBytesRef.current = 0
      limitReachedRef.current = false
      recorder.ondataavailable = e => {
        if (e.data.size <= 0) return
        chunksRef.current.push(e.data)
        recordedBytesRef.current += e.data.size
        if (recordedBytesRef.current < DICTATION_MAX_RECORDING_BYTES || limitReachedRef.current) return
        limitReachedRef.current = true
        if (mountedRef.current) toast.info(t('playground.dictationLimitReached'))
        // Stop on the next task: calling stop() synchronously inside
        // ondataavailable can violate MediaRecorder's state machine while it
        // is still delivering the data event.
        setTimeout(stop, 0)
      }
      recorder.onstop = () => {
        activeRecorder.stream.getTracks().forEach(track => track.stop())
        if (streamRef.current === activeRecorder.stream) streamRef.current = null
        if (!mountedRef.current) return
        onStreamChange?.(null)
        void transcribe(new Blob(chunksRef.current, { type: activeRecorder.mimeType || mimeType || 'audio/webm' }))
      }
      recorderRef.current = recorder
      recorder.start()
      onStreamChange?.(stream)
      setPhase('recording')
    } catch (err: unknown) {
      if (recorder) {
        // Detach handlers first so a synchronous onstop during stop() cannot
        // transcribe or notify the parent a second time.
        recorder.ondataavailable = null
        recorder.onstop = null
        try {
          if (recorder.state !== 'inactive') recorder.stop()
        } catch { /* recorder never started */ }
      }
      stream?.getTracks().forEach(track => track.stop())
      if (streamRef.current === stream) streamRef.current = null
      recorderRef.current = null
      if (mountedRef.current) onStreamChange?.(null)
      toast.error(t('playground.dictationFailed', { reason: err instanceof Error ? err.message : String(err) }))
    } finally {
      startingRef.current = false
      if (mountedRef.current) setStarting(false)
    }
  }

  function stop() {
    const rec = recorderRef.current
    if (rec && rec.state !== 'inactive') rec.stop()
    recorderRef.current = null
  }

  async function transcribe(blob: Blob) {
    if (!mountedRef.current) return
    transcribeAbortRef.current?.abort()
    const controller = new AbortController()
    transcribeAbortRef.current = controller
    const isCurrent = () => transcribeAbortRef.current === controller && !controller.signal.aborted
    setPhase('transcribing')
    try {
      if (blob.size === 0) throw new Error('nothing was recorded')
      const form = new FormData()
      form.append('file', blob, recordingFilename(blob.type))
      form.append('model', model)
      form.append('response_format', 'json')
      const headers: Record<string, string> = {}
      if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`
      // The /v1 route uses the unified API key, not the dashboard session (#96).
      const data = await apiFetch<{ text?: string }>('/v1/audio/transcriptions', {
        method: 'POST',
        headers,
        body: form,
        sessionAuth: false,
        signal: controller.signal,
      })
      if (mountedRef.current && isCurrent()) onText(data.text ?? '')
    } catch (err: unknown) {
      if (mountedRef.current && isCurrent()) {
        toast.error(t('playground.dictationFailed', { reason: err instanceof Error ? err.message : String(err) }))
      }
    } finally {
      const current = transcribeAbortRef.current === controller
      if (current) transcribeAbortRef.current = null
      if (mountedRef.current && current) setPhase('idle')
    }
  }

  const label = phase === 'recording'
    ? t('playground.dictationStop')
    : phase === 'transcribing'
      ? t('playground.dictationTranscribing')
      : t('playground.dictate')

  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={`shrink-0 rounded-full ${phase === 'recording' ? 'text-foreground' : 'text-muted-foreground hover:text-foreground'} ${className ?? ''}`}
      onClick={() => (phase === 'recording' ? stop() : void start())}
      disabled={disabled || starting || phase === 'transcribing'}
      aria-label={label}
      title={label}
      aria-pressed={phase === 'recording'}
      data-phase={phase}
    >
      {phase === 'transcribing'
        ? <Loader2 className="size-4 animate-spin" />
        : phase === 'recording'
          ? <Square className="size-3.5 fill-current" />
          : <Mic className="size-4" />}
    </Button>
  )
}
