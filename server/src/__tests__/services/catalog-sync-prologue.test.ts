// #265: scheduled catalog sync ran DB reads outside its try blocks and the
// scheduler dropped the rejection, tripping the fatal process safety net.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Scheduler } from '../../lib/scheduler.js';

const state = vi.hoisted(() => ({
  throwGetKeys: new Set<string>(),
  throwSetKeys: new Set<string>(),
  throwGetDb: false,
}));

vi.mock('../../db/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db/index.js')>();
  return {
    ...actual,
    getSetting: (key: string) => {
      if (state.throwGetKeys.has(key) || state.throwGetKeys.has('*')) throw new Error('database is locked');
      return actual.getSetting(key);
    },
    setSetting: (key: string, value: string) => {
      if (state.throwSetKeys.has(key) || state.throwSetKeys.has('*')) throw new Error('database is locked');
      return actual.setSetting(key, value);
    },
    getDb: () => {
      if (state.throwGetDb) throw new Error('database is locked');
      return actual.getDb();
    },
  };
});

import { initDb, setSetting } from '../../db/index.js';
import {
  refreshLicenseStatus,
  SETTING_LICENSE_KEY,
  SETTING_LICENSE_STATUS,
  startCatalogSync,
  stopCatalogSync,
  syncCatalog,
} from '../../services/catalog-sync.js';

function makeScheduler() {
  const every: { ms: number; fn: () => void | Promise<void> }[] = [];
  const after: { ms: number; fn: () => void | Promise<void> }[] = [];
  const scheduler: Scheduler = {
    every(ms, fn) {
      every.push({ ms, fn });
      return vi.fn();
    },
    after(ms, fn) {
      after.push({ ms, fn });
      return vi.fn();
    },
  };
  return { scheduler, every, after };
}

async function withRejectionObserver(fn: () => Promise<void>): Promise<unknown[]> {
  const seen: unknown[] = [];
  const onRejection = (reason: unknown) => { seen.push(reason); };
  process.on('unhandledRejection', onRejection);
  try {
    await fn();
    await new Promise((resolve) => setTimeout(resolve, 25));
  } finally {
    process.off('unhandledRejection', onRejection);
  }
  return seen;
}

describe('catalog sync prologue DB errors (#265)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    state.throwGetKeys.clear();
    state.throwSetKeys.clear();
    state.throwGetDb = false;
  });

  it('syncCatalog resolves an error result when prologue reads and the catch-path write both throw', async () => {
    state.throwGetKeys.add('catalog_applied_version');
    state.throwSetKeys.add('catalog_last_error');
    await expect(syncCatalog(false)).resolves.toMatchObject({ ok: false, action: 'error' });
  });

  it('syncCatalog resolves an error result when getDb throws', async () => {
    state.throwGetDb = true;
    await expect(syncCatalog(false)).resolves.toMatchObject({ ok: false, action: 'error' });
  });

  it('refreshLicenseStatus resolves null when its prologue read or cached-status fallback throws', async () => {
    state.throwGetKeys.add('*');
    await expect(refreshLicenseStatus()).resolves.toBeNull();

    state.throwGetKeys.clear();
    setSetting(SETTING_LICENSE_KEY, 'lp_test_key');
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
    state.throwGetKeys.add(SETTING_LICENSE_STATUS);
    await expect(refreshLicenseStatus()).resolves.toBeNull();
  });

  it('a scheduled tick with a DB error does not reject or trip unhandledRejection, schedules a retry, and later ticks still run', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 304 }));
    vi.stubGlobal('fetch', fetchMock);

    const { scheduler, after } = makeScheduler();
    startCatalogSync(scheduler);
    expect(after).toHaveLength(1);

    state.throwGetKeys.add('*');
    const rejections = await withRejectionObserver(async () => {
      await expect(after[0].fn()).resolves.toBeUndefined();
    });
    expect(rejections).toEqual([]);
    // The failed tick scheduled a retry instead of rejecting into the scheduler.
    expect(after).toHaveLength(2);
    expect(fetchMock).not.toHaveBeenCalled();

    state.throwGetKeys.clear();
    const retryRejections = await withRejectionObserver(async () => {
      await expect(after[1].fn()).resolves.toBeUndefined();
    });
    expect(retryRejections).toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();

    // Still registered on the regular interval after the retry succeeded.
    stopCatalogSync();
  });
});
