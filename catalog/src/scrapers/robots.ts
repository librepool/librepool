/**
 * robots.txt handling for the per-provider scrapers.
 *
 * Before polling a provider's model-list URL, the scraper fetches
 * `<origin>/robots.txt` and skips the poll when the list path is disallowed
 * for the scraper's user-agent. This is the robots.txt exclusion protocol
 * (RFC 9309) as it applies to a polite poller:
 *
 *  - Groups are selected by User-agent: a group naming our user-agent wins
 *    over `User-agent: *`; if no group names us, the `*` groups apply.
 *  - Within the selected groups, Allow/Disallow are path patterns on the
 *    URL path: plain patterns are prefixes, `*` matches any sequence and a
 *    trailing `$` anchors the end (RFC 9309 §2.2.2). The longest matching
 *    pattern wins (an Allow longer than a Disallow re-allows that path).
 *    An empty Disallow allows everything.
 *  - No robots.txt (404/410, and other 4xx except 403/429) means "no
 *    restriction".
 *  - A 5xx or 429 robots.txt response, a 403 access-denied response, or a
 *    network failure is treated as DISALLOWED (fail closed): the poll is
 *    skipped and retried on the next run rather than polling a host whose
 *    current rules we could not read.
 *
 * Note on scope: robots.txt governs crawling for indexing. The providers'
 * `/v1/models` endpoints are public, documented APIs that the router itself
 * calls — and several hosts disallow `/v1/` precisely to keep API responses
 * out of search indexes, not to forbid API clients. This module does not
 * second-guess that: a Disallow is a skip, full stop. The per-host
 * consequences are recorded in catalog/docs/scrapers.md; re-enabling a
 * disallowed poll needs a documented operator decision, not a flag.
 */

export const SCRAPER_USER_AGENT = 'LibrePool-scraper/1.0';

/** Hard byte ceiling for a robots.txt body: real files are a few KiB; 512 KiB
 *  leaves room for large sites without letting a hostile host buffer forever. */
const MAX_ROBOTS_TXT_BYTES = 512 * 1024;

class RobotsBodyTooLargeError extends Error {}

/** Read robots.txt with a hard byte ceiling, cancelling the stream on overflow. */
async function readRobotsTxt(res: Response): Promise<string> {
  const declared = Number(res.headers?.get?.('content-length') ?? '');
  if (Number.isFinite(declared) && declared > MAX_ROBOTS_TXT_BYTES) {
    await res.body?.cancel().catch(() => {});
    throw new RobotsBodyTooLargeError();
  }
  const body = res.body;
  if (!body || typeof body.getReader !== 'function') {
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > MAX_ROBOTS_TXT_BYTES)
      throw new RobotsBodyTooLargeError();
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
      if (total > MAX_ROBOTS_TXT_BYTES) throw new RobotsBodyTooLargeError();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString(
    'utf8',
  );
}

/** Thrown by a poll when the provider's robots.txt disallows the list URL. */
export class RobotsDisallowedError extends Error {
  readonly listUrl: string;
  readonly robotsUrl: string;

  constructor(listUrl: string, robotsUrl: string, reason: string) {
    super(
      `robots.txt disallows polling ${listUrl}: ${reason} (see ${robotsUrl})`,
    );
    this.name = 'RobotsDisallowedError';
    this.listUrl = listUrl;
    this.robotsUrl = robotsUrl;
  }
}

export interface RobotsRules {
  /** Disallow path prefixes that apply to us (in file order). */
  disallows: string[];
  /** Allow path prefixes that apply to us (in file order). */
  allows: string[];
}

/**
 * Parse a robots.txt body into the rules that apply to `userAgent`.
 * Matching is case-insensitive on the agent token; the agent token is
 * matched as a prefix of the User-agent value (per RFC 9309 §2.3.1), so
 * `LibrePool-scraper` matches a `User-agent: LibrePool-scraper` group.
 * Unknown directives, comments (`# …`), and blank lines are ignored.
 */
