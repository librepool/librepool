// In-app updates for the packaged desktop app, on top of electron-updater.
//
// The release workflow already publishes what the updater reads: latest.yml,
// latest-mac.yml and latest-linux.yml next to the installers, plus the mac
// .zip (Squirrel.Mac installs from the zip, never the dmg). This module owns the
// whole lifecycle — check, download, install — and hands one serialisable state
// to every surface that shows it: the dashboard (through the preload bridge),
// the tray menu and the native dialogs.
//
// Nothing is downloaded or installed without the user asking, with one
// exception they opt into: when the dashboard's "Check for updates
// automatically" setting is on, a found update is fetched in the background and
// the app says it is ready. It still never restarts on its own — agents are
// routed through this process, and a restart drops their in-flight requests.
import { app, BrowserWindow, dialog, Notification, shell } from 'electron';
import electronUpdater from 'electron-updater';
import { dt, type NativeLocale } from './i18n.js';
import {
  updateFeedUrl,
  updateSupport,
  updaterProxy,
  type UpdateState,
} from './update-support.js';

export type { UpdateState };

const { autoUpdater } = electronUpdater;

const RELEASES_URL = 'https://github.com/librepool/librepool/releases/latest';
// The Store's own page for this app: Store installs get their updates there.
const STORE_URL = 'ms-windows-store://pdp/?productid=9PBN6G8K2B7F';
const BACKGROUND_INTERVAL_MS = 6 * 60 * 60 * 1000;
const FIRST_BACKGROUND_CHECK_MS = 60 * 1000;

/** Upper bound for one update check, covering both the proxy setup and
 *  electron-updater's request to the feed (#1666). electron-updater has no
 *  built-in timeout, so a stalled proxy or an unreachable GitHub leaves the
 *  promise pending forever and the Updates dialog spinning on "Checking".
 *  Overridable so tests can use a short deadline. */
let CHECK_TIMEOUT_MS = 30_000;

export function _setCheckTimeoutMsForTests(ms: number): void {
  CHECK_TIMEOUT_MS = ms;
}

/** Reject with a timeout error after `ms`, leaving the underlying promise
 *  running (electron-updater cannot be cancelled from outside; its late
 *  events/result are ignored by the check-token guard below). */
function withCheckTimeout<T>(
  p: Promise<T>,
  what: string,
  onTimeout?: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout?.();
      reject(
        new Error(
          `${what} timed out after ${Math.round(CHECK_TIMEOUT_MS / 1000)}s`,
        ),
      );
    }, CHECK_TIMEOUT_MS);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

export interface UpdaterHooks {
  /** The dashboard's opt-in (settings table `update_check_enabled`). */
  autoCheckEnabled: () => boolean;
  /** Writes a database backup and returns its file name; runs before every
   *  install. Synchronous so it can also run inside 'before-quit'. */
  backupBeforeUpdate: () => string | null;
  getLocale: () => NativeLocale;
  /** The proxy URL the app's own requests use ('' for none); applied to the
   *  updater's session before every check and download (#1432). */
  outboundProxyUrl: () => string;
  /** Called on every state change, e.g. so the tray can relabel itself. */
  onChange?: (state: UpdateState) => void;
}

let state: UpdateState = { phase: 'idle' };
let hooks: UpdaterHooks | null = null;
let inFlight: Promise<UpdateState> | null = null;
// Each retry is a new generation. A timed-out check may still emit late
// electron-updater events (checking / available / not-available / error);
// events are only accepted while the current check is live and no older
// timed-out check is still running underneath.
let checkSeq = 0;
let latestCheckToken = 0;
let activeCheckToken: number | null = null;
const staleCheckTokens = new Set<number>();
const staleRawChecks = new Map<number, Promise<unknown>>();

function checkEventIsCurrent(): boolean {
  return activeCheckToken !== null && staleCheckTokens.size === 0;
}
// Set while a check runs in the background, so a found update is downloaded
// straight away instead of waiting for a click nobody is there to make.
let backgroundCheck = false;
// The step under way, so an 'error' event (which electron-updater emits for
// checks and downloads alike) can say which one failed.
let stage: 'check' | 'download' | 'install' = 'check';
// Set once the pre-install backup for the downloaded update has been written,
// so the Restart button and the quit that follows don't write it twice.
let backedUp = false;
// Set once Restart has handed over to electron-updater. On macOS Squirrel.Mac
// still has to fetch the update then, so the app stays open a little longer.
let installing = false;
// What useAppProxy last handed the session, so an unchanged setting is not
// re-applied (setProxy also drops the session's open connections).
let appliedProxy: string | null = null;
let proxyCredentials = { username: '', password: '' };

