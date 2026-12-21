import { describe, expect, it, vi } from 'vitest';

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
vi.mock('electron-updater', () => ({
  default: {
    autoUpdater: {
      netSession: { setProxy: async () => {} },
      on: vi.fn(),
      setFeedURL: vi.fn(),
      checkForUpdates: vi.fn(),
      downloadUpdate: vi.fn(),
      quitAndInstall: vi.fn(),
    },
  },
}));

import { message } from '../updater.js';

describe('updater error message', () => {
  it('does not split an emoji at the 300-code-unit cap (#502)', () => {
    const out = message(new Error('x'.repeat(299) + '😀\nrest'));
    expect(out).toBe('x'.repeat(299));
  });
});
