/**
 * Small capped-response reader for catalog fetchers/scrapers. Mirrors the
 * server/CLI shape without importing outside this package.
 */
export interface CappedResponseLike {
  headers?: { get(name: string): string | null };
  body?: ReadableStream<Uint8Array> | null;
  text(): Promise<string>;
  json?: () => Promise<unknown>;
}

/** Ranking source snapshots are modest JSON envelopes; cap before buffering. */
export const MAX_RANKING_RESPONSE_BYTES = 10 * 1024 * 1024;
/** Error bodies only need a short prefix for status/back-off classification. */
export const MAX_RANKING_ERROR_BODY_BYTES = 4 * 1024;
/** Provider model lists are a few hundred KB at most. */
export const MAX_MODEL_LIST_RESPONSE_BYTES = 4 * 1024 * 1024;
/** A 1-token serving probe response is tiny. */
export const MAX_SERVING_PROBE_RESPONSE_BYTES = 256 * 1024;

function hasStreamableBody(
  res: CappedResponseLike,
): res is CappedResponseLike & { body: ReadableStream<Uint8Array> } {
  return !!res.body && typeof res.body.getReader === 'function';
}

export async function readCappedText(
  res: CappedResponseLike,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const declared = Number(res.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }

  if (!hasStreamableBody(res)) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
    return text;
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) throw tooLarge();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString(
    'utf8',
  );
}

/**
 * Read at most `maxBytes` of a response body, truncating the rest and
 * cancelling the stream. Bodyless test doubles keep their `.text()` behavior.
 */
export async function readCappedTextPrefix(
  res: CappedResponseLike,
  maxBytes: number,
): Promise<string> {
  if (!hasStreamableBody(res)) {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  }

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      if (value.byteLength > remaining) {
        chunks.push(value.subarray(0, remaining));
        total += remaining;
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString(
    'utf8',
  );
}

/**
 * Read and parse JSON under a byte cap. Streamable bodies are capped by
 * streaming; bodyless test doubles use their own `.json()` hook so existing
 * minimal response mocks keep working.
 */
export async function readCappedJson<T>(
  res: CappedResponseLike,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<T> {
  if (!hasStreamableBody(res) && typeof res.json === 'function') {
    return (await res.json()) as T;
  }
  const text = await readCappedText(res, maxBytes, tooLarge);
  return JSON.parse(text) as T;
}

/**
 * Best-effort JSON read under a byte cap: oversized, malformed, and unreadable
 * bodies all yield null, matching `res.json().catch(() => null)`.
 */
export async function readCappedJsonOrNull(
  res: CappedResponseLike,
  maxBytes: number,
): Promise<unknown | null> {
  try {
    return await readCappedJson<unknown>(
      res,
      maxBytes,
      () => new Error('Response body exceeded byte cap'),
    );
  } catch {
    return null;
  }
}
