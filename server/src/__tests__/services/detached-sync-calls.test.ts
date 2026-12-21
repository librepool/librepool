import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

const mocks = vi.hoisted(() => ({
  syncCatalog: vi.fn(),
  validateLicenseKey: vi.fn(),
  storeActivatedLicense: vi.fn(),
}));

vi.mock('../../services/catalog-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/catalog-sync.js')>();
  return {
    ...actual,
    syncCatalog: mocks.syncCatalog,
    validateLicenseKey: mocks.validateLicenseKey,
    storeActivatedLicense: mocks.storeActivatedLicense,
  };
});

import { initDb, getDb } from '../../db/index.js';
import { premiumRouter } from '../../routes/premium.js';
import { activateConfiguredLicense } from '../../services/declarative-config.js';

describe('detached catalog sync calls attach catch handlers (#109)', () => {
  let server: Server;
  let url: string;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    const app = express();
    app.use(express.json());
    app.use('/api/premium', premiumRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  beforeEach(() => {
    mocks.syncCatalog.mockReset();
    mocks.validateLicenseKey.mockReset();
    mocks.storeActivatedLicense.mockReset();
    getDb().prepare("DELETE FROM settings WHERE key IN ('premium_license_key', 'premium_license_status')").run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('DELETE /api/premium/key logs a background sync rejection and still answers', async () => {
    mocks.syncCatalog.mockRejectedValueOnce(new Error('catalog exploded'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await fetch(`${url}/api/premium/key`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect((await res.json()) as { hasKey: boolean }).toMatchObject({ hasKey: false });
    await vi.waitFor(() => {
      expect(warn.mock.calls.some(args => String(args[0]).includes('catalog exploded'))).toBe(true);
    });
    expect(mocks.syncCatalog).toHaveBeenCalledWith(true);
  });

  it('activateConfiguredLicense logs a background sync rejection and resolves', async () => {
    mocks.validateLicenseKey.mockResolvedValue({
      valid: true, plan: 'premium', status: 'active', expiresAt: null,
    });
    mocks.storeActivatedLicense.mockResolvedValue(null);
    mocks.syncCatalog.mockRejectedValueOnce(new Error('catalog exploded'));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await activateConfiguredLicense('flk_valid_test_key');
    await vi.waitFor(() => {
      expect(warn.mock.calls.some(args => String(args[0]).includes('catalog exploded'))).toBe(true);
    });
    expect(mocks.syncCatalog).toHaveBeenCalledWith(true);
  });
});
