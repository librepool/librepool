import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const userDataDir = vi.hoisted(() => ({ value: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => userDataDir.value, setPath: vi.fn() },
}));

const { loadConfig, saveConfig } = await import('../config.js');

let dir = '';
const configFile = () => path.join(dir, 'config.json');

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-desktop-config-'));
  userDataDir.value = dir;
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('desktop config persistence (#255)', () => {
  it('boots with defaults from a truncated config and can save/load again', () => {
    fs.writeFileSync(configFile(), '{"port": 4123, "theme": "dark"');
    expect(loadConfig()).toEqual({});

    saveConfig({ port: 4123, theme: 'dark' });
    expect(loadConfig()).toEqual({ port: 4123, theme: 'dark' });
  });

  it('keeps other fields while ignoring a malformed port', () => {
    for (const port of ['abc', 99999, -1, 3.5, 0, null, true]) {
      fs.writeFileSync(
        configFile(),
        JSON.stringify({ port, theme: 'light', locale: 'fr' }),
      );
      expect(loadConfig(), `port=${JSON.stringify(port)}`).toEqual({
        theme: 'light',
        locale: 'fr',
      });
    }
  });

  it('drops mistyped flags instead of trusting their truthiness (#1104)', () => {
    fs.writeFileSync(
      configFile(),
      JSON.stringify({
        lanAccess: 'false',
        showInDock: 0,
        launchDashboardShown: 'yes',
        trayHiddenNoticeVersion: 42,
        theme: 'dark',
      }),
    );
    expect(loadConfig()).toEqual({ theme: 'dark' });
  });

  it('round-trips correctly typed flags', () => {
    const cfg = {
      lanAccess: true,
      showInDock: false,
      launchDashboardShown: false,
      trayHiddenNoticeVersion: '1.2.3',
    };
    fs.writeFileSync(configFile(), JSON.stringify(cfg));
    expect(loadConfig()).toEqual(cfg);
  });

  it('drops a gpuRecovery state with an unknown step or version', () => {
    for (const gpuRecovery of [
      { version: '1.2.3', step: 'bogus' },
      { version: 1, step: 'repair' },
      { step: 'repair' },
      'repair',
      ['repair'],
      null,
    ]) {
      fs.writeFileSync(
        configFile(),
        JSON.stringify({ gpuRecovery, theme: 'light' }),
      );
      expect(loadConfig(), JSON.stringify(gpuRecovery)).toEqual({
        theme: 'light',
      });
    }
  });

  it('keeps a valid gpuRecovery state', () => {
    for (const step of ['repair', 'repaired', 'no-sandbox', 'no-gpu']) {
      const gpuRecovery = { version: '1.2.3', step };
      fs.writeFileSync(configFile(), JSON.stringify({ gpuRecovery }));
      expect(loadConfig()).toEqual({ gpuRecovery });
    }
  });

  it('keeps a valid port and accepts the upper bound', () => {
    for (const port of [1, 4123, 65535]) {
      fs.writeFileSync(configFile(), JSON.stringify({ port, theme: 'system' }));
      expect(loadConfig()).toEqual({ port, theme: 'system' });
    }
  });

  it('treats a non-object config document as empty', () => {
    for (const content of ['null', '[]', '"text"', '42']) {
      fs.writeFileSync(configFile(), content);
      expect(loadConfig()).toEqual({});
    }
  });

  it('writes atomically via a sibling temp file and leaves no temp files behind', () => {
    saveConfig({ port: 4123, theme: 'dark' });
    const tempPaths: string[] = [];
    const fsyncedFds = new Set<number>();
    const originalOpen = fs.openSync.bind(fs);
    const originalFsync = fs.fsyncSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      const fd = originalOpen(file, flags, mode);
      if (flags === 'wx') tempPaths.push(String(file));
      return fd;
    });
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => {
      fsyncedFds.add(fd);
      return originalFsync(fd);
    });

    saveConfig({ port: 4124, theme: 'light' });

    expect(tempPaths).toHaveLength(1);
    expect(tempPaths[0]).not.toBe(configFile());
    expect(path.dirname(tempPaths[0]!)).toBe(dir);
    expect(fsyncedFds.size).toBeGreaterThan(0);
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
    expect(JSON.parse(fs.readFileSync(configFile(), 'utf8'))).toEqual({
      port: 4124,
      theme: 'light',
    });
    if (process.platform !== 'win32') {
      expect(fs.statSync(configFile()).mode & 0o777).toBe(0o600);
    }
  });

  it('keeps the previous config and removes the temp file when a write or rename fails', () => {
    saveConfig({ port: 4123, theme: 'dark' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const writeSpy = vi
      .spyOn(fs, 'writeFileSync')
      .mockImplementationOnce(() => {
        throw new Error('disk full');
      });
    saveConfig({ port: 5555, theme: 'light' });
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
    expect(loadConfig()).toEqual({ port: 4123, theme: 'dark' });
    writeSpy.mockRestore();

    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw new Error('rename failed');
    });
    saveConfig({ port: 4444, theme: 'system' });
    expect(fs.readdirSync(dir)).toEqual(['config.json']);
    expect(loadConfig()).toEqual({ port: 4123, theme: 'dark' });
    expect(warn).toHaveBeenCalled();
    renameSpy.mockRestore();
  });
});
