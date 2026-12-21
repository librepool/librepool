import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  app,
  dialog,
  ipcMain,
  clipboard,
  nativeTheme,
  net,
  screen,
  type Tray,
} from 'electron';
import {
  startServer,
  ensureSessionToken,
  getUnifiedApiKey,
  isAutoUpdateCheckEnabled,
  backupBeforeUpdate,
  outboundProxyUrl,
  setCatalogFallbackFetch,
} from './server.mjs';
import { loadConfig, saveConfig, setDataDir } from './config.js';
import { installFileLogger } from './logger.js';
import { buildTray, refreshTrayLocale, refreshTrayMenu } from './tray.js';
import { trayIsInMenuBar } from './tray-visibility.js';
import { shouldOpenDashboardOnLaunch } from './tray-platform.js';
import { registerAgentSetup } from './agent-setup.js';
import { getDashboardWindow, openDashboard } from './window.js';
import { todaySummary, hourlyRequests } from './stats.js';
import {
  normalizeLocale,
  nativeStrings,
  dt,
  type NativeLocale,
} from './i18n.js';
import { resolveBootThemeChoice, type ThemeChoice } from './theme-choice.js';
import { installGpuRecovery } from './gpu-recovery-host.js';
import {
  initUpdater,
  getUpdateState,
  checkForUpdates,
  downloadUpdate,
  installUpdate,
  checkFromTray,
} from './updater.js';
import { gatewayBaseUrl, parseBaseUrlKind } from './base-urls.js';
import { attachExternalLinkHandlers } from './external-links.js';
import { resolveSessionToken } from './session-token.js';
import {
  externalUrlFor,
  isAllowedInWindowUrl,
  type NavigationPolicy,
} from './navigation.js';
import {
  guardIpcHandler,
  isTrustedIpcSender,
  type IpcTrustContext,
} from './ipc-guard.js';
import { POPOVER_FILE_URL, getPopoverWindow } from './popover.js';

