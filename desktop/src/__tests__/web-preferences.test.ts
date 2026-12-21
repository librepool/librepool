import { describe, expect, it } from 'vitest';
import {
  dashboardWebPreferences,
  popoverWebPreferences,
} from '../web-preferences.js';

// #135: both desktop windows disabled Electron's renderer sandbox even though
// their preloads only use contextBridge/ipcRenderer (plus the sandboxed
// process.argv/platform polyfill). The preload then runs with full Node
// privileges in the renderer process. These assertions fail while the windows
// pass sandbox: false.
describe('desktop window sandbox (#135)', () => {
  it('runs the dashboard preload inside the renderer sandbox', () => {
    const prefs = dashboardWebPreferences(
      '/app/preload.cjs',
      'secret-token',
      '1.2.3',
    );
    expect(prefs.preload).toBe('/app/preload.cjs');
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
    expect(prefs.additionalArguments).toEqual([
      '--librepool-token=secret-token',
      '--librepool-version=1.2.3',
    ]);
  });

  it('runs the popover preload inside the renderer sandbox', () => {
    const prefs = popoverWebPreferences('/app/preload-popover.cjs');
    expect(prefs.preload).toBe('/app/preload-popover.cjs');
    expect(prefs.sandbox).toBe(true);
    expect(prefs.contextIsolation).toBe(true);
    expect(prefs.nodeIntegration).toBe(false);
  });
});
