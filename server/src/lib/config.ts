const DEFAULT_RPM = 120;

// #340: a fat-fingered RPM above this falls back to the default instead of
// being indistinguishable from the 0 (off) sentinel. Shared with
// middleware/rateLimit.ts so the env path and the explicit-argument path
// (createApp passes cfg.proxyRateLimitRpm, #1094) enforce the same ceiling.
export const MAX_ENV_RPM = 10_000_000;

/**
 * Effective Node environment label (#114). Unset or blank NODE_ENV — the
 * packaged desktop app and `librepool start` — means production, matching the
 * Docker image, rather than silently falling back to development.
 */
export function resolveNodeEnv(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.NODE_ENV?.trim().toLowerCase();
  return raw || 'production';
}

/**
 * Whether internal error details must be hidden from API clients and callers.
 * Only an explicit development or test environment exposes raw messages;
 * production, unset and blank all sanitise. This keeps Docker, desktop and
 * `librepool start` consistent (#114).
 */
export function isProductionEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const mode = resolveNodeEnv(env);
  return mode !== 'development' && mode !== 'test';
}

// JSON body ceiling for the LLM wire surfaces (/v1, /v1beta, /mcp, Ollama
// /api/*). Vision requests inline base64 images (~33% inflation over the raw
// bytes; google.ts alone forwards images up to 8MB, ~10.7MB in base64), so a
// single-screenshot Codex turn easily clears 10MB, and history replay stacks
// several of them (an 11.85MB real-world request was observed). express.json
// buffers the whole body in memory (2-3x transiently during the parse), so
// this also bounds the per-request spike on small containers. Anything past
// the ceiling 413s before routing — no fallback, no analytics row — so it
// must sit above the largest payload we expect to serve. 25MB is the balance
// point: it clears the observed 11.85MB replayed session with room to spare,
// while keeping the worst case survivable on the small hosts this runs on (a
// Pi or a 512MB VPS — the limit is PER REQUEST, so a handful of concurrent
// maximal bodies is the number that actually has to fit in RAM). Inbound
// image normalization shrinks payloads ~6-10x right after the parse, so the
// steady state sits far below this. Raise REQUEST_BODY_LIMIT_MB on a bigger
// box if a client genuinely sends more. The dashboard/admin surface keeps its
// own smaller fixed ceiling.
const DEFAULT_REQUEST_BODY_LIMIT_MB = 25;

function parseRateLimitRpm(): number {
  const raw = process.env.PROXY_RATE_LIMIT_RPM;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RPM;
  const n = Number(raw);
  // MAX_ENV_RPM (#340, #1094): createApp() passes cfg.proxyRateLimitRpm as an
  // explicit limiter argument, so without the ceiling here a fat-fingered
  // value would silently disable the /v1 brute-force/flood protection.
  if (!Number.isFinite(n) || n < 0 || n > MAX_ENV_RPM) return DEFAULT_RPM;
  return Math.floor(n);
}

function parseRequestBodyLimitBytes(): number {
  const raw = process.env.REQUEST_BODY_LIMIT_MB;
  if (raw === undefined || raw.trim() === '') return DEFAULT_REQUEST_BODY_LIMIT_MB * 1024 * 1024;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return DEFAULT_REQUEST_BODY_LIMIT_MB * 1024 * 1024;
  return Math.floor(n) * 1024 * 1024;
}

/** Validate a listen port env var (#235): an integer 1..65535, or fallback
 *  when unset. Throws an operator-facing message naming the env var instead
 *  of letting listen() die with ERR_SOCKET_BAD_PORT. */
export function parseListenPort(
  raw: string | number | undefined,
  fallback: number,
  label = 'PORT',
): number {
  if (raw === undefined) return fallback;
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error(`${label}=${raw} is not a valid port (expected an integer between 1 and 65535)`);
  }
  return n;
}

export interface Config {
  port: number | string;
  host: string;
  dbPath: string | null;
  dashboardOrigins: string[];
  clientDist: string | null;
  proxyRateLimitRpm: number;
  /** JSON body limit (bytes) for the LLM wire surfaces — see
   *  parseRequestBodyLimitBytes. REQUEST_BODY_LIMIT_MB overrides. */
  requestBodyLimitBytes: number;
  nodeEnv: string;
  serveStaticAssets: boolean;
  /**
   * Express `trust proxy` setting, parsed from TRUST_PROXY (#1024).
   * - false:        do not trust forwarded headers (default; direct callers
   *                 cannot spoof X-Forwarded-For).
   * - true:         trust all proxies (with a security warning).
   * - number:       trust that many hops counted from the socket peer
   *                 (Express's `trust proxy: 1` idiom for one proxy in front).
   * - string[]:     trust only these proxy addresses/CIDRs.
   */
  trustProxy: boolean | number | string[];
  /**
   * Tri-state override for the CSP `upgrade-insecure-requests` directive (#682).
   * - undefined: auto — emit the directive only when the request arrived over
   *   TLS (or behind an HTTPS reverse proxy that forwarded X-Forwarded-Proto).
   * - true:      always emit (force HTTPS upgrade even on plain HTTP).
   * - false:     never emit (let HTTP LAN installs render the dashboard).
   */
  cspUpgradeInsecureRequests: boolean | undefined;
  /**
   * Extra Host-header names accepted by the DNS-rebinding guard (#1637),
   * parsed from ALLOWED_HOSTS (comma-separated). Empty (the default) leaves
   * the guard off. Once set, loopback (localhost / 127.0.0.1 / ::1 /
   * *.localhost) is always accepted on top of these names. A single `*` also
   * leaves the guard off.
   */
  allowedHosts: string[];
}

