// Seed catalog versioning shared by every writer (scrape apply, benchmark
// rankings). Kept dependency-free so either side can import it cheaply.

/**
 * Next seed version after a catalog edit. The router's same-as-applied guard
 * keys on `version` (string compare), so any models/benchmarks change MUST
 * bump it or routers never re-apply. Format stays lexicographically sortable
 * (the router compares versions as strings): today's `YYYY.MM.DD`, plus a
 * `.HHMMSS` suffix on repeat bumps the same UTC day
 * (`2026.12.13` < `2026.12.13.041700` < `2026.12.13.235959` < `2026.12.14`).
 */
export function nextSeedVersion(
  current: string,
  nowMs: number = Date.now(),
): string {
  const d = new Date(nowMs);
  const p2 = (n: number): string => String(n).padStart(2, '0');
  const today = `${d.getUTCFullYear()}.${p2(d.getUTCMonth() + 1)}.${p2(d.getUTCDate())}`;
  if (current < today) return today;
  let candidate = `${today}.${p2(d.getUTCHours())}${p2(d.getUTCMinutes())}${p2(d.getUTCSeconds())}`;
  if (candidate > current) return candidate;
  // Same-second rerun, or the clock is behind the last bump's suffix:
  // increment the 6-digit suffix numerically (appending '~' alone never
  // overtakes a later-time suffix like .235959). On overflow past 999999
  // (or nonstandard suffixes), lengthen with '~' — that only needs to beat
  // a prefix-equal string, so it terminates.
  const m = /^\d{4}\.\d{2}\.\d{2}\.(\d{6})(~*)$/.exec(current);
  if (!m || !current.startsWith(`${today}.`)) {
    // Nonstandard/future-dated current (skewed producer clock): appending
    // '~' to TODAY's candidate can never overtake it — lengthening current
    // itself always can (prefix rule), and stays monotonic.
    return `${current}~`;
  }
  const n = Number(m[1]) + 1;
  candidate =
    n <= 999999
      ? `${today}.${String(n).padStart(6, '0')}${m[2]}`
      : `${today}.999999${m[2]}`;
  while (candidate <= current) candidate += '~';
  return candidate;
}
