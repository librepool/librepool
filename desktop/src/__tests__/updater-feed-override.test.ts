// #372: LIBREPOOL_UPDATE_FEED is a dev-only override. In a packaged app a
// launch-environment variable must not be able to redirect the updater to an
// arbitrary (including plain-http) feed; unpackaged builds may still use an
// https or loopback-http test feed.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { app, events, autoUpdater } = vi.hoisted(() => {
  const events = new Map<string, (...args: unknown[]) => void>();
  const app = {
    isPackaged: false,
    getVersion: () => '0.0.0',
    getName: () => 'LibrePool',
    isReady: () => true,
    on: vi.fn(),
    whenReady: vi.fn(() => Promise.resolve()),
  };
  const autoUpdater = {
    forceDevUpdateConfig: false,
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
  return { app, events, autoUpdater };
});

vi.mock('electron', () => ({
  app,
  BrowserWindow: { getAllWindows: vi.fn(() => []) },
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  Notification: class {
    static isSupported() {
      return false;
    }
    show() {}
  },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

async function start() {
  vi.resetModules();
  autoUpdater.forceDevUpdateConfig = false;
  const updater = await import('../updater.js');
  updater.initUpdater({
    autoCheckEnabled: () => false,
    backupBeforeUpdate: () => null,
    getLocale: () => 'en',
    outboundProxyUrl: () => '',
  });
  return updater;
}

const hostPlatform = process.platform;
const hostAppImage = process.env.APPIMAGE;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value });

beforeEach(() => {
  app.isPackaged = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  setPlatform(hostPlatform);
  if (hostAppImage === undefined) delete process.env.APPIMAGE;
  else process.env.APPIMAGE = hostAppImage;
  delete process.env.LIBREPOOL_UPDATE_FEED;
  events.clear();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('LIBREPOOL_UPDATE_FEED is dev-only (#372)', () => {
  it('packaged build ignores the env feed and reports the packaged support state', async () => {
    app.isPackaged = true;
    setPlatform('linux');
    delete process.env.APPIMAGE;
    process.env.LIBREPOOL_UPDATE_FEED = 'http://127.0.0.1:8099/';
    const updater = await start();
    expect(updater.getUpdateState()).toEqual({
      phase: 'unsupported',
      reason: 'package',
    });
    expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(autoUpdater.forceDevUpdateConfig).toBe(false);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('LIBREPOOL_UPDATE_FEED'),
    );
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringMatching(/packaged|ignoring/i),
    );
  });

  it('unpackaged build still applies a loopback http test feed', async () => {
    app.isPackaged = false;
    setPlatform('darwin');
    process.env.LIBREPOOL_UPDATE_FEED = 'http://127.0.0.1:8099/';
    const updater = await start();
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'http://127.0.0.1:8099/',
    });
    expect(autoUpdater.forceDevUpdateConfig).toBe(true);
    expect(updater.getUpdateState()).toEqual({ phase: 'idle' });
  });

  it('unpackaged build applies an https feed', async () => {
    app.isPackaged = false;
    setPlatform('darwin');
    process.env.LIBREPOOL_UPDATE_FEED = 'https://updates.example.test/';
    await start();
    expect(autoUpdater.setFeedURL).toHaveBeenCalledWith({
      provider: 'generic',
      url: 'https://updates.example.test/',
    });
    expect(autoUpdater.forceDevUpdateConfig).toBe(true);
  });

  it('unpackaged build rejects a non-loopback http feed', async () => {
    app.isPackaged = false;
    setPlatform('darwin');
    process.env.LIBREPOOL_UPDATE_FEED = 'http://updates.example.test/';
    const updater = await start();
    expect(autoUpdater.setFeedURL).not.toHaveBeenCalled();
    expect(autoUpdater.forceDevUpdateConfig).toBe(false);
    expect(updater.getUpdateState()).toEqual({
      phase: 'unsupported',
      reason: 'dev',
    });
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining('LIBREPOOL_UPDATE_FEED'),
    );
  });
});