export function parseRobotsTxt(
  text: string,
  userAgent: string = SCRAPER_USER_AGENT,
): RobotsRules {
  interface Group {
    agents: string[];
    disallows: string[];
    allows: string[];
  }
  const groups: Group[] = [];
  let current: Group | null = null;

  const agentToken = userAgent.split('/')[0].trim().toLowerCase();

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const colon = line.indexOf(':');
    if (colon === -1) continue;
    const field = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (field === 'user-agent') {
      const token = value.toLowerCase();
      // A bare `User-agent:` line names no crawler. While consecutive
      // User-agent lines are still collecting (current has no rules), ignore
      // it; once rules have started, begin a fresh agentless group so its
      // rules stay inert instead of leaking into the previous group or
      // prefix-matching every agent.
      if (token === '') {
        if (
          !current ||
          current.disallows.length > 0 ||
          current.allows.length > 0
        ) {
          current = { agents: [], disallows: [], allows: [] };
          groups.push(current);
        }
        continue;
      }
      // A new User-agent line after rules starts a new group, unless the
      // previous group has no rules yet (consecutive User-agent lines
      // belong to the same group).
      if (
        !current ||
        current.disallows.length > 0 ||
        current.allows.length > 0
      ) {
        current = { agents: [], disallows: [], allows: [] };
        groups.push(current);
      }
      current.agents.push(token);
    } else if (field === 'disallow' && current) {
      if (value !== '') current.disallows.push(value);
    } else if (field === 'allow' && current) {
      current.allows.push(value);
    }
    // Crawl-delay, Sitemap, Host, Content-Signal, etc. are ignored.
  }

  const matches = (group: Group): boolean =>
    group.agents.some(
      (a) => a === '*' || a === agentToken || agentToken.startsWith(a),
    );

  const named = groups.filter((g) =>
    g.agents.some(
      (a) => a !== '*' && (a === agentToken || agentToken.startsWith(a)),
    ),
  );
  const applicable =
    named.length > 0 ? named : groups.filter((g) => g.agents.includes('*'));

  const disallows: string[] = [];
  const allows: string[] = [];
  for (const g of applicable) {
    if (matches(g)) {
      disallows.push(...g.disallows);
      allows.push(...g.allows);
    }
  }
  return { disallows, allows };
}

function ruleMatches(pathname: string, rule: string): boolean {
  if (rule === '') return false;
  if (!/[*$]/.test(rule)) return pathname.startsWith(rule);
  const anchored = rule.endsWith('$');
  const body = anchored ? rule.slice(0, -1) : rule;
  const source = body
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*');
  return new RegExp(`^${source}${anchored ? '$' : ''}`).test(pathname);
}

function longestRuleMatch(
  pathname: string,
  rules: string[],
): { rule: string; length: number } | null {
  let best: { rule: string; length: number } | null = null;
  for (const rule of rules) {
    if (ruleMatches(pathname, rule) && (!best || rule.length > best.length)) {
      best = { rule, length: rule.length };
    }
  }
  return best;
}

/**
 * Longest-match rule: the longest Allow/Disallow pattern that matches the
 * path wins; ties go to Allow. No matching rule means allowed.
 */
export function isPathAllowed(pathname: string, rules: RobotsRules): boolean {
  const allow = longestRuleMatch(pathname, rules.allows);
  const disallow = longestRuleMatch(pathname, rules.disallows);
  if (!allow && !disallow) return true;
  return !disallow || (allow !== null && allow.length >= disallow.length);
}

export interface RobotsCheckResult {
  allowed: boolean;
  /** Human-readable reason, used in the scrape report. */
  reason: string;
}

/**
 * Fetch `<origin>/robots.txt` for `listUrl` and decide whether the poll may
 * proceed. Returns (never throws) except for a fetch that rejects, which is
 * reported as disallowed (fail closed — see the module docstring).
 */
export async function checkRobotsTxt(
  listUrl: string,
  fetchImpl: typeof fetch = fetch,
  userAgent: string = SCRAPER_USER_AGENT,
): Promise<RobotsCheckResult> {
  const url = new URL(listUrl);
  const robotsUrl = `${url.origin}/robots.txt`;
  let res: Response;
  try {
    res = await fetchImpl(robotsUrl, {
      headers: { 'User-Agent': userAgent, Accept: 'text/plain' },
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return {
      allowed: false,
      reason: `robots.txt fetch failed (${err instanceof Error ? err.message : String(err)}) — poll skipped, will retry next run`,
    };
  }
  if (!res.ok) {
    // 4xx (except 403/429) means robots.txt is unavailable: no restriction.
    if (
      res.status >= 400 &&
      res.status < 500 &&
      res.status !== 403 &&
      res.status !== 429
    ) {
      return { allowed: true, reason: `no robots.txt (HTTP ${res.status})` };
    }
    // 5xx/429 are unreachable (RFC 9309 fail closed); 403 is present but
    // access denied — skip rather than read either as allow-all.
    return {
      allowed: false,
      reason: `${res.status === 403 ? 'robots.txt access denied' : 'robots.txt unavailable'} (HTTP ${res.status}) — poll skipped, will retry next run`,
    };
  }
  let text: string;
  try {
    text = await readRobotsTxt(res);
  } catch (err) {
    if (err instanceof RobotsBodyTooLargeError) {
      return {
        allowed: false,
        reason:
          'robots.txt is too large to read safely — poll skipped, will retry next run',
      };
    }
    throw err;
  }
  const rules = parseRobotsTxt(text, userAgent);
  const pathname = url.pathname;
  if (isPathAllowed(pathname, rules)) {
    return { allowed: true, reason: 'robots.txt allows this path' };
  }
  const matched = longestRuleMatch(pathname, rules.disallows)?.rule ?? '';
  return {
    allowed: false,
    reason: `robots.txt disallows ${pathname} (matched Disallow: ${matched})`,
  };
}
