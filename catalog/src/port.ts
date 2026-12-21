/** Validate a listen port env var (#235): an integer 1..65535, or fallback
 *  when unset. Throws an operator-facing message naming the env var instead
 *  of letting listen() die with a raw ERR_SOCKET_BAD_PORT stack trace. */
export function parseListenPort(
  raw: string | number | undefined,
  fallback: number,
  label = 'CATALOG_PORT',
): number {
  if (raw === undefined) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(
      `${label}=${raw} is not a valid port (expected an integer between 1 and 65535)`,
    );
  }
  return n;
}