// Deprecated FreeLLMAPI-era names for the desktop-only variables, accepted
// for one release (new LIBREPOOL_* name wins when both are set).
for (const [oldName, newName] of [
  ['FREEAPI_SHOT', 'LIBREPOOL_SHOT'],
  ['FREEAPI_THEME', 'LIBREPOOL_THEME'],
  ['FREEAPI_REPO', 'LIBREPOOL_REPO'],
  ['FREEAPI_LOCALE', 'LIBREPOOL_LOCALE'],
  ['FREEAPI_UPDATE_FEED', 'LIBREPOOL_UPDATE_FEED'],
] as const) {
  if (process.env[oldName] !== undefined) {
    if (process.env[newName] === undefined)
      process.env[newName] = process.env[oldName] as string;
    console.warn(`[config] ${oldName} is deprecated; use ${newName} instead.`);
  }
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 31415;

// Lean posture: one instance, menu-bar only. GPU stays ON — vibrancy
// (the popover/dashboard glass) needs GPU compositing; with hardware
// acceleration disabled, transparent windows render an opaque white.
app.setName('LibrePool');
// Before the single-instance lock, which is keyed on this folder.
setDataDir();

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  // Before anything else can print: a packaged app has no attached stdout, so
  // without this the server's console output — the password-reset code above
  // all (#824) — is written nowhere the user can read it.
  installFileLogger();

  // Before 'ready': GPU switches only take effect if set now (#1759).
  installGpuRecovery();

  let resolvedPort = DEFAULT_PORT;
  let sessionToken = '';
  // The dashboard owns the theme (its Settings dialog); the popover and the
  // window vibrancy follow. The persisted choice may be 'system', in which
  // case themeSource is handed back to the OS so the dashboard's
  // prefers-color-scheme tracks live appearance changes; `theme` is always
  // the resolved dark/light the popover snapshot needs.
  let themeChoice: ThemeChoice = resolveBootThemeChoice(
    process.env.LIBREPOOL_THEME,
    loadConfig().theme,
  ); // env is the dev-only screenshot override
  nativeTheme.themeSource = themeChoice;
  let theme: 'dark' | 'light' =
    themeChoice === 'system'
      ? nativeTheme.shouldUseDarkColors
        ? 'dark'
        : 'light'
      : themeChoice;
  // With a 'system' choice the OS can flip appearance while the dashboard
  // window (and its reporting preload) is closed — track it here too.
  nativeTheme.on('updated', async () => {
    if (themeChoice !== 'system') return;
    const next = nativeTheme.shouldUseDarkColors ? 'dark' : 'light';
    if (next === theme) return;
    theme = next;
    const { getPopoverWindow } = await import('./popover.js');
    getPopoverWindow()?.webContents.send('librepool:refresh');
  });
  // The dashboard also owns the language (its ⋯-menu selector); the native tray
  // menu and popover follow via the same mirror-and-persist pattern as the theme.
  let locale: NativeLocale = normalizeLocale(
    (process.env.LIBREPOOL_LOCALE as string | undefined) ?? loadConfig().locale,
  );

  app.on('second-instance', () => {
    if (sessionToken) openDashboard(resolvedPort, sessionToken);
  });

  // Reopening a *running* app on macOS — double-clicking it in Finder, clicking
  // its Dock icon — is delivered as 'activate'. LaunchServices activates the
  // live process instead of starting a second one, so 'second-instance' above
  // never fires for it. Without this handler a user whose tray icon is hidden
  // or clipped by the menu bar has no way back into the UI at all (#807).
  app.on('activate', () => {
    if (sessionToken) openDashboard(resolvedPort, sessionToken);
  });

  // The app lives in the tray; closing the dashboard window must not quit.
  app.on('window-all-closed', () => {});

  // Every window is a view onto the local dashboard (or the popover file), so
  // anything outside that exact policy belongs in the system browser. Without
  // a window-open handler, target="_blank" links (e.g. "Get API key" on the Keys
  // page) spawn a bare child window that inherits our preload and renders blank
  // (#304) — deny the window and hand the URL to the OS instead. Only http(s)
  // ever reaches openExternal.
  const navigationPolicy = (): NavigationPolicy => ({
    dashboardOrigin: `http://127.0.0.1:${resolvedPort}`,
    popoverFileUrl: POPOVER_FILE_URL,
  });
  app.on('web-contents-created', (_event, contents) => {
    attachExternalLinkHandlers(
      contents,
      (url) => externalUrlFor(url, navigationPolicy()) !== null,
      (url) => isAllowedInWindowUrl(url, navigationPolicy()),
    );
  });

  registerAgentSetup({
    port: () => resolvedPort,
    key: getUnifiedApiKey,
    dashboard: getDashboardWindow,
  });

  // Privileged IPC must come from the expected window's main frame on the exact
  // dashboard origin or popover file URL; preloads are attached to whatever
  // loads in a window, so the handler trusts the sender, not the bridge.
  const ipcTrust: IpcTrustContext = {
    dashboardOrigin: () => `http://127.0.0.1:${resolvedPort}`,
    popoverFileUrl: POPOVER_FILE_URL,
    dashboardWebContents: () => {
      const win = getDashboardWindow();
      return win && !win.isDestroyed() ? win.webContents : null;
    },
    popoverWebContents: () => {
      const win = getPopoverWindow();
      return win && !win.isDestroyed() ? win.webContents : null;
    },
  };

  // ── popover IPC ──────────────────────────────────────────────────────────
  ipcMain.handle(
    'librepool:snapshot',
    guardIpcHandler('popover', ipcTrust, () => {
      const s = todaySummary();
      return {
        port: resolvedPort,
        requests: s.requests,
        tokens: s.tokens,
        lastModel: s.lastModel,
        successRate: s.successRate,
        hourly: hourlyRequests(),
        loginItem: app.getLoginItemSettings().openAtLogin,
        version: app.getVersion(),
        theme,
        locale,
        // The popover renderer is a file:// page with no access to the desktop
        // i18n module, so ship it the resolved string bundle for the active locale.
        strings: nativeStrings(locale),
      };
    }),
  );
  ipcMain.on('librepool:theme-changed', async (event, raw: unknown) => {
    if (!isTrustedIpcSender(event, 'dashboard', ipcTrust)) return;
    // Older preloads sent the bare resolved string; current ones send
    // { resolved, choice } so a 'system' choice can reach nativeTheme.
    const payload =
      typeof raw === 'string'
        ? { resolved: raw }
        : ((raw ?? {}) as { resolved?: unknown; choice?: unknown });
    const resolved = payload.resolved;
    if (resolved !== 'dark' && resolved !== 'light') return;
    const choice: 'dark' | 'light' | 'system' =
      payload.choice === 'system' ? 'system' : resolved;
    if (resolved === theme && choice === themeChoice) return;
    theme = resolved;
    themeChoice = choice;
    saveConfig({ ...loadConfig(), theme: themeChoice });
    // Flips the vibrancy materials (popover glass + dashboard backdrop);
    // 'system' delegates to the OS appearance.
    nativeTheme.themeSource = themeChoice;
    const { getPopoverWindow } = await import('./popover.js');
    getPopoverWindow()?.webContents.send('librepool:refresh');
  });
  ipcMain.on('librepool:locale-changed', async (event, raw: unknown) => {
    if (!isTrustedIpcSender(event, 'dashboard', ipcTrust)) return;
    const next = normalizeLocale(raw);
    if (next === locale) return;
    locale = next;
    saveConfig({ ...loadConfig(), locale });
    refreshTrayLocale(locale);
    // Re-label the popover if it's open (snapshot now carries the new strings).
    const { getPopoverWindow } = await import('./popover.js');
    getPopoverWindow()?.webContents.send('librepool:refresh');
  });
  ipcMain.handle(
    'librepool:open-dashboard',
    guardIpcHandler('popover', ipcTrust, () =>
      openDashboard(resolvedPort, sessionToken),
    ),
  );
  ipcMain.handle(
    'librepool:copy-base-url',
    guardIpcHandler('popover', ipcTrust, (_e, kind: unknown) =>
      clipboard.writeText(gatewayBaseUrl(resolvedPort, parseBaseUrlKind(kind))),
    ),
  );
  ipcMain.handle(
    'librepool:copy-api-key',
    guardIpcHandler('popover', ipcTrust, () =>
      clipboard.writeText(getUnifiedApiKey()),
    ),
  );
  ipcMain.handle(
    'librepool:get-login-item',
    guardIpcHandler(
      'dashboard',
      ipcTrust,
      () => app.getLoginItemSettings().openAtLogin,
    ),
  );
  ipcMain.handle(
    'librepool:set-login-item',
    guardIpcHandler('either', ipcTrust, (_e, open: boolean) =>
      app.setLoginItemSettings({ openAtLogin: open }),
    ),
  );
  ipcMain.handle(
    'librepool:quit',
    guardIpcHandler('popover', ipcTrust, () => app.quit()),
  );
  // Dashboard → the in-app updater (preload __LIBREPOOL_UPDATER__). Each call
  // returns the new state; progress arrives as 'librepool:update-state' events.
  ipcMain.handle(
    'librepool:update-state',
    guardIpcHandler('dashboard', ipcTrust, () => getUpdateState()),
  );
  ipcMain.handle(
    'librepool:update-check',
    guardIpcHandler('dashboard', ipcTrust, () => checkForUpdates()),
  );
  ipcMain.handle(
    'librepool:update-download',
    guardIpcHandler('dashboard', ipcTrust, () => downloadUpdate()),
  );
  ipcMain.handle(
    'librepool:update-install',
    guardIpcHandler('dashboard', ipcTrust, () => installUpdate()),
  );
  // Dashboard → the session for the hidden machine account (preload
  // __LIBREPOOL_SESSION__). The window never shows a login form: its account has
  // a random password nobody knows, so when the boot-time session is gone the
  // only sane answer is a new one. Later windows reuse the cached token instead
  // of minting another permanent sessions row (#151).
  ipcMain.handle(
    'librepool:session-token',
    guardIpcHandler('dashboard', ipcTrust, () => {
      sessionToken = resolveSessionToken(sessionToken, ensureSessionToken);
      return sessionToken;
    }),
  );

  // Flip the LAN-access flag and relaunch so the server rebinds (127.0.0.1 ↔
  // 0.0.0.0). Enabling shows a one-time warning: the API becomes reachable by
  // anything that can route to this machine, guarded only by the unified key.
  async function toggleLanAccess(): Promise<void> {
    const current = loadConfig().lanAccess ?? false;
    const enabling = !current;
    if (enabling) {
      const { response } = await dialog.showMessageBox({
        type: 'warning',
        // Button order is locale-independent: index 0 is Enable (translated)
        // and index 1 is the safe Cancel default, so response === 0 enables.
        buttons: [dt(locale, 'lanAccessEnable'), dt(locale, 'lanAccessCancel')],
        defaultId: 1,
        cancelId: 1,
        title: dt(locale, 'lanAccessTitle'),
        message: dt(locale, 'lanAccessMessage'),
        detail: dt(locale, 'lanAccessWarning', { port: resolvedPort }),
      });
      if (response !== 0) return;
    }
    saveConfig({ ...loadConfig(), lanAccess: enabling });
    app.relaunch();
    app.quit();
  }

  // macOS lays the status item out asynchronously; reading its bounds straight
  // after `new Tray()` can catch it before it has been placed.
  const TRAY_PROBE_DELAY_MS = 1500;

  // The app is menu-bar-only, so a tray macOS declines to show leaves it running
  // with no UI whatsoever — the silent failure behind #807. Say so in the log,
  // and once per version offer the ways in that do not need the icon.
  function reportHiddenTray(tray: Tray, port: number): void {
    let visible: boolean;
    try {
      visible = trayIsInMenuBar(tray.getBounds(), screen.getAllDisplays());
    } catch {
      return; // a diagnostic must never be the thing that breaks startup
    }
    if (visible) return;
    console.log(
      '[desktop] the menu bar is not showing our tray icon — see #807',
    );

    const cfg = loadConfig();
    if (cfg.trayHiddenNoticeVersion === app.getVersion()) return;
    saveConfig({ ...cfg, trayHiddenNoticeVersion: app.getVersion() });

    const choice = dialog.showMessageBoxSync({
      type: 'info',
      title: dt(locale, 'trayHiddenTitle'),
      message: dt(locale, 'trayHiddenMessage'),
      detail: dt(locale, 'trayHiddenDetail'),
      buttons: [dt(locale, 'openDashboard'), dt(locale, 'trayHiddenContinue')],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice === 0) openDashboard(port, sessionToken);
  }

  // The bundle ships LSUIElement, so the app starts as an accessory with no
  // Dock presence at all; app.dock.show() promotes it at runtime and hide()
  // puts it back, no relaunch either way.
  function applyDockVisibility(show: boolean): void {
    if (process.platform !== 'darwin') return;
    if (show) void app.dock?.show();
    else app.dock?.hide();
  }

  function toggleShowInDock(): void {
    const next = !(loadConfig().showInDock ?? true);
    saveConfig({ ...loadConfig(), showInDock: next });
    applyDockVisibility(next);
    refreshTrayMenu();
  }

  app.whenReady().then(async () => {
    applyDockVisibility(loadConfig().showInDock ?? true);

    const cfg = loadConfig();
    const resolvedDbPath = path.join(app.getPath('userData'), 'librepool.db');
    // Packaged: client/dist ships in extraResources (Resources/client-dist).
    // Dev: use this repo's own client/dist (desktop/ lives in the monorepo;
    // LIBREPOOL_REPO can still point at a different checkout if ever needed).
    const repoRoot =
      process.env.LIBREPOOL_REPO ?? path.resolve(__dirname, '../..');
    const clientDist = app.isPackaged
      ? path.join(process.resourcesPath, 'client-dist')
      : path.join(repoRoot, 'client/dist');

    // LAN access binds the embedded server to 0.0.0.0 so Tailscale / VMs / other
    // devices can reach it (#442, #418). Off by default — 127.0.0.1 keeps the
    // API local-only. The bind host is fixed at listen() time, so the tray
    // toggle persists the flag and relaunches.
    const host = cfg.lanAccess ? '0.0.0.0' : '127.0.0.1';

    // The bundled server runs in THIS process, so handing it the shell's own
    // version is both the cheapest and the most authoritative answer for the
    // dashboard's version row — no manifest lookup, and it cannot disagree with
    // the app the user actually launched (#703).
    process.env.LIBREPOOL_VERSION = app.getVersion();

    initUpdater({
      autoCheckEnabled: () => {
        try {
          return isAutoUpdateCheckEnabled();
        } catch {
          return false;
        }
      },
      backupBeforeUpdate,
      outboundProxyUrl: () => {
        try {
          return outboundProxyUrl();
        } catch {
          return '';
        }
      },
      getLocale: () => locale,
      // The Linux tray menu is attached, not rebuilt per click (#1804).
      onChange: () => refreshTrayMenu(),
    });

    // License activation and catalog sync retry through Chromium's network
    // stack (OS certificate store + system proxy) when Node's fetch can't
    // reach api.librepool.com, which some Windows PCs hit as "HTTP 502".
    setCatalogFallbackFetch((input, init) => net.fetch(String(input), init));

    try {
      const { port } = await startServer({
        dbPath: resolvedDbPath,
        clientDist,
        host,
        preferredPort: cfg.port ?? DEFAULT_PORT,
      });
      resolvedPort = port;
      saveConfig({ ...cfg, port });
      sessionToken = ensureSessionToken();
      // The server is already up, so a tray that fails to build must not take
      // the app down with it: fall back to the dashboard window (#1353).
      let tray: Tray | null = null;
      try {
        tray = buildTray(
          port,
          sessionToken,
          () => locale,
          () => loadConfig().lanAccess ?? false,
          toggleLanAccess,
          () => loadConfig().showInDock ?? true,
          toggleShowInDock,
          getUpdateState,
          () => {
            void checkFromTray().catch((err) =>
              console.warn('[desktop] tray update check failed:', err),
            );
          },
        );
      } catch (err) {
        console.warn('[desktop] could not create the tray icon:', err);
      }
      console.log(
        `[desktop] LibrePool running on http://${host}:${port}${cfg.lanAccess ? ' (LAN access enabled)' : ''}`,
      );
      // A tray that macOS refuses to draw still constructs cleanly, so the only
      // way to notice is to look at where the item landed (#807).
      if (tray && process.platform === 'darwin') {
        const built = tray;
        setTimeout(() => reportHiddenTray(built, port), TRAY_PROBE_DELAY_MS);
      }

      const welcomedBefore = loadConfig().launchDashboardShown ?? false;
      if (
        !process.env.LIBREPOOL_SHOT &&
        shouldOpenDashboardOnLaunch(process.platform, {
          trayBuilt: tray !== null,
          welcomedBefore,
        })
      ) {
        openDashboard(port, sessionToken);
        if (!welcomedBefore)
          saveConfig({ ...loadConfig(), launchDashboardShown: true });
      }

      // Dev-only UI verification: LIBREPOOL_SHOT=1 opens the popover and the
      // dashboard, captures both to /tmp, and quits. LIBREPOOL_SHOT=hold opens
      // the popover and keeps it pinned (blur ignored) so a real screen
      // capture can include the compositor's vibrancy. Never set when packaged.
      if (tray && process.env.LIBREPOOL_SHOT && !app.isPackaged) {
        const fs = await import('node:fs');
        const { togglePopover, getPopoverWindow } =
          await import('./popover.js');
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        await sleep(800);
        togglePopover(tray);
        if (process.env.LIBREPOOL_SHOT === 'hold') {
          const pop = getPopoverWindow();
          pop?.removeAllListeners('blur'); // stay open unfocused
          if (pop)
            fs.writeFileSync(
              '/tmp/librepool-popover-bounds.json',
              JSON.stringify(pop.getBounds()),
            );
          // LIBREPOOL_THEME forces a theme for captures — skip the dashboard
          // then, or its theme report would immediately override the override.
          if (!process.env.LIBREPOOL_THEME) {
            openDashboard(port, sessionToken);
            await sleep(2500);
            const dashWin = getDashboardWindow();
            if (dashWin) {
              dashWin.show();
              dashWin.focus();
              dashWin.moveTop();
              fs.writeFileSync(
                '/tmp/librepool-dashboard-bounds.json',
                JSON.stringify(dashWin.getBounds()),
              );
            }
          }
          return;
        }
        await sleep(1500);
        const pop = await getPopoverWindow()?.webContents.capturePage();
        if (pop) fs.writeFileSync('/tmp/librepool-popover.png', pop.toPNG());
        openDashboard(port, sessionToken);
        await sleep(3000);
        const dash = await getDashboardWindow()?.webContents.capturePage();
        if (dash)
          fs.writeFileSync('/tmp/librepool-dashboard.png', dash.toPNG());
        app.quit();
      }
    } catch (err: any) {
      dialog.showErrorBox(
        dt(locale, 'startupFailedTitle'),
        err?.message ?? String(err),
      );
      app.quit();
    }
  });
}
