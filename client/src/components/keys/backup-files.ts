import { apiFetchBlob } from '@/lib/api'
import { toast } from '@/lib/toast'

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  const kb = Math.round((bytes / 1024) * 10) / 10
  if (kb < 1024) return `${kb.toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

// The dump is a file download, not JSON, so it uses apiFetchBlob — sharing the
// bearer token, session-401 handling, and timeout with the rest of /api.
export async function downloadBackupFile(id: number, filename: string): Promise<void> {
  let blob: Blob
  try {
    blob = await apiFetchBlob(`/api/backups/${id}/download`)
  } catch (err) {
    toast.error(err instanceof Error ? err.message : String(err))
    return
  }
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  // Defer revocation so lazily-resolving browsers don't cancel the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
