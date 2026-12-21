/** The only pages allowed to load inside a desktop window. Both windows carry
 *  preload bridges that include session minting and update installation, so
 *  any other page — including another local app on a different 127.0.0.1 port,
 *  or a redirect hop — must stay out of the window. Pure so it is unit-testable
 *  without Electron. */
export interface NavigationPolicy {
  /** Exact dashboard origin: `http://127.0.0.1:<resolvedPort>`. */
  dashboardOrigin: string;
  /** Exact popover page URL: `file:///.../renderer/popover.html`. */
  popoverFileUrl: string;
}

function parseUrl(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

export function isDashboardLocation(
  rawUrl: string,
  dashboardOrigin: string,
): boolean {
  const url = parseUrl(rawUrl);
  const origin = parseUrl(dashboardOrigin);
  if (!url || !origin) return false;
  // Parsing normalizes scheme/host case, so `HTTP://127.0.0.1:<port>` matches;
  // a trailing-dot host (`127.0.0.1.`) is a different origin and does not.
  // Comparing origins also rejects userinfo forms such as
  // `http://127.0.0.1:<port>@evil.example`, whose origin is evil.example.
  return url.origin === origin.origin;
}

export function isPopoverLocation(
  rawUrl: string,
  popoverFileUrl: string,
): boolean {
  const url = parseUrl(rawUrl);
  const expected = parseUrl(popoverFileUrl);
  if (!url || !expected) return false;
  if (url.protocol !== 'file:' || expected.protocol !== 'file:') return false;
  return url.href === expected.href;
}

export function isAllowedInWindowUrl(
  rawUrl: string,
  policy: NavigationPolicy,
): boolean {
  return (
    isDashboardLocation(rawUrl, policy.dashboardOrigin) ||
    isPopoverLocation(rawUrl, policy.popoverFileUrl)
  );
}

function isExternalHttpUrl(rawUrl: string): boolean {
  const url = parseUrl(rawUrl);
  return (
    url !== null && (url.protocol === 'http:' || url.protocol === 'https:')
  );
}

/** The URL to hand to `shell.openExternal`, or null when the target is
 *  allowed in-window or is not an http(s) URL (which must never reach the OS). */
export function externalUrlFor(
  rawUrl: string,
  policy: NavigationPolicy,
): string | null {
  if (isAllowedInWindowUrl(rawUrl, policy)) return null;
  return isExternalHttpUrl(rawUrl) ? rawUrl : null;
}
