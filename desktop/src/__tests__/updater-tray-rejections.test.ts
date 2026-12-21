// #192: the tray "Check for Updates…" action awaits shell.openExternal and
// dialog.showMessageBox with no rejection handler. A torn-down dialog or a
// machine with no URL handler rejects those promises; without a handler the
// desktop process safety net treats the unhandled rejection as fatal and exits.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { events, autoUpdater, dialog, shell } = vi.hoisted(() => {
  const events = new Map<string, (...args: unknown[]) => void>();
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
  const dialog = {
    showMessageBox: vi.fn(async () => ({ response: 0 })),
    showErrorBox: vi.fn(),
  };
  const shell = { openExternal: vi.fn(async () => {}) };
  return { events, autoUpdater, dialog, shell };
});

vi.mock('electron', () => ({
  app: {
    getVersion: () => '0.0.0',
    getName: () => 'LibrePool',
    isReady: () => true,
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  },
  BrowserWindow: {
    fromWebContents: vi.fn(() => null),
    getAllWindows: vi.fn(() => []),
  },
  dialog,
  Notification: class {
    static isSupported() {
      return false;
    }
    show() {}
  },
  shell,
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

async function start() {
  vi.resetModules();
  const updater = await import('../updater.js');
  updater.initUpdater({
    autoCheckEnabled: () => false,
    backupBeforeUpdate: () => null,
    getLocale: () => 'en',
    outboundProxyUrl: () => '',
  });
  return updater;
}

beforeEach(() => {
  process.env.LIBREPOOL_UPDATE_FEED = 'http://127.0.0.1:8099/';
  events.clear();
  autoUpdater.checkForUpdates.mockReset();
  dialog.showMessageBox.mockReset();
  dialog.showMessageBox.mockImplementation(async () => ({ response: 0 }));
  dialog.showErrorBox.mockReset();
  shell.openExternal.mockReset();
  shell.openExternal.mockImplementation(async () => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  delete process.env.LIBREPOOL_UPDATE_FEED;
  vi.restoreAllMocks();
});

describe('tray update action rejection handling (#192)', () => {
  it('does not reject when the update-ready dialog is torn down', async () => {
    const updater = await start();
    events.get('update-downloaded')?.({ version: '9.9.9' });
    dialog.showMessageBox.mockRejectedValueOnce(new Error('dialog destroyed'));

    await expect(updater.checkFromTray()).resolves.toBeUndefined();
    expect(updater.getUpdateState()).toEqual({
      phase: 'ready',
      version: '9.9.9',
    });
    expect(console.warn).toHaveBeenCalled();
  });

  it('does not reject when opening the release notes finds no URL handler', async () => {
    const updater = await start();
    autoUpdater.checkForUpdates.mockImplementation(async () => {
      events.get('checking-for-update')?.();
      events.get('update-available')?.({ version: '9.9.9' });
      return {};
    });
    dialog.showMessageBox.mockResolvedValueOnce({ response: 1 });
    shell.openExternal.mockRejectedValueOnce(new Error('no default browser'));

    await expect(updater.checkFromTray()).resolves.toBeUndefined();
    expect(updater.getUpdateState()).toEqual({
      phase: 'available',
      version: '9.9.9',
    });
    expect(console.warn).toHaveBeenCalled();
  });
});
