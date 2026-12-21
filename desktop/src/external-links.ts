import { shell, type WebContents } from 'electron';

// #225: shell.openExternal rejects when the OS has no handler (fresh VM,
// locked-down profile) and an unhandled rejection exits the desktop app through
// the process safety net. Every URL handed to the OS goes through this.
export function openExternalSafely(url: string): void {
  void shell.openExternal(url).catch((err) => {
    console.warn('[desktop] openExternal failed:', err);
  });
}

// Every window is a view onto the local dashboard (or the popover file), so
// anything outside that exact policy belongs in the system browser and must
// not load in-window with the preload bridges attached. Deny child windows,
// guard both same-window navigation and redirect hops, and hand only http(s)
// external URLs to the OS.
export function attachExternalLinkHandlers(
  contents: WebContents,
  isExternal: (url: string) => boolean,
  isAllowedInWindow: (url: string) => boolean = (url) => !isExternal(url),
): void {
  contents.setWindowOpenHandler(({ url }) => {
    if (isExternal(url)) openExternalSafely(url);
    return { action: 'deny' };
  });
  const guard = (event: { preventDefault(): void }, url: string) => {
    if (isAllowedInWindow(url)) return;
    event.preventDefault();
    if (isExternal(url)) openExternalSafely(url);
  };
  contents.on('will-navigate', guard);
  // Electron emits will-redirect (not will-navigate) for each redirect hop, so
  // the same guard must be attached there or a 302 from an allowed URL could
  // land an attacker page in the window with preloads intact.
  contents.on('will-redirect', guard);
}
