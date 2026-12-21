// Electron webPreferences for the two desktop windows, kept in a module with
// no electron import so tests can assert the security flags off-platform.
//
// Both preloads only use contextBridge/ipcRenderer and the restricted process
// polyfill Electron provides to sandboxed preloads (process.argv/platform), so
// the renderer sandbox stays on (#135). The dashboard token/version still ride
// in additionalArguments and are readable as process.argv there.

export interface DesktopWebPreferences {
  preload: string;
  contextIsolation: true;
  sandbox: true;
  nodeIntegration: false;
  additionalArguments?: string[];
}

export function dashboardWebPreferences(
  preload: string,
  token: string,
  version: string,
): DesktopWebPreferences {
  return {
    preload,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    // The dashboard has no other way to know which build is running: the
    // server's own package version is not the released app version (#703).
    additionalArguments: [
      `--librepool-token=${token}`,
      `--librepool-version=${version}`,
    ],
  };
}

export function popoverWebPreferences(preload: string): DesktopWebPreferences {
  return {
    preload,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
  };
}