export function loadConfig(): Config {
  return {
    port: process.env.PORT ?? 3001,
    // Dual-stack ('::') by default so the dashboard is reachable over both IPv4
    // and IPv6 (e.g. IPv6-enabled Docker networks — #180). Hosts with IPv6
    // disabled fall back to IPv4-only below; HOST overrides the default outright.
    host: process.env.HOST ?? '::',
    dbPath: process.env.LIBREPOOL_DB_PATH?.trim() || null,
    dashboardOrigins: (process.env.DASHBOARD_ORIGINS ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean),
    clientDist: process.env.CLIENT_DIST ?? null,
    proxyRateLimitRpm: parseRateLimitRpm(),
    requestBodyLimitBytes: parseRequestBodyLimitBytes(),
    nodeEnv: resolveNodeEnv(),
    serveStaticAssets: true,
    trustProxy: parseTrustProxy(),
    // CSP_UPGRADE_INSECURE_REQUESTS: true|false forces the directive on/off;
    // unset (the default) leaves it on auto — emit only when the request is
    // already TLS or forwarded as https, so HTTP LAN installs still render.
    cspUpgradeInsecureRequests: parseCspUpgradeInsecureRequests(),
    allowedHosts: parseAllowedHosts(),
  };
}

// Parse ALLOWED_HOSTS (#1637). unset/empty → [] (guard off).
// Otherwise a comma-separated list of exact hostnames (case-insensitive) that
// the Host header may name, on top of the loopback default. A single '*'
// disables the guard entirely — the middleware reads that sentinel.
function parseAllowedHosts(): string[] {
  const raw = process.env.ALLOWED_HOSTS;
  if (raw === undefined || raw.trim() === '') return [];
  return raw
    .split(',')
    .map(s => s.trim().toLowerCase())
    .filter(Boolean);
}

// #1280: a real proxy chain is one or two hops; anything past this is a
// fat-fingered value, and Express treats a huge hop count as trust-all — a
// direct caller's spoofed X-Forwarded-For would become req.ip and defeat the
// per-IP rate limiters. Same guard rail idea as MAX_ENV_RPM (#340).
export const MAX_TRUST_PROXY_HOPS = 16;

// The named ranges proxy-addr expands for `trust proxy` (keys of its internal
// IP_RANGES map). They are valid TRUST_PROXY entries and must keep working.
const TRUST_PROXY_NAMED_RANGES = new Set(['loopback', 'linklocal', 'uniquelocal']);

/** Whether `entry` is an address/CIDR proxy-addr accepts: a bare IP, or an IP
 *  with a prefix in range (1..32 for IPv4, 1..128 for IPv6 — proxy-addr
 *  rejects /0 too). Returns the reason when it is not. */
function trustProxyEntryError(entry: string): string | null {
  const slash = entry.lastIndexOf('/');
  const address = slash === -1 ? entry : entry.slice(0, slash);
  const version = net.isIP(address);
  if (version === 0) return `"${entry}" is not an IP address or CIDR range`;
  if (slash === -1) return null;
  const prefix = entry.slice(slash + 1);
  const max = version === 6 ? 128 : 32;
  if (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > max) {
    return `"${entry}" has an out-of-range prefix (expected /1-${max} for IPv${version})`;
  }
  return null;
}

// Parse TRUST_PROXY (#1024). unset/empty/false → false (do not trust forwarded
// headers); true → trust all proxies; a non-negative integer → that many hops
// from the socket peer (so `TRUST_PROXY=1` means "one proxy in front", the
// Express idiom, not "trust everything"); otherwise a comma-separated list of
// proxy addresses/CIDRs → trust only those hops.
//
// #1280: every value is validated here, before it reaches `app.set('trust
// proxy', …)`. proxy-addr compiles the setting eagerly, so an unvalidated
// hostname or a bad CIDR used to crash boot with "invalid IP address: …" and
// no mention of TRUST_PROXY, and a huge hop count silently meant trust-all.
// Errors name the variable, like parseListenPort does for PORT (#235).
function parseTrustProxy(): boolean | number | string[] {
  const raw = process.env.TRUST_PROXY;
  if (raw === undefined || raw.trim() === '') return false;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === 'yes') return true;
  if (lower === 'false' || lower === 'no') return false;
  if (/^\d+$/.test(lower)) {
    const hops = Number(lower);
    if (hops > MAX_TRUST_PROXY_HOPS) {
      throw new Error(
        `TRUST_PROXY=${raw.trim()} is not a valid hop count (expected an integer between 0 and ` +
          `${MAX_TRUST_PROXY_HOPS}; a count that large would trust every hop, so set TRUST_PROXY=true ` +
          `if that is really what you want)`,
      );
    }
    return hops > 0 ? hops : false;
  }
  const addrs = raw.split(',').map(s => s.trim()).filter(Boolean);
  for (const entry of addrs) {
    if (TRUST_PROXY_NAMED_RANGES.has(entry.toLowerCase())) continue;
    const problem = trustProxyEntryError(entry);
    if (problem) {
      throw new Error(
        `TRUST_PROXY contains an invalid entry: ${problem} (expected a comma-separated list of IP ` +
          `addresses or CIDR ranges, e.g. "100.64.0.0/10,192.168.1.10")`,
      );
    }
  }
  return addrs.length > 0 ? addrs : false;
}

function parseCspUpgradeInsecureRequests(): boolean | undefined {
  const raw = process.env.CSP_UPGRADE_INSECURE_REQUESTS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  return undefined;
}
