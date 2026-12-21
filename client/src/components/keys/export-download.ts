import { apiFetchBlob } from '@/lib/api'

export type ExportFormat = 'json' | 'env' | 'csv'

export async function downloadExport(format: ExportFormat, healthyOnly: boolean, password: string) {
  const params = new URLSearchParams({ format })
  if (healthyOnly) params.set('healthy', 'true')
  const headers: Record<string, string> = {}
  if (password) headers['x-reauth-password'] = password
  const blob = await apiFetchBlob(`/api/keys/export?${params}`, { headers })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `librepool-keys.${format}`
  a.click()
  // Defer revocation so lazily-resolving browsers don't cancel the download.
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
