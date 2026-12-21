// #147: the catalog 304 token includes the tier, so a license expiry or
// renewal between catalog version bumps still reaches polling clients.
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getSetting, initDb, setSetting } from '../../db/index.js';
import { syncCatalog } from '../../services/catalog-sync.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const originalPubkey = process.env.CATALOG_PUBKEY;

function catalog(version: string, tier: 'live' | 'monthly') {
  return {
    version,
    generatedAt: new Date().toISOString(),
    tier,
    models: [],
    quirks: [],
  };
}

function signed(payload: unknown): Response {
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = crypto.sign(null, bytes, privateKey).toString('base64');
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: {
      'Content-Type': 'application/json',
      'x-catalog-signature': signature,
    },
  });
}

function clearCatalogState() {
  getDb().prepare(
    "DELETE FROM settings WHERE key IN ('catalog_applied_version', 'catalog_applied_tier', 'catalog_applied_json', 'catalog_last_sync_ms', 'catalog_last_error', 'premium_license_key', 'premium_license_status')",
  ).run();
}

describe('syncCatalog tier-aware since token (#147)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.CATALOG_PUBKEY = publicPem;
    initDb(':memory:');
  });

  beforeEach(() => {
    clearCatalogState();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (originalPubkey === undefined) delete process.env.CATALOG_PUBKEY;
    else process.env.CATALOG_PUBKEY = originalPubkey;
  });

  it('polls with the applied tier token and applies a same-version downgrade', async () => {
    setSetting('catalog_applied_version', '2099.01.02');
    setSetting('catalog_applied_tier', 'live');
    setSetting('catalog_applied_json', JSON.stringify(catalog('2099.01.02', 'live')));
    setSetting('premium_license_key', 'lp_now_expired');
    const requested: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith('/v1/latest')) return new Response('{}', { status: 404 });
      requested.push(url.toString());
      // Simulate the feed: only an exact version:tier match short-circuits.
      if (url.searchParams.get('since') === '2099.01.02:monthly') return new Response(null, { status: 304 });
      return signed(catalog('2099.01.02', 'monthly'));
    }));

    const downgraded = await syncCatalog(false);
    expect(requested).toHaveLength(1);
    expect(new URL(requested[0]).searchParams.get('since')).toBe('2099.01.02:live');
    expect(downgraded).toMatchObject({ ok: true, action: 'applied', version: '2099.01.02', tier: 'monthly' });
    expect(getSetting('catalog_applied_tier')).toBe('monthly');

    const unchanged = await syncCatalog(false);
    expect(requested).toHaveLength(2);
    expect(new URL(requested[1]).searchParams.get('since')).toBe('2099.01.02:monthly');
    expect(unchanged).toMatchObject({ ok: true, action: 'up_to_date', version: '2099.01.02' });
  });
});