export function getUpdateState(): UpdateState {
  return state;
}

function setState(next: UpdateState): void {
  state = next;
  for (const window of BrowserWindow.getAllWindows()) {
    if (!window.isDestroyed())
      window.webContents.send('librepool:update-state', state);
  }
  hooks?.onChange?.(state);
}

/** Route the updater through the dashboard / env proxy when one is set, and
 *  back to the system settings when it is cleared. */
async function useAppProxy(): Promise<void> {
  const url = hooks?.outboundProxyUrl() ?? '';
  if (url === appliedProxy) return;
  const proxy = updaterProxy(url);
  try {
    await autoUpdater.netSession.setProxy(
      proxy ? { proxyRules: proxy.rules } : { mode: 'system' },
    );
    proxyCredentials = {
      username: proxy?.username ?? '',
      password: proxy?.password ?? '',
    };
    appliedProxy = url;
  } catch (err) {
    console.warn(
      '[updater] could not apply the proxy to the update session:',
      err,
    );
  }
}

export function message(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  // electron-updater errors can carry a whole HTTP response; the first line is
  // the part a person can act on. Cut in code units without splitting a
  // surrogate pair (emoji/CJK astral glyph at the boundary).
  const line = text.split('\n')[0];
  const cut = line.charCodeAt(299);
  return line.slice(0, cut >= 0xd800 && cut <= 0xdbff ? 299 : 300);
}

// Only promise an install on quit where one will happen.
function readyBody(locale: NativeLocale): string {
  return dt(
    locale,
    autoUpdater.autoInstallOnAppQuit
      ? 'updateReadyBody'
      : 'updateReadyBodyRestartOnly',
  );
}

export function initUpdater(options: UpdaterHooks): void {
  hooks = options;
  // A fresh initialisation starts with no check history (tests re-init the
  // module between cases; a real app calls this once before any check runs).
  checkSeq = 0;
  latestCheckToken = 0;
  activeCheckToken = null;
  staleCheckTokens.clear();
  staleRawChecks.clear();
  inFlight = null;
  const rawFeed = process.env.LIBREPOOL_UPDATE_FEED;
  const feed = updateFeedUrl(rawFeed, app.isPackaged);
  if (rawFeed) {
    if (app.isPackaged) {
      console.warn(
        '[updater] ignoring LIBREPOOL_UPDATE_FEED in a packaged build; updates use the release feed only.',
      );
    } else if (!feed) {
      console.warn(
        '[updater] ignoring LIBREPOOL_UPDATE_FEED: development feeds must use https or loopback http.',
      );
    }
  }
  const unsupported = updateSupport({
    isPackaged: app.isPackaged,
    platform: process.platform,
    execPath: process.execPath,
    appImage: process.env.APPIMAGE,
    feed: feed ?? undefined,
    productName: app.getName(),
    // Electron sets this when the app runs from an MSIX/AppX package.
    windowsStore: process.windowsStore === true,
  });
  if (unsupported) {
    state = unsupported;
    return;
  }

  if (feed) {
    autoUpdater.forceDevUpdateConfig = true;
    autoUpdater.setFeedURL({ provider: 'generic', url: feed });
  }
  autoUpdater.logger = console;
  autoUpdater.autoDownload = false;
  // A downloaded update installs on the next ordinary quit as well, so an
  // update the user never got round to restarting for still lands. Not on
  // macOS: with this on, Squirrel.Mac takes the update as soon as it is
  // downloaded and installs it whatever happens later, so a failed backup
  // could not stop it. There only the Restart button installs.
  autoUpdater.autoInstallOnAppQuit = process.platform !== 'darwin';

  autoUpdater.on('checking-for-update', () => {
    if (!checkEventIsCurrent()) return;
    setState({ phase: 'checking' });
  });
  autoUpdater.on('update-not-available', () => {
    if (!checkEventIsCurrent()) return;
    setState({ phase: 'current', checkedAt: new Date().toISOString() });
  });
  autoUpdater.on('update-available', (info) => {
    if (!checkEventIsCurrent()) return;
    setState({ phase: 'available', version: info.version });
    if (backgroundCheck) void downloadUpdate();
  });
  autoUpdater.on('download-progress', (progress) => {
    if (state.phase !== 'available' && state.phase !== 'downloading') return;
    setState({
      phase: 'downloading',
      version: state.version,
      percent: Math.floor(progress.percent),
    });
  });
  autoUpdater.on('update-downloaded', (info) => {
    installing = false;
    setState({ phase: 'ready', version: info.version });
    if (Notification.isSupported()) {
      const locale = options.getLocale();
      new Notification({
        title: dt(locale, 'updateReadyTitle', { version: info.version }),
        body: readyBody(locale),
      }).show();
    }
  });
  // Chromium asks for proxy credentials here rather than reading them from
  // the proxy rules.
  autoUpdater.on('login', (authInfo, callback) => {
    if (authInfo.isProxy && proxyCredentials.username)
      callback(proxyCredentials.username, proxyCredentials.password);
    // No arguments cancels the challenge, which Chromium reports as a 407.
    else (callback as () => void)();
  });
  autoUpdater.on('error', (err) => {
    // A check-stage error from a timed-out check must not overwrite a newer
    // check's state. Download/install errors belong to their own stages.
    if (stage === 'check' && !checkEventIsCurrent()) return;
    setState({ phase: 'error', during: stage, message: message(err) });
  });

  // A downloaded update also installs on an ordinary quit (autoInstallOnAppQuit);
  // that path must get the same backup the Restart button takes.
  app.on('before-quit', () => {
    if (
      !autoUpdater.autoInstallOnAppQuit ||
      state.phase !== 'ready' ||
      backedUp
    )
      return;
    try {
      backup();
    } catch (err) {
      // Same rule as installUpdate(). electron-updater re-reads this flag in its
      // 'quit' handler. macOS never gets here: the flag starts off there.
      autoUpdater.autoInstallOnAppQuit = false;
      console.warn(
        '[updater] backup before the quit-time install failed; quit-time install turned off:',
        err,
      );
    }
  });

  setTimeout(runBackgroundCheck, FIRST_BACKGROUND_CHECK_MS).unref();
  setInterval(runBackgroundCheck, BACKGROUND_INTERVAL_MS).unref();
}

