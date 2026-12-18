import { beforeAll, describe, expect, it, vi } from 'vitest';
import express from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { initDb, setSetting } from '../../db/index.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { premiumRouter } from '../../routes/premium.js';
import { SETTING_LICENSE_KEY } from '../../services/catalog-sync.js';
import { maskKey } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('GET /api/premium masks short license keys (#590)', () => {
  let server: Server;
  let url: string;
  let token: string;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    token = mintDashboardToken();
    const app = express();
    app.use(express.json());
    app.use('/api/premium', requireAuth, premiumRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  it('uses the shared maskKey for short and long keys', async () => {
    for (const key of ['short', 'shortkey', '1234567890', 'flk_1234567890abcdef']) {
      setSetting(SETTING_LICENSE_KEY, key);
      const res = await fetch(`${url}/api/premium`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { maskedKey: string };
      expect(body.maskedKey, key).toBe(maskKey(key));
      expect(body.maskedKey, key).not.toBe(key);
    }
  });
});
