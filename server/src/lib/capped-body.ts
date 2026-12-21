/**
 * Read a response body as UTF-8 text with a hard byte cap, abandoning the
 * stream the moment it runs past the cap. A declared Content-Length over the
 * cap is refused without reading anything. `tooLarge` builds the caller's
 * existing upstream-error classification so overflow surfaces like a broken
 * upstream, not a SyntaxError or OOM. Abort errors from the reader propagate
 * untouched.
 */
export async function readCappedText(
  res: Response,
  maxBytes: number,
  tooLarge: () => Error,
): Promise<string> {
  const declared = Number(res.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw tooLarge();
  }

  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
    return text;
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
  return Buffer.concat(chunks.map(c => Buffer.from(c))).toString('utf8');
}

/** Read and parse a JSON response under a byte cap. Oversized, unreadable and
 *  malformed bodies all yield null, matching the common
 *  `res.json().catch(() => null)` probe classification. */
export async function readCappedJsonOrNull(res: Response, maxBytes: number): Promise<unknown | null> {
  try {
    const text = await readCappedText(res, maxBytes, () => new Error('Response body exceeded byte cap'));
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}
