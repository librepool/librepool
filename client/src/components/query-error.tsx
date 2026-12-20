import { CircleAlert, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useI18n } from '@/i18n'

// Shared query-failure state for pages/dialogs whose primary query has no
// data: show the actual error and offer a retry instead of a permanent
// skeleton or a false "not found" (#291).
export function QueryError({
  error,
  onRetry,
  retrying = false,
  compact = false,
}: {
  error: unknown
  onRetry: () => void | Promise<unknown>
  retrying?: boolean
  compact?: boolean
}) {
  const { t } = useI18n()
  const message = error instanceof Error ? error.message : t('common.unknownError')
  return (
    <div
      role="alert"
      className={compact
        ? 'flex flex-col items-start gap-2 rounded-xl border border-destructive/40 p-4 text-start'
        : 'flex flex-col items-center gap-3 px-6 py-12 text-center'}
    >
      <CircleAlert className="size-6 text-destructive" aria-hidden="true" />
      <div>
        <p className="text-sm font-medium">{t('common.error')}</p>
        <p className="mt-1 text-sm text-muted-foreground">{message}</p>
      </div>
      <Button variant="outline" size="sm" onClick={() => void onRetry()} disabled={retrying}>
        {retrying && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
        {t('errors.tryAgain')}
      </Button>
    </div>
  )
}
