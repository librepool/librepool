import { describe, it, expect, vi, beforeEach } from 'vitest';

const openExternal = vi.hoisted(() => vi.fn(async (_url: string) => {}));

vi.mock('electron', () => ({ shell: { openExternal } }));

import { attachExternalLinkHandlers } from '../external-links.js';
import { externalUrlFor, isAllowedInWindowUrl } from '../navigation.js';

const policy = {
  dashboardOrigin: 'http://127.0.0.1:31415',
  popoverFileUrl: 'file:///Applications/LibrePool/renderer/popover.html',
};

function fakeContents() {
  const handlers: Record<
    string,
    (event: { preventDefault(): void }, url: string) => void
  > = {};
  let windowOpen:
    ((details: { url: string }) => { action: string }) | undefined;
  return {
    handlers,
    contents: {
      setWindowOpenHandler(
        fn: (details: { url: string }) => { action: string },
      ) {
        windowOpen = fn;
      },
      on(event: string, fn: any) {
        handlers[event] = fn;
      },
    } as any,
    openWindow: (url: string) => windowOpen!({ url }),
  };
}

beforeEach(() => {
  openExternal.mockClear();
});

describe('desktop window navigation and redirect guard (#128)', () => {
  it('guards redirect hops as well as same-window navigation', () => {
    const { handlers, contents, openWindow } = fakeContents();
    attachExternalLinkHandlers(
      contents,
      (url) => externalUrlFor(url, policy) !== null,
      (url) => isAllowedInWindowUrl(url, policy),
    );
    expect(typeof handlers['will-navigate']).toBe('function');
    expect(typeof handlers['will-redirect']).toBe('function');

    // A redirect chain ending at an attacker page is stopped and handed to the
    // system browser instead of loading in-window with preloads attached.
    const attacker = { preventDefault: vi.fn() };
    handlers['will-redirect'](attacker, 'https://attacker.example/');
    expect(attacker.preventDefault).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('https://attacker.example/');

    // Same-host different-port redirect is also blocked.
    openExternal.mockClear();
    const otherPort = { preventDefault: vi.fn() };
    handlers['will-redirect'](otherPort, 'http://127.0.0.1:11434/');
    expect(otherPort.preventDefault).toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledWith('http://127.0.0.1:11434/');

    // Allowed local navigation passes untouched.
    const allowed = { preventDefault: vi.fn() };
    handlers['will-redirect'](allowed, 'http://127.0.0.1:31415/keys');
    expect(allowed.preventDefault).not.toHaveBeenCalled();

    // Non-http targets are blocked and never passed to the OS.
    openExternal.mockClear();
    const file = { preventDefault: vi.fn() };
    handlers['will-navigate'](file, 'file:///etc/passwd');
    expect(file.preventDefault).toHaveBeenCalled();
    expect(openExternal).not.toHaveBeenCalled();

    // Child windows are always denied; external ones go to the OS.
    openExternal.mockClear();
    expect(openWindow('https://example.com/docs')).toEqual({ action: 'deny' });
    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');
    openExternal.mockClear();
    expect(openWindow('http://127.0.0.1:31415/keys')).toEqual({
      action: 'deny',
    });
    expect(openExternal).not.toHaveBeenCalled();
  });
});
