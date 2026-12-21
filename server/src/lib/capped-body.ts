import { isAbortLikeError } from './error-classify.js';

/** Error handling only needs a short status/back-off prefix and a sanitized
 *  snippet, so cap upstream error bodies at 16 KiB. */
export const MAX_UPSTREAM_ERROR_BODY_BYTES = 16 * 1024;

/**
 * Read a response body as UTF-8 text with a hard byte cap, abandoning the
 * stream the moment it runs past the cap. A declared Content-Length over the
 * cap is refused without reading anything. `tooLarge` builds the caller's
 * existing upstream-error classification so overflow surfaces like a broken
 * upstream, not a SyntaxError or OOM. Abort errors from the reader propagate
 * untouched.
 */
export async function readCappedBytes(
  res: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<Buffer> {
  const declared = Number(res.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }

  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    const bytes = Buffer.from(text, 'utf8');
    if (bytes.byteLength > maxBytes) throw tooLarge();
    return bytes;
  }

  const reader = body.getReader();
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
  return Buffer.concat(chunks.map(c => Buffer.from(c)));
}

export async function readCappedText(
  res: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const bytes = await readCappedBytes(res, maxBytes, tooLarge);
  return bytes.toString('utf8');
}

/**
 * Read at most `maxBytes` of a response body as UTF-8 text and truncate the
 * rest, cancelling the stream once the prefix is in hand. Used for error
 * bodies where the status/back-off prefix matters but the full body must not
 * be buffered. Abort errors propagate untouched.
 */
export async function readCappedTextPrefix(res: Response, maxBytes: number): Promise<string> {
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
    return Buffer.from(text, 'utf8').subarray(0, maxBytes).toString('utf8');
  }

  const reader = body.getReader();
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
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk))).toString('utf8');
}

/**
 * Best-effort error-body read under the shared error cap. Non-abort read
 * failures yield an empty prefix (the old `.catch(() => '')` behavior), while
 * abort-like errors still propagate untouched so timeouts/disconnects keep
 * their own classification.
 */
export async function readCappedErrorText(
  res: Response,
  maxBytes = MAX_UPSTREAM_ERROR_BODY_BYTES,
): Promise<string> {
  try {
    return await readCappedTextPrefix(res, maxBytes);
  } catch (err) {
    if (isAbortLikeError(err)) throw err;
    return '';
  }
}

/** Best-effort JSON error body under the shared error cap. Oversized,
 *  malformed and unreadable bodies yield an empty object, matching the common
 *  `res.json().catch(() => ({}))` error classification. Response mocks that
 *  only implement `json()` still work. */
export async function readCappedErrorJson<T = Record<string, unknown>>(
  res: Response,
  maxBytes = MAX_UPSTREAM_ERROR_BODY_BYTES,
): Promise<T> {
  const hasText = typeof (res as { text?: unknown }).text === 'function';
  if (!hasText && typeof (res as { json?: unknown }).json === 'function') {
    try {
      return await (res as Response).json() as T;
    } catch {
      return {} as T;
    }
  }
  try {
    const text = await readCappedErrorText(res, maxBytes);
    return (text ? JSON.parse(text) : {}) as T;
  } catch {
    return {} as T;
  }
}

/** Read and parse a JSON response under a byte cap. Oversized, unreadable and
 *  malformed bodies all yield null, matching the common
 *  `res.json().catch(() => null)` probe classification. */
export async function readCappedJsonOrNull(res: Response, maxBytes: number): Promise<unknown | null> {
  try {
    const body = res.body;
    if (!body || typeof body.getReader !== 'function') {
      if (typeof (res as { json?: unknown }).json === 'function') {
        return await (res as Response).json() as unknown;
      }
    }
    const text = await readCappedText(res, maxBytes, () => new Error('Response body exceeded byte cap'));
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
