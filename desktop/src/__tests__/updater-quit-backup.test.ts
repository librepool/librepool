// #2387: a downloaded update also installs on an ordinary quit
// (autoInstallOnAppQuit). The 'before-quit' handler takes the pre-update
// backup for that path, but a backup that threw only logged a warning and the
// install went ahead anyway. A quit after a failed Restart-button backup also
// installed, because before-quit skips the backup once the phase is 'error'.
// Neither path may install without a backup.
//
// On macOS the quit-time install cannot be called off once Squirrel.Mac holds
// the update, so there only the Restart button installs (#12).
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { nativeStrings, NATIVE_LOCALES } from '../i18n.js';

const { events, appEvents, autoUpdater, notices } = vi.hoisted(() => {
  const notices: Array<{ body: string }> = [];
  const events = new Map<string, (...args: unknown[]) => void>();
  const appEvents = new Map<string, (...args: unknown[]) => void>();
  const autoUpdater = {
    autoInstallOnAppQuit: false,
    netSession: { setProxy: async () => {} },
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => {
      events.set(name, fn);
      return autoUpdater;
    }),
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { events, appEvents, autoUpdater, notices };
});

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.0.0',
    getName: () => 'LibrePool',
    isReady: () => true,
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => {
      appEvents.set(name, fn);
    }),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  Notification: class {
    static isSupported() {
      return true;
    }
    constructor(options: { body: string }) {
      notices.push(options);
    }
    show() {}
  },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

// Each test gets a fresh updater module, so the "already backed up" flag from
// one test cannot leak into the next.
async function start(backupBeforeUpdate: () => string | null) {
  vi.resetModules();
  const updater = await import('../updater.js');
  updater.initUpdater({
    autoCheckEnabled: () => false,
    backupBeforeUpdate,
    getLocale: () => 'en',
    outboundProxyUrl: () => '',
  });
  return updater;
}

function downloadAndQuit(): void {
  events.get('update-downloaded')?.({ version: '9.9.9' });
  appEvents.get('before-quit')?.();
}

const hostPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value });
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  // A dev build only gets an updater when a test feed is configured.
  process.env.LIBREPOOL_UPDATE_FEED = 'http://127.0.0.1:8099/';
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  // Let a Restart's deferred quitAndInstall land in the test that asked for it.
  await nextTick();
  setPlatform(hostPlatform);
  delete process.env.LIBREPOOL_UPDATE_FEED;
  events.clear();
  appEvents.clear();
  notices.length = 0;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('the quit-time install needs the same backup as the Restart button (#2387)', () => {
  beforeEach(() => setPlatform('win32'));

  it('says in its notice that the update also installs on quit', async () => {
    await start(() => 'librepool-backup.db');
    events.get('update-downloaded')?.({ version: '9.9.9' });
    expect(notices.at(-1)?.body).toBe(nativeStrings('en').updateReadyBody);
  });

  it('turns the quit-time install off when the backup throws', async () => {
    const backup = vi.fn((): string | null => {
      throw new Error('ENOSPC: no space left on device');
    });
    const updater = await start(backup);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
    downloadAndQuit();
    expect(updater.getUpdateState().phase).toBe('ready');
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('keeps the quit-time install on when the backup succeeds', async () => {
    const backup = vi.fn(() => 'librepool-backup.db');
    await start(backup);
    downloadAndQuit();
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });

  it('keeps the quit-time install off after the Restart button backup fails', async () => {
    const backup = vi.fn((): string | null => {
      throw new Error('ENOSPC: no space left on device');
    });
    const updater = await start(backup);
    events.get('update-downloaded')?.({ version: '9.9.9' });
    const result = await updater.installUpdate();
    expect(result.phase).toBe('error');
    appEvents.get('before-quit')?.();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  it('does not back up twice after the Restart button already did', async () => {
    const backup = vi.fn(() => 'librepool-backup.db');
    const updater = await start(backup);
    events.get('update-downloaded')?.({ version: '9.9.9' });
    await updater.installUpdate();
    appEvents.get('before-quit')?.();
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.autoInstallOnAppQuit).toBe(true);
  });
});

describe('on macOS only the Restart button installs (#12)', () => {
  beforeEach(() => setPlatform('darwin'));

  it('never hands the update to the quit-time install, so takes no backup on quit', async () => {
    const backup = vi.fn(() => 'librepool-backup.db');
    await start(backup);
    downloadAndQuit();
    expect(autoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(backup).not.toHaveBeenCalled();
  });

  it('points to Restart to Update and says quitting is not enough', async () => {
    await start(() => 'librepool-backup.db');
    events.get('update-downloaded')?.({ version: '9.9.9' });
    expect(notices.at(-1)?.body).toBe(
      'To finish updating, use “Restart to Update”. Quitting alone does not install it.',
    );
  });

  it('backs up and installs once, however often Restart is pressed', async () => {
    const backup = vi.fn(() => 'librepool-backup.db');
    const updater = await start(backup);
    events.get('update-downloaded')?.({ version: '9.9.9' });
    await updater.installUpdate();
    await updater.installUpdate();
    await nextTick();
    expect(backup).toHaveBeenCalledTimes(1);
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('lets Restart work again for an update fetched after a failed install', async () => {
    const updater = await start(() => 'librepool-backup.db');
    events.get('update-downloaded')?.({ version: '9.9.9' });
    await updater.installUpdate();
    await nextTick();
    events.get('error')?.(new Error('code signature did not pass validation'));
    expect(updater.getUpdateState()).toMatchObject({
      phase: 'error',
      during: 'install',
    });
    events.get('update-downloaded')?.({ version: '9.9.10' });
    await updater.installUpdate();
    await nextTick();
    expect(autoUpdater.quitAndInstall).toHaveBeenCalledTimes(2);
  });

  it('names the menu item as each language spells it', () => {
    for (const locale of NATIVE_LOCALES) {
      const { restartToUpdateTray, updateReadyBodyRestartOnly } =
        nativeStrings(locale);
      const menuItem = restartToUpdateTray.replace(/\s*\(v\{version\}\)$/, '');
      expect(menuItem, locale).not.toContain('{');
      expect(updateReadyBodyRestartOnly, locale).toContain(menuItem);
    }
  });
});
