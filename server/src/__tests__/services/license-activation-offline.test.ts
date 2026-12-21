import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { initDb, getSetting, setSetting } from '../../db/index.js';
import {
  SETTING_LICENSE_KEY,
  SETTING_LICENSE_STATUS,
  catalogFetch,
  getCachedLicenseStatus,
  refreshLicenseStatus,
  startCatalogSync,
  stopCatalogSync,
  storeActivatedLicense,
  validateLicenseKey,
} from '../../services/catalog-sync.js';
import type { Scheduler } from '../../lib/scheduler.js';

function networkFailure(): TypeError {
  const err = new TypeError('fetch failed');
  (err as { cause?: unknown }).cause = Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' });
  return err;
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

afterEach(() => {
  stopCatalogSync();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('storeActivatedLicense', () => {
  it('keeps the activation answer when the follow-up check cannot reach the service', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.stubGlobal('fetch', vi.fn(async () => { throw networkFailure(); }));

    const pending = storeActivatedLicense('fla_TESTKEY', {
      valid: true, plan: 'annual', status: 'active', expiresAt: '2027-11-24T00:14:00.000Z',
    });
    await vi.runAllTimersAsync();
    await pending;

    expect(getSetting(SETTING_LICENSE_KEY)).toBe('fla_TESTKEY');
    expect(getCachedLicenseStatus()).toMatchObject({
      valid: true, plan: 'annual', status: 'active', expiresAt: '2027-11-24T00:14:00.000Z',
    });
  });

  it('lets a reachable check overwrite the activation answer', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json({
      valid: true, plan: 'annual', status: 'active', expiresAt: '2027-11-24T00:14:00.000Z', cancelAtPeriodEnd: true,
    })));
    await storeActivatedLicense('fla_TESTKEY', { valid: true, plan: 'annual', status: 'active', expiresAt: null });
    expect(getCachedLicenseStatus()).toMatchObject({ cancelAtPeriodEnd: true, expiresAt: '2027-11-24T00:14:00.000Z' });
  });
});

