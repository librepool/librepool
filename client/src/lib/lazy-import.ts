// Browser chunk-load failures are plain TypeErrors/Errors whose messages vary
// between browsers and bundlers (and can be localised). Tagging them here lets
// the error boundary tell a missing/stale chunk — which only a page reload can
// recover, because React.lazy caches the rejected promise — apart from an
// ordinary render crash, which resetting the boundary can recover from.
export interface ChunkLoadError extends Error {
  chunkLoadError: true
}

export function isChunkLoadError(error: unknown): error is ChunkLoadError {
  return typeof error === 'object'
    && error !== null
    && (error as { chunkLoadError?: unknown }).chunkLoadError === true
}

export function loadLazy<T>(loader: () => Promise<T>): Promise<T> {
  return loader().catch((cause: unknown) => {
    const error = new Error(
      cause instanceof Error ? cause.message : String(cause),
      { cause },
    ) as ChunkLoadError
    error.chunkLoadError = true
    throw error
  })
}
