import { shell, type WebContents } from 'electron';

// #225: shell.openExternal rejects when the OS has no handler (fresh VM,
// locked-down profile) and an unhandled rejection exits the desktop app through
// the process safety net. Every URL handed to the OS goes through this.
export function openExternalSafely(url: string): void {
  void shell.openExternal(url).catch(err => {
    console.warn('[desktop] openExternal failed:', err);
  });
}

// Every window is a view onto the local dashboard, so anything that isn't the
// local server belongs in the system browser. Deny the child window and hand
// external URLs to the OS; non-external URLs keep their prior behavior.
export function attachExternalLinkHandlers(
  contents: WebContents,
  isExternal: (url: string) => boolean,
): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternal(url)) openExternalSafely(url);
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => {
    if (isExternal(url)) {
      event.preventDefault();
      openExternalSafely(url);
    }
  });
}