function runBackgroundCheck(): void {
  if (!hooks?.autoCheckEnabled()) return;
  if (state.phase === 'downloading' || state.phase === 'ready') return;
  backgroundCheck = true;
  void checkForUpdates().finally(() => {
    backgroundCheck = false;
  });
}

export function checkForUpdates(): Promise<UpdateState> {
  if (
    state.phase === 'unsupported' ||
    state.phase === 'downloading' ||
    state.phase === 'ready'
  ) {
    return Promise.resolve(state);
  }
  if (inFlight) return inFlight;
  stage = 'check';
  const token = ++checkSeq;
  latestCheckToken = token;
  activeCheckToken = token;
  // Set the spinner immediately: a retried check may share an older, already
  // timed-out check that is still running inside electron-updater, and that
  // old check's events are ignored until it settles.
  setState({ phase: 'checking' });
  // Both the proxy setup and the feed request are bounded: a stalled proxy or
  // an unreachable feed used to leave this pending forever (#1666).
  let attempt: Promise<UpdateState>;
  attempt = withCheckTimeout(useAppProxy(), 'applying the update proxy', () => {
    if (activeCheckToken === token) activeCheckToken = null;
  })
    .then(() => {
      const raw = autoUpdater.checkForUpdates();
      // If electron-updater hands back the same in-flight check (it dedupes
      // concurrent calls), that check is now the active one too.
      for (const [staleToken, staleRaw] of staleRawChecks) {
        if (staleRaw === raw) {
          staleRawChecks.delete(staleToken);
          staleCheckTokens.delete(staleToken);
        }
      }
      const settleRaw = () => {
        staleCheckTokens.delete(token);
        staleRawChecks.delete(token);
      };
      raw.then(settleRaw, settleRaw);
      return withCheckTimeout(raw, 'checking for updates', () => {
        if (activeCheckToken !== token) return;
        activeCheckToken = null;
        staleCheckTokens.add(token);
        staleRawChecks.set(token, raw);
      });
    })
    .then(() => {
      // Every surface shows 'idle' and 'checking' as a spinner, so a settled
      // check must not leave the state there (#2168). electron-updater resolves
      // with null and no event at all when it counts itself inactive.
      if (
        token === latestCheckToken &&
        (state.phase === 'idle' || state.phase === 'checking')
      ) {
        setState({
          phase: 'error',
          during: 'check',
          message: 'The update check ended without an answer',
        });
      }
      return state;
    })
    .catch((err) => {
      if (token === latestCheckToken) {
        setState({ phase: 'error', during: 'check', message: message(err) });
      }
      return state;
    })
    .finally(() => {
      if (activeCheckToken === token) activeCheckToken = null;
      if (inFlight === attempt) inFlight = null;
    });
  inFlight = attempt;
  return inFlight;
}

