// Pure helpers for updater.ts, kept free of Electron imports so they can be
// unit-tested in plain Node.
import fs from 'node:fs';
import path from 'node:path';

export type UpdateState =
  | { phase: 'unsupported'; reason: 'dev' | 'package' | 'store' }
  | { phase: 'idle' }
  | { phase: 'checking' }
  | { phase: 'current'; checkedAt: string }
  | { phase: 'available'; version: string }
  | { phase: 'downloading'; version: string; percent: number }
  | { phase: 'ready'; version: string }
  /** `during` says which step failed, so the UI can word it ("could not check" vs "could not install"). */
  | {
      phase: 'error';
      during: 'check' | 'download' | 'install';
      message: string;
    };

function isLoopbackHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (host === 'localhost' || host === '::1') return true;
  const match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  return match !== null && match.slice(1).every((part) => Number(part) <= 255);
}

/**
 * Resolve the dev-only LIBREPOOL_UPDATE_FEED override (#372). Packaged builds
 * ignore it entirely; unpackaged builds accept only https or loopback http
 * (the local test feeds). Returns the trimmed feed URL, or null when ignored.
 */
export function updateFeedUrl(
  feed: string | undefined,
  isPackaged: boolean,
): string | null {
  if (isPackaged || !feed) return null;
  const trimmed = feed.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (!url.hostname) return null;
  if (url.protocol === 'https:') return trimmed;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return trimmed;
  return null;
}

/**
 * Whether this copy of the app can replace itself. Only an installed build
 * can: the Windows NSIS install (it ships an uninstaller next to the exe; the
 * portable .zip does not), a mac .app that is not running from the mounted dmg,
 * and the Linux AppImage. deb/rpm/tar.xz belong to the package manager.
 * LIBREPOOL_UPDATE_FEED lets an unpackaged build exercise the real flow against
 * a local https/loopback-http feed during development; packaged builds ignore
 * it (#372). A Microsoft Store (MSIX) install never updates itself: the Store
 * signs, ships and installs every update (#1933).
 */
export function updateSupport(
  env: {
    isPackaged: boolean;
    platform: NodeJS.Platform;
    execPath: string;
    appImage?: string;
    feed?: string;
    productName: string;
    windowsStore?: boolean;
  },
  exists: (file: string) => boolean = fs.existsSync,
): UpdateState | null {
  if (env.windowsStore) return { phase: 'unsupported', reason: 'store' };
  if (!env.isPackaged) {
    return updateFeedUrl(env.feed, false)
      ? null
      : { phase: 'unsupported', reason: 'dev' };
  }
  if (env.platform === 'darwin') {
    return env.execPath.startsWith('/Volumes/')
      ? { phase: 'unsupported', reason: 'package' }
      : null;
  }
  if (env.platform === 'win32') {
    const uninstaller = path.join(
      path.dirname(env.execPath),
      `Uninstall ${env.productName}.exe`,
    );
    return exists(uninstaller)
      ? null
      : { phase: 'unsupported', reason: 'package' };
  }
  if (env.platform === 'linux')
    return env.appImage ? null : { phase: 'unsupported', reason: 'package' };
  return { phase: 'unsupported', reason: 'package' };
}

/**
 * Turn the app's outbound proxy URL into what Electron's session.setProxy
 * takes (#1432). The updater runs on Chromium's network stack, which never
 * reads the dashboard proxy or HTTPS_PROXY, so on a network that only lets
 * traffic out through that proxy every check died with net::ERR_ABORTED while
 * curl (and the rest of the app) went through fine. Chromium takes the
 * credentials separately, through the updater's 'login' event, so they are
 * split off here. Returns null for an empty or unparseable URL, which leaves
 * the session on the system proxy settings.
 */
function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function updaterProxy(
  url: string,
): { rules: string; username: string; password: string } | null {
  if (!url) return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  // Chromium knows socks4/socks5 and always resolves names through a SOCKS
  // proxy, so the "a"/"h" (remote DNS) spellings map onto the plain ones.
  const scheme =
    (
      {
        'socks5h:': 'socks5',
        'socks:': 'socks5',
        'socks4a:': 'socks4',
      } as Record<string, string>
    )[parsed.protocol] ?? parsed.protocol.slice(0, -1);
  if (
    !['http', 'https', 'socks4', 'socks5'].includes(scheme) ||
    !parsed.hostname
  )
    return null;
  const port =
    parsed.port ||
    (scheme === 'https' ? '443' : scheme === 'http' ? '80' : '1080');
  return {
    rules: `${scheme}://${parsed.host.replace(/:\d+$/, '')}:${port}`,
    username: safeDecode(parsed.username),
    password: safeDecode(parsed.password),
  };
}
