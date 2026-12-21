// #393: the GPU-recovery ACL repair must launch System32's absolute icacls.exe,
// never a bare name resolved through the Win32 search order.
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock, appMock, loadConfigMock, saveConfigMock } = vi.hoisted(
  () => {
    const execFileMock = vi.fn();
    const appMock = {
      getVersion: () => '1.0.0',
      isPackaged: true,
      whenReady: () => Promise.resolve(),
      on: vi.fn(),
      commandLine: { appendSwitch: vi.fn() },
      disableHardwareAcceleration: vi.fn(),
      relaunch: vi.fn(),
      exit: vi.fn(),
    };
    const loadConfigMock = vi.fn();
    const saveConfigMock = vi.fn();
    return { execFileMock, appMock, loadConfigMock, saveConfigMock };
  },
);

vi.mock('electron', () => ({ app: appMock }));
vi.mock('node:child_process', () => ({ execFile: execFileMock }));
vi.mock('../config.js', () => ({
  loadConfig: loadConfigMock,
  saveConfig: saveConfigMock,
}));

const { installGpuRecovery } = await import('../gpu-recovery-host.js');

const hostPlatform = process.platform;
const setPlatform = (value: NodeJS.Platform) =>
  Object.defineProperty(process, 'platform', { value });
const originalSystemRoot = process.env.SystemRoot;

beforeEach(() => {
  setPlatform('win32');
  process.env.SystemRoot = 'C:\\Windows';
  loadConfigMock.mockReturnValue({
    gpuRecovery: { version: '1.0.0', step: 'repair' },
  });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  setPlatform(hostPlatform);
  if (originalSystemRoot === undefined) delete process.env.SystemRoot;
  else process.env.SystemRoot = originalSystemRoot;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe('Windows GPU recovery ACL repair', () => {
  it('spawns System32 icacls.exe by absolute path, never a bare name (#393)', async () => {
    installGpuRecovery();
    await new Promise((resolve) => setImmediate(resolve));

    expect(execFileMock).toHaveBeenCalledTimes(1);
    const [file, args, opts, cb] = execFileMock.mock.calls[0]!;
    const expected = path.join('C:\\Windows', 'System32', 'icacls.exe');
    expect(file).toBe(expected);
    expect(file).not.toBe('icacls');
    expect(args).toEqual([
      path.dirname(process.execPath),
      '/grant',
      '*S-1-15-2-2:(OI)(CI)(RX)',
      '/T',
      '/C',
      '/Q',
    ]);
    expect(opts).toEqual({ windowsHide: true, timeout: 120_000 });

    cb?.(null, '', '');
    expect(saveConfigMock).toHaveBeenCalledWith(
      expect.objectContaining({
        gpuRecovery: { version: '1.0.0', step: 'repaired' },
      }),
    );
  });
});
