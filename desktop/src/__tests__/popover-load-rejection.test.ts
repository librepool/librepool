// #192: the popover load chain dropped loadFile/executeJavaScript rejections.
// Closing/quitting while the popover loads rejects with a destroyed-webContents
// error, which the desktop process safety net treats as fatal.
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

const { state, windows } = vi.hoisted(() => {
  const state = {
    loadFile: (..._args: unknown[]) => Promise.resolve(),
    executeJavaScript: (..._args: unknown[]) => Promise.resolve(),
    destroyed: false,
  };
  const windows: unknown[] = [];
  return { state, windows };
});

vi.mock('electron', () => {
  class BrowserWindow {
    webContents = {
      executeJavaScript: vi.fn((...args: unknown[]) =>
        state.executeJavaScript(...args),
      ),
      send: vi.fn(),
    };
    loadFile = vi.fn((...args: unknown[]) => state.loadFile(...args));
    setVisibleOnAllWorkspaces = vi.fn();
    on = vi.fn();
    hide = vi.fn();
    isVisible = vi.fn(() => false);
    show = vi.fn();
    focus = vi.fn();
    setPosition = vi.fn();
    isDestroyed = vi.fn(() => state.destroyed);
    constructor() {
      windows.push(this);
    }
  }
  return {
    app: { getVersion: () => '0.0.0' },
    BrowserWindow,
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayMatching: () => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
      }),
      getDisplayNearestPoint: () => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
      }),
    },
  };
});

const tray = {
  getBounds: () => ({ x: 10, y: 10, width: 20, height: 20 }),
} as any;
const hostPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value, configurable: true });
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
  state.loadFile = () => Promise.resolve();
  state.executeJavaScript = () => Promise.resolve();
  state.destroyed = false;
  windows.length = 0;
});

afterEach(() => {
  setPlatform(hostPlatform);
  vi.restoreAllMocks();
});

describe('popover load rejection handling (#192)', () => {
  it('silences a loadFile rejection when the window is gone', async () => {
    vi.resetModules();
    const { togglePopover } = await import('../popover.js');
    state.destroyed = true;
    state.loadFile = () =>
      Promise.reject(new Error('Object has been destroyed'));
    await expectNoUnhandledRejection(() => togglePopover(tray));
  });

  it('silences an executeJavaScript rejection from the no-vibrancy step', async () => {
    vi.resetModules();
    const { togglePopover } = await import('../popover.js');
    setPlatform('linux');
    state.executeJavaScript = () =>
      Promise.reject(new Error('Object has been destroyed'));
    await expectNoUnhandledRejection(() => togglePopover(tray));
  });
});
