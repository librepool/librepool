/** Safe Web Storage accessors. Access can be missing (SSR/Node tests) or throw
 *  SecurityError/QuotaExceededError (blocked cookies/storage, private mode,
 *  sandboxed iframe), so reads fall back and writes keep the in-memory state
 *  for the session instead of taking the UI down. */
export function storageGet(key: string, fallback: string | null = null): string | null {
  try {
    if (typeof localStorage === 'undefined') return fallback
    return localStorage.getItem(key) ?? fallback
  } catch {
    return fallback
  }
}

export function storageSet(key: string, value: string): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(key, value)
  } catch {
    // Storage unavailable or full: nothing to persist, nothing to interrupt.
  }
}