describe('license service body classification and caps (#112)', () => {
  const badBodies = [
    ['HTML', '<!DOCTYPE html><html><body>gateway error secret-page</body></html>'],
    ['truncated JSON', '{"valid":true,"plan":"ann'],
  ] as const;

  it.each(badBodies)('activation reports a non-JSON 200 (%s) as a malformed body, not unreachable', async (_kind, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } })));

    await expect(validateLicenseKey('fla_TESTKEY')).resolves.toBeNull();
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/license activation returned a non-JSON response/i);
    expect(logs).not.toMatch(/unreachable/i);
    expect(logs).not.toContain('secret-page');
  });

  it('activation keeps an aborted body read classified as unreachable, not non-JSON', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const abort = new DOMException('The operation was aborted.', 'AbortError');
    const stream = new ReadableStream<Uint8Array>({
      start(controller) { controller.error(abort); },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    await expect(validateLicenseKey('fla_TESTKEY')).resolves.toBeNull();
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/license activation unreachable/i);
    expect(logs).not.toMatch(/non-JSON/i);
  });

  it('activation caps an oversized 200 body without buffering the whole stream', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { pulls++; c.enqueue(chunk); if (pulls >= 12) c.close(); },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    await expect(validateLicenseKey('fla_TESTKEY')).resolves.toBeNull();
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(2);
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/license activation .*(too large|non-JSON)/i);
    expect(logs).not.toMatch(/unreachable/i);
  });

  it.each(badBodies)('license check reports a non-JSON 200 (%s) without overwriting the cached status', async (_kind, body) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cached = { valid: true, plan: 'annual', status: 'active', expiresAt: '2027-11-24T00:14:00.000Z', checkedAtMs: 123 };
    setSetting(SETTING_LICENSE_KEY, 'fla_TESTKEY');
    setSetting(SETTING_LICENSE_STATUS, JSON.stringify(cached));
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/html' } })));

    await expect(refreshLicenseStatus()).resolves.toEqual(cached);
    expect(getCachedLicenseStatus()).toEqual(cached);
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/license check returned a non-JSON response/i);
    expect(logs).not.toMatch(/unreachable/i);
    expect(logs).not.toContain('secret-page');
  });

  it('license check rejects a valid-JSON body without a boolean valid field and keeps the cache', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cached = { valid: true, plan: 'annual', status: 'active', expiresAt: null, checkedAtMs: 123 };
    setSetting(SETTING_LICENSE_KEY, 'fla_TESTKEY');
    setSetting(SETTING_LICENSE_STATUS, JSON.stringify(cached));
    vi.stubGlobal('fetch', vi.fn(async () => json({ valid: 'yes', plan: 'lifetime', status: 7, injected: true })));

    await expect(refreshLicenseStatus()).resolves.toEqual(cached);
    expect(getCachedLicenseStatus()).toEqual(cached);
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/license check .*unexpected body/i);
  });

  it('license check normalizes/caches only known status fields from a garbage-shaped JSON body', async () => {
    setSetting(SETTING_LICENSE_KEY, 'fla_TESTKEY');
    vi.stubGlobal('fetch', vi.fn(async () => json({
      valid: true, plan: 'lifetime', status: 'active', expiresAt: '2027-11-24T00:14:00.000Z', injected: 'nope',
    })));

    const status = await refreshLicenseStatus();
    expect(status).toMatchObject({ valid: true, plan: null, status: 'active', expiresAt: '2027-11-24T00:14:00.000Z' });
    expect(status).not.toHaveProperty('injected');
    expect(getCachedLicenseStatus()).not.toHaveProperty('injected');
  });

  it('license check caps an oversized 200 body and falls back to the cache', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const cached = { valid: true, plan: 'annual', status: 'active', expiresAt: null, checkedAtMs: 123 };
    setSetting(SETTING_LICENSE_KEY, 'fla_TESTKEY');
    setSetting(SETTING_LICENSE_STATUS, JSON.stringify(cached));
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { pulls++; c.enqueue(chunk); if (pulls >= 12) c.close(); },
      cancel() { cancelled = true; },
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(stream, { status: 200 })));

    await expect(refreshLicenseStatus()).resolves.toEqual(cached);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(2);
    const logs = warn.mock.calls.map(c => String(c[0])).join('\n');
    expect(logs).toMatch(/license check .*(too large|non-JSON)/i);
    expect(logs).not.toMatch(/unreachable/i);
  });
});

describe('catalogFetch without a fallback (server and Docker)', () => {
  it('retries once after a network-level failure', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    const nodeFetch = vi.fn()
      .mockRejectedValueOnce(networkFailure())
      .mockResolvedValueOnce(json({ ok: true }));
    vi.stubGlobal('fetch', nodeFetch);

    const pending = catalogFetch('https://catalog.test/v1/license/check');
    await vi.runAllTimersAsync();
    expect(await (await pending).json()).toEqual({ ok: true });
    expect(nodeFetch).toHaveBeenCalledTimes(2);
  });
});

describe('scheduled sync retries', () => {
  function makeScheduler() {
    const after: { ms: number; fn: () => void | Promise<void> }[] = [];
    const scheduler: Scheduler = {
      every: () => () => {},
      after(ms, fn) {
        after.push({ ms, fn });
        return () => {};
      },
    };
    return { scheduler, after };
  }

  it('tries again in 15 minutes, then 30, after failed syncs instead of waiting 12 hours', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    const { scheduler, after } = makeScheduler();
    startCatalogSync(scheduler);

    await after[0].fn(); // boot sync fails
    expect(after[1]?.ms).toBe(15 * 60 * 1000);
    await after[1].fn(); // retry fails again
    expect(after[2]?.ms).toBe(30 * 60 * 1000);
  });

  it('schedules no retry once sync is stopped', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 503 })));
    const { scheduler, after } = makeScheduler();
    startCatalogSync(scheduler);
    stopCatalogSync();
    await after[0].fn();
    expect(after).toHaveLength(1);
  });
});
