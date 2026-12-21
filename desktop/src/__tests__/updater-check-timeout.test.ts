// #1666: electron-updater has no built-in timeout, so a stalled proxy or an
// unreachable feed left the update check pending forever and the Updates
// dialog spinning on "Checking". The check path (proxy setup + feed request)
// and the download path's proxy step are now bounded; a timeout lands in the
// existing error state with the retry affordance.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { events, autoUpdater } = vi.hoisted(() => {
  const events = new Map<string, (...args: unknown[]) => void>();
  const autoUpdater = {
    netSession: {} as { setProxy?: (cfg: unknown) => Promise<void> },
    on: vi.fn((name: string, fn: (...args: unknown[]) => void) => {
      events.set(name, fn);
      return autoUpdater;
    }),
    setFeedURL: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
  };
  return { events, autoUpdater };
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
  dialog: { showMessageBox: vi.fn(async () => ({ response: 0 })) },
  Notification: class {
    show() {}
  },
  shell: { openExternal: vi.fn(async () => {}) },
}));

vi.mock('electron-updater', () => ({ default: { autoUpdater } }));

import {
  checkForUpdates,
  getUpdateState,
  initUpdater,
  _setCheckTimeoutMsForTests,
} from '../updater.js';

describe('updater check timeout (#1666)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    _setCheckTimeoutMsForTests(50);
    // A dev build only gets an updater when a test feed is configured; point
    // it at a dummy feed so updateSupport() reports the build as supported.
    process.env.LIBREPOOL_UPDATE_FEED = 'http://127.0.0.1:8099/';
    initUpdater({
      autoCheckEnabled: () => false,
      backupBeforeUpdate: () => null,
      getLocale: () => 'en',
      outboundProxyUrl: () => '',
    });
  });
  afterEach(() => {
    delete process.env.LIBREPOOL_UPDATE_FEED;
    _setCheckTimeoutMsForTests(30_000);
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('rejects a stalled feed request into the error state instead of hanging', async () => {
    // Simulate the reported stall: the proxy applies fine, then the feed
    // request never settles.
    autoUpdater.checkForUpdates.mockReturnValue(new Promise(() => {}));
    events.get('checking-for-update')?.();

    const result = checkForUpdates();
    const settled = vi.fn();
    result.then(settled, settled);
    await vi.advanceTimersByTimeAsync(60);

    expect(settled).toHaveBeenCalled();
    const after = getUpdateState();
    expect(after.phase).toBe('error');
    if (after.phase === 'error') {
      expect(after.during).toBe('check');
      expect(after.message).toContain('timed out');
    }
  });

  it('bounds the proxy step too — a proxy that never answers fails the check', async () => {
    autoUpdater.netSession = { setProxy: () => new Promise(() => {}) };
    events.get('checking-for-update')?.();

    const result = checkForUpdates();
    const settled = vi.fn();
    result.then(settled, settled);
    await vi.advanceTimersByTimeAsync(60);

    expect(settled).toHaveBeenCalled();
    const after = getUpdateState();
    expect(after.phase).toBe('error');
    if (after.phase === 'error')
      expect(after.message).toContain('applying the update proxy');
  });

  it('ignores late events from a timed-out check and keeps the error', async () => {
    autoUpdater.netSession = { setProxy: vi.fn(async () => {}) };
    let resolveCheck!: (value: unknown) => void;
    const pending = new Promise((resolve) => {
      resolveCheck = resolve;
    });
    autoUpdater.checkForUpdates.mockReturnValue(pending);

    const result = checkForUpdates();
    const settled = vi.fn();
    result.then(settled, settled);
    await vi.advanceTimersByTimeAsync(60);
    const timedOut = getUpdateState();
    expect(timedOut.phase).toBe('error');

    events.get('update-not-available')?.();
    events.get('update-available')?.({ version: '9.9.9' });
    events.get('error')?.(new Error('late check failure'));
    events.get('checking-for-update')?.();
    expect(getUpdateState()).toEqual(timedOut);

    // The old promise finally settling must not run a stale completion path.
    resolveCheck(null);
    await vi.advanceTimersByTimeAsync(0);
    expect(getUpdateState()).toEqual(timedOut);
  });

  it('does not let a timed-out check overwrite a retry check', async () => {
    autoUpdater.netSession = { setProxy: vi.fn(async () => {}) };
    let resolveOld!: (value: unknown) => void;
    const oldCheck = new Promise((resolve) => {
      resolveOld = resolve;
    });
    autoUpdater.checkForUpdates.mockReturnValueOnce(oldCheck);

    const first = checkForUpdates();
    const firstSettled = vi.fn();
    first.then(firstSettled, firstSettled);
    await vi.advanceTimersByTimeAsync(60);
    expect(getUpdateState().phase).toBe('error');

    let resolveRetry!: (value: unknown) => void;
    const retryCheck = new Promise((resolve) => {
      resolveRetry = resolve;
    });
    autoUpdater.checkForUpdates.mockImplementationOnce(() => {
      events.get('checking-for-update')?.();
      return retryCheck;
    });
    const retry = checkForUpdates();
    const retrySettled = vi.fn();
    retry.then(retrySettled, retrySettled);
    await vi.advanceTimersByTimeAsync(0);
    expect(getUpdateState().phase).toBe('checking');

    // Late events from the timed-out check must not end the retry's spinner
    // or replace its state with error/available/current.
    events.get('update-not-available')?.();
    events.get('error')?.(new Error('late old check failure'));
    events.get('update-available')?.({ version: '9.9.9' });
    expect(getUpdateState().phase).toBe('checking');

    resolveOld({});
    await vi.advanceTimersByTimeAsync(0);
    expect(getUpdateState().phase).toBe('checking');
    expect(retrySettled).not.toHaveBeenCalled();

    // Let the retry settle so its in-flight promise does not leak into the
    // next test in this module.
    resolveRetry({});
    await vi.advanceTimersByTimeAsync(0);
  });

  it('still succeeds when the check resolves inside the deadline', async () => {
    autoUpdater.netSession = { setProxy: vi.fn(async () => {}) };
    // electron-updater emits its closing event before the promise resolves.
    autoUpdater.checkForUpdates.mockImplementation(async () => {
      events.get('checking-for-update')?.();
      events.get('update-not-available')?.();
      return {} as never;
    });

    const pending = checkForUpdates();
    await vi.advanceTimersByTimeAsync(10);
    const state = await pending;
    expect(state.phase).not.toBe('error');
  });
});
