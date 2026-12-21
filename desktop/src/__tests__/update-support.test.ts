import { describe, expect, it } from 'vitest';
import { updateSupport, updaterProxy } from '../update-support.js';

const base = {
  isPackaged: true,
  execPath: '/Applications/LibrePool.app/Contents/MacOS/LibrePool',
  productName: 'LibrePool',
};

describe('updateSupport', () => {
  it('leaves a dev build alone unless a test feed is configured', () => {
    expect(
      updateSupport({ ...base, isPackaged: false, platform: 'darwin' }),
    ).toEqual({ phase: 'unsupported', reason: 'dev' });
    expect(
      updateSupport({
        ...base,
        isPackaged: false,
        platform: 'darwin',
        feed: 'http://127.0.0.1:8099/',
      }),
    ).toBeNull();
  });

  it('ignores the dev feed override in a packaged build and keeps packaged support rules (#372)', () => {
    const linux = {
      ...base,
      platform: 'linux' as const,
      execPath: '/opt/LibrePool/librepool-desktop',
    };
    expect(updateSupport({ ...linux, feed: 'http://127.0.0.1:8099/' })).toEqual(
      { phase: 'unsupported', reason: 'package' },
    );
    expect(
      updateSupport({
        ...linux,
        appImage: '/home/me/LibrePool.AppImage',
        feed: 'http://127.0.0.1:8099/',
      }),
    ).toBeNull();
    expect(
      updateSupport({
        ...base,
        platform: 'darwin',
        execPath: '/Volumes/LibrePool/LibrePool.app/Contents/MacOS/LibrePool',
        feed: 'https://updates.example.test/',
      }),
    ).toEqual({ phase: 'unsupported', reason: 'package' });
  });

  it('accepts only https or loopback http feeds in an unpackaged build (#372)', () => {
    const dev = { ...base, isPackaged: false, platform: 'darwin' as const };
    expect(
      updateSupport({ ...dev, feed: 'http://localhost:8099/' }),
    ).toBeNull();
    expect(updateSupport({ ...dev, feed: 'http://[::1]:8099/' })).toBeNull();
    expect(
      updateSupport({ ...dev, feed: 'https://updates.example.test/' }),
    ).toBeNull();
    expect(
      updateSupport({ ...dev, feed: 'http://updates.example.test/' }),
    ).toEqual({ phase: 'unsupported', reason: 'dev' });
    expect(updateSupport({ ...dev, feed: 'ftp://127.0.0.1:8099/' })).toEqual({
      phase: 'unsupported',
      reason: 'dev',
    });
    expect(updateSupport({ ...dev, feed: 'not a url' })).toEqual({
      phase: 'unsupported',
      reason: 'dev',
    });
  });

  it('updates an installed mac app but not one running from the mounted dmg', () => {
    expect(updateSupport({ ...base, platform: 'darwin' })).toBeNull();
    expect(
      updateSupport({
        ...base,
        platform: 'darwin',
        execPath: '/Volumes/LibrePool/LibrePool.app/Contents/MacOS/LibrePool',
      }),
    ).toEqual({ phase: 'unsupported', reason: 'package' });
  });

  it('updates the NSIS install on Windows but not the portable zip', () => {
    const execPath =
      'C:\\Users\\me\\AppData\\Local\\Programs\\LibrePool\\LibrePool.exe';
    const installed = (file: string) =>
      file.endsWith('Uninstall LibrePool.exe');
    expect(
      updateSupport({ ...base, platform: 'win32', execPath }, installed),
    ).toBeNull();
    expect(
      updateSupport({ ...base, platform: 'win32', execPath }, () => false),
    ).toEqual({ phase: 'unsupported', reason: 'package' });
  });

  it('leaves a Microsoft Store install to the Store, whatever else is true', () => {
    const execPath =
      'C:\\Program Files\\WindowsApps\\TashAhmed.LibrePool_0.16.30.0_x64__6nczed04ys4da\\app\\LibrePool.exe';
    expect(
      updateSupport(
        { ...base, platform: 'win32', execPath, windowsStore: true },
        () => true,
      ),
    ).toEqual({ phase: 'unsupported', reason: 'store' });
    expect(
      updateSupport({
        ...base,
        platform: 'win32',
        execPath,
        windowsStore: true,
        feed: 'http://127.0.0.1:8099/',
      }),
    ).toEqual({ phase: 'unsupported', reason: 'store' });
  });

  it('updates the AppImage on Linux and leaves deb/rpm to the package manager', () => {
    expect(
      updateSupport({
        ...base,
        platform: 'linux',
        execPath: '/tmp/.mount_x/librepool-desktop',
        appImage: '/home/me/LibrePool.AppImage',
      }),
    ).toBeNull();
    expect(
      updateSupport({
        ...base,
        platform: 'linux',
        execPath: '/opt/LibrePool/librepool-desktop',
      }),
    ).toEqual({ phase: 'unsupported', reason: 'package' });
  });
});

describe('updaterProxy', () => {
  it('leaves the session on system settings when no proxy is set', () => {
    expect(updaterProxy('')).toBeNull();
    expect(updaterProxy('not a url')).toBeNull();
    expect(updaterProxy('ftp://proxy:21')).toBeNull();
  });

  it('turns the app proxy into Chromium proxy rules', () => {
    expect(updaterProxy('http://127.0.0.1:7890')).toEqual({
      rules: 'http://127.0.0.1:7890',
      username: '',
      password: '',
    });
    expect(updaterProxy('http://proxy.lan')).toEqual({
      rules: 'http://proxy.lan:80',
      username: '',
      password: '',
    });
    expect(updaterProxy('socks5h://127.0.0.1:1080')?.rules).toBe(
      'socks5://127.0.0.1:1080',
    );
    expect(updaterProxy('socks4a://10.0.0.1:1080')?.rules).toBe(
      'socks4://10.0.0.1:1080',
    );
    expect(updaterProxy('http://[::1]:3128')?.rules).toBe('http://[::1]:3128');
  });

  it('splits the credentials off for the login event', () => {
    expect(updaterProxy('http://me:p%40ss@proxy.lan:3128')).toEqual({
      rules: 'http://proxy.lan:3128',
      username: 'me',
      password: 'p@ss',
    });
  });

  it('keeps malformed percent-encoded proxy credentials literal instead of throwing (#185)', () => {
    expect(updaterProxy('http://m%ZZe:p%ZZ@proxy.lan:3128')).toEqual({
      rules: 'http://proxy.lan:3128',
      username: 'm%ZZe',
      password: 'p%ZZ',
    });
  });
});
