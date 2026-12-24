import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_STREAM_MAX_DURATION_MS,
  DEFAULT_STREAM_STALL_TIMEOUT_MS,
  providerTimeoutEnvName,
  providerTimeoutMs,
  resetTimeoutWarnings,
  streamMaxDurationMs,
  streamStallTimeoutMs,
} from '../../lib/provider-timeout.js';

// Per-provider timeout overrides (issue #547, reworked from PR #509).

afterEach(() => {
  delete process.env.PROVIDER_TIMEOUT_NVIDIA;
  delete process.env.PROVIDER_TIMEOUT_GROQ;
  delete process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS;
  delete process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA;
  delete process.env.PROVIDER_STREAM_STALL_TIMEOUT_GROQ;
  delete process.env.PROVIDER_STREAM_MAX_DURATION_MS;
  resetTimeoutWarnings();
  vi.restoreAllMocks();
});

describe('providerTimeoutEnvName', () => {
  it('upper-cases the platform', () => {
    expect(providerTimeoutEnvName('nvidia')).toBe('PROVIDER_TIMEOUT_NVIDIA');
    expect(providerTimeoutEnvName('aihorde')).toBe('PROVIDER_TIMEOUT_AIHORDE');
  });
});

describe('providerTimeoutMs', () => {
  it('returns the built-in default when the env var is unset', () => {
    expect(providerTimeoutMs('nvidia', 90_000)).toBe(90_000);
  });

  it('lets the env override win over the default', () => {
    process.env.PROVIDER_TIMEOUT_NVIDIA = '300000';
    expect(providerTimeoutMs('nvidia', 90_000)).toBe(300_000);
  });

  it('accepts 0 as "no timeout"', () => {
    process.env.PROVIDER_TIMEOUT_NVIDIA = '0';
    expect(providerTimeoutMs('nvidia', 90_000)).toBe(0);
  });

  it('ignores negative, fractional, and non-numeric values (warns once, keeps default)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    for (const bad of ['-1', '1.5', 'ninety', '']) {
      process.env.PROVIDER_TIMEOUT_NVIDIA = bad;
      expect(providerTimeoutMs('nvidia', 90_000)).toBe(90_000);
    }
    // '' is treated as unset (no warning); the three malformed values share one
    // env name, so the warn-once gate fires exactly once.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('ignores values above the 32-bit timer ceiling back to the default (#183)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PROVIDER_TIMEOUT_NVIDIA = '2147483647';
    expect(providerTimeoutMs('nvidia', 90_000)).toBe(2_147_483_647);
    process.env.PROVIDER_TIMEOUT_NVIDIA = '3000000000';
    expect(providerTimeoutMs('nvidia', 90_000)).toBe(90_000);
    expect(warn).toHaveBeenCalledTimes(1);
    process.env.PROVIDER_TIMEOUT_NVIDIA = '0';
    expect(providerTimeoutMs('nvidia', 90_000)).toBe(0);
  });

  it('warns on sub-second values that would abort nearly every request, but honors them', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PROVIDER_TIMEOUT_GROQ = '500';
    expect(providerTimeoutMs('groq', 60_000)).toBe(500);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('streamStallTimeoutMs', () => {
  it('defaults to 90s', () => {
    expect(streamStallTimeoutMs()).toBe(DEFAULT_STREAM_STALL_TIMEOUT_MS);
  });

  it('honors PROVIDER_STREAM_STALL_TIMEOUT_MS, including 0 to disable the watchdog', () => {
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS = '240000';
    expect(streamStallTimeoutMs()).toBe(240_000);
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS = '0';
    expect(streamStallTimeoutMs()).toBe(0);
  });

  // Per-platform stall override (issue #584): symmetric with
  // PROVIDER_TIMEOUT_<PLATFORM>; per-platform wins over global wins over default.
  it('PROVIDER_STREAM_STALL_TIMEOUT_<PLATFORM> wins over the global value', () => {
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS = '240000';
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA = '30000';
    expect(streamStallTimeoutMs('nvidia')).toBe(30_000);
    // Other platforms stay on the global value.
    expect(streamStallTimeoutMs('groq')).toBe(240_000);
    // And the bare (platform-less) call is unchanged.
    expect(streamStallTimeoutMs()).toBe(240_000);
  });

  it('per-platform override works without a global override (falls back through to the default otherwise)', () => {
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA = '30000';
    expect(streamStallTimeoutMs('nvidia')).toBe(30_000);
    expect(streamStallTimeoutMs('groq')).toBe(DEFAULT_STREAM_STALL_TIMEOUT_MS);
  });

  it('per-platform 0 disables the watchdog for that platform only', () => {
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA = '0';
    expect(streamStallTimeoutMs('nvidia')).toBe(0);
    expect(streamStallTimeoutMs('groq')).toBe(DEFAULT_STREAM_STALL_TIMEOUT_MS);
  });

  it('ignores values above the 32-bit timer ceiling back to the global/default chain (#183)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA = '3000000000';
    expect(streamStallTimeoutMs('nvidia')).toBe(DEFAULT_STREAM_STALL_TIMEOUT_MS);
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS = '240000';
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA = '3000000000';
    expect(streamStallTimeoutMs('nvidia')).toBe(240_000);
    expect(warn).toHaveBeenCalled();
  });

  it('a malformed per-platform value warns and falls back to the global/default chain', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS = '240000';
    process.env.PROVIDER_STREAM_STALL_TIMEOUT_NVIDIA = 'ninety';
    expect(streamStallTimeoutMs('nvidia')).toBe(240_000);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('streamMaxDurationMs', () => {
  it('defaults to 30 minutes', () => {
    expect(streamMaxDurationMs()).toBe(DEFAULT_STREAM_MAX_DURATION_MS);
  });

  it('honors a configured value below the 32-bit timer ceiling', () => {
    process.env.PROVIDER_STREAM_MAX_DURATION_MS = '600000';
    expect(streamMaxDurationMs()).toBe(600_000);
  });

  it('honors exactly 2_147_483_647 (the largest delay setTimeout accepts)', () => {
    process.env.PROVIDER_STREAM_MAX_DURATION_MS = '2147483647';
    expect(streamMaxDurationMs()).toBe(2_147_483_647);
  });

  it('rejects values above the 32-bit timer ceiling back to the default (#1086)', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Node clamps such delays to a 1ms timer, which would abort every stream.
    process.env.PROVIDER_STREAM_MAX_DURATION_MS = '2147483648';
    expect(streamMaxDurationMs()).toBe(DEFAULT_STREAM_MAX_DURATION_MS);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