export async function downloadUpdate(): Promise<UpdateState> {
  if (state.phase !== 'available') return state;
  stage = 'download';
  setState({ phase: 'downloading', version: state.version, percent: 0 });
  try {
    // The proxy step gets the same bound as the check (it can stall the same
    // way); the download itself is intentionally unbounded — a full installer
    // on a slow link legitimately takes minutes.
    await withCheckTimeout(useAppProxy(), 'applying the update proxy');
    await autoUpdater.downloadUpdate();
  } catch (err) {
    setState({ phase: 'error', during: 'download', message: message(err) });
  }
  return state;
}

function backup(): void {
  if (state.phase !== 'ready') return;
  const file = hooks?.backupBeforeUpdate();
  backedUp = true;
  if (file)
    console.log(
      `[updater] backed up the database to ${file} before installing v${state.version}`,
    );
}

/** Back the database up, then quit, install and relaunch. */
export async function installUpdate(): Promise<UpdateState> {
  if (state.phase !== 'ready' || installing) return state;
  stage = 'install';
  try {
    backup();
  } catch (err) {
    // A failed backup must not install over data it could not save, now or on
    // the next quit (before-quit skips the backup once the phase is 'error').
    autoUpdater.autoInstallOnAppQuit = false;
    setState({
      phase: 'error',
      during: 'install',
      message: `Backup before update failed: ${message(err)}`,
    });
    return state;
  }
  installing = true;
  // Let the IPC reply reach the renderer before the process starts to quit.
  setImmediate(() => autoUpdater.quitAndInstall(false, true));
  return state;
}

/** Tray → "Check for Updates…": the same lifecycle with native dialogs. */
export async function checkFromTray(): Promise<void> {
  const locale = hooks?.getLocale() ?? 'en';
  try {
    if (state.phase === 'unsupported') {
      await shell.openExternal(
        state.reason === 'store' ? STORE_URL : RELEASES_URL,
      );
      return;
    }
    if (state.phase === 'ready') {
      await offerRestart(locale, state.version);
      return;
    }
    const result = await checkForUpdates();
    if (result.phase === 'current') {
      await dialog.showMessageBox({
        type: 'info',
        message: dt(locale, 'upToDate', { version: app.getVersion() }),
      });
    } else if (result.phase === 'available') {
      const { response } = await dialog.showMessageBox({
        type: 'info',
        message: dt(locale, 'updateAvailable', { version: result.version }),
        detail: dt(locale, 'updateAvailableDetail', {
          current: app.getVersion(),
        }),
        buttons: [
          dt(locale, 'downloadUpdate'),
          dt(locale, 'releaseNotes'),
          dt(locale, 'later'),
        ],
        defaultId: 0,
        cancelId: 2,
      });
      if (response === 0) {
        const downloaded = await downloadUpdate();
        if (downloaded.phase === 'ready')
          await offerRestart(locale, downloaded.version);
      } else if (response === 1) {
        await shell.openExternal(RELEASES_URL);
      }
    } else if (result.phase === 'error') {
      dialog.showErrorBox(dt(locale, 'updateFailed'), result.message);
    }
  } catch (err) {
    // A machine with no URL handler (openExternal) or a dialog torn down while
    // quitting (showMessageBox) rejects these promises. Unhandled, the process
    // safety net treats that as fatal and exits the desktop app; surface the
    // failure the same way the check's error phase does instead.
    console.warn('[updater] tray update action failed:', err);
    try {
      dialog.showErrorBox(dt(locale, 'updateFailed'), message(err));
    } catch {
      // The dialog itself may be unavailable during shutdown; the warning is enough.
    }
  }
}

async function offerRestart(
  locale: NativeLocale,
  version: string,
): Promise<void> {
  const { response } = await dialog.showMessageBox({
    type: 'info',
    message: dt(locale, 'updateReadyTitle', { version }),
    detail: readyBody(locale),
    buttons: [dt(locale, 'restartToUpdate'), dt(locale, 'later')],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) await installUpdate();
}
