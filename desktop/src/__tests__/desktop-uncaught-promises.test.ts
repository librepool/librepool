// #225: desktop main-process shell/load promises must not reject unhandled —
// the desktop process safety net treats an unhandledRejection as fatal.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { state } = vi.hoisted(() => {
  const state = {
    loadURL: (..._args: unknown[]) => Promise.resolve(),
    openExternal: (..._args: unknown[]) => Promise.resolve(),
    openPath: (..._args: unknown[]) => Promise.resolve(''),
    destroyed: false,
    windows: [] as any[],
    userData: '',
  };
  return { state };
});

vi.mock('electron', () => {
  class BrowserWindow {
    webContents = {};
    constructor() {
      state.windows.push(this);
    }
    loadURL = vi.fn((...args: unknown[]) => state.loadURL(...args));
    on = vi.fn();
    show = vi.fn();
    focus = vi.fn();
    isDestroyed = vi.fn(() => state.destroyed);
  }
  return {
    app: {
      getVersion: () => '0.0.0',
      getPath: () => state.userData,
    },
    BrowserWindow,
    shell: {
      openExternal: vi.fn((...args: unknown[]) => state.openExternal(...args)),
      openPath: vi.fn((...args: unknown[]) => state.openPath(...args)),
    },
  };
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

async function expectNoUnhandledRejection(run: () => void) {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    run();
    await tick();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
}

beforeEach(() => {
  state.loadURL = () => Promise.resolve();
  state.openExternal = () => Promise.resolve();
  state.openPath = () => Promise.resolve('');
  state.destroyed = false;
  state.windows.length = 0;
  state.userData = fs.mkdtempSync(
    path.join(os.tmpdir(), 'librepool-desktop-promises-'),
  );
  vi.resetModules();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  fs.rmSync(state.userData, { recursive: true, force: true });
  vi.restoreAllMocks();
});

describe('external-link handlers (#225)', () => {
  it('catches a shell.openExternal rejection on window-open and navigation', async () => {
    const { attachExternalLinkHandlers } = await import('../external-links.js');
    let openHandler:
      ((details: { url: string }) => { action: 'deny' }) | undefined;
    let navigateHandler:
      ((event: { preventDefault(): void }, url: string) => void) | undefined;
    const contents = {
      setWindowOpenHandler(
        fn: (details: { url: string }) => { action: 'deny' },
      ) {
        openHandler = fn;
      },
      on(event: string, fn: any) {
        if (event === 'will-navigate') navigateHandler = fn;
      },
    };
    attachExternalLinkHandlers(contents as any, (url) =>
      url.startsWith('https://'),
    );
    state.openExternal = () => Promise.reject(new Error('no default browser'));

    await expectNoUnhandledRejection(() => {
      expect(openHandler!({ url: 'https://example.com' })).toEqual({
        action: 'deny',
      });
      const event = { preventDefault: vi.fn() };
      navigateHandler!(event, 'https://example.com');
      expect(event.preventDefault).toHaveBeenCalled();
    });
    expect(console.warn).toHaveBeenCalled();
  });

  it('leaves non-external URLs alone', async () => {
    const { attachExternalLinkHandlers } = await import('../external-links.js');
    let openHandler:
      ((details: { url: string }) => { action: 'deny' }) | undefined;
    let navigateHandler:
      ((event: { preventDefault(): void }, url: string) => void) | undefined;
    const contents = {
      setWindowOpenHandler(
        fn: (details: { url: string }) => { action: 'deny' },
      ) {
        openHandler = fn;
      },
      on(event: string, fn: any) {
        if (event === 'will-navigate') navigateHandler = fn;
      },
    };
    attachExternalLinkHandlers(contents as any, (url) =>
      url.startsWith('https://'),
    );
    const event = { preventDefault: vi.fn() };
    navigateHandler!(event, 'http://127.0.0.1:3001/');
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(openHandler!({ url: 'http://127.0.0.1:3001/' })).toEqual({
      action: 'deny',
    });
    const { shell } = await import('electron');
    expect(shell.openExternal).not.toHaveBeenCalled();
  });
});

describe('dashboard load rejection (#225)', () => {
  it('catches a loadURL rejection and logs instead of leaving it unhandled', async () => {
    const { openDashboard } = await import('../window.js');
    state.loadURL = () => Promise.reject(new Error('ERR_CONNECTION_REFUSED'));

    await expectNoUnhandledRejection(() => openDashboard(31415, 'token'));
    expect(state.windows).toHaveLength(1);
    expect(console.warn).toHaveBeenCalled();
  });

  it('shows an existing dashboard window instead of loading again', async () => {
    const { openDashboard, getDashboardWindow } = await import('../window.js');
    openDashboard(31415, 'token');
    const first = getDashboardWindow()!;
    openDashboard(31415, 'token');
    expect(state.windows).toHaveLength(1);
    expect(first.show).toHaveBeenCalled();
    expect(first.focus).toHaveBeenCalled();
  });
});

describe('tray folder open rejection (#225)', () => {
  it('catches shell.openPath rejections for logs and backups folders', async () => {
    const { openLogsFolder, openBackupsFolder } = await import('../logger.js');
    state.openPath = () => Promise.reject(new Error('no file manager'));

    await expectNoUnhandledRejection(() => {
      openLogsFolder();
      openBackupsFolder();
    });
    expect(console.warn).toHaveBeenCalled();
  });

  it('warns when shell.openPath resolves with an error string', async () => {
    const { openLogsFolder } = await import('../logger.js');
    state.openPath = () => Promise.resolve('Failed to open path');

    await expectNoUnhandledRejection(() => openLogsFolder());
    expect(console.warn).toHaveBeenCalled();
  });
});
