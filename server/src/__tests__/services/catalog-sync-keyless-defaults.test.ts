// #309: syncCatalog must not consume the one-shot keyless-defaults step on a
// catalog it rejects as older than MIN_CATALOG_VERSION.
import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, getSetting, initDb, setSetting } from '../../db/index.js';
import { MIN_CATALOG_VERSION, syncCatalog, reapplyCachedCatalog } from '../../services/catalog-sync.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const originalPubkey = process.env.CATALOG_PUBKEY;

function catalogEntry(platform: string) {
  return {
    platform,
    modelId: `test-${platform}`,
    displayName: `Test ${platform}`,
    intelligenceRank: 10,
    speedRank: 5,
    sizeLabel: 'Medium',
    limits: { rpm: 30, rpd: 1000, tpm: 6000, tpd: null },
    monthlyTokenBudget: '~1M',
    contextWindow: 8192,
    enabled: true,
    supportsVision: false,
    supportsTools: true,
  };
}

function catalog(version: string, platforms: string[]) {
  return {
    version,
    generatedAt: new Date().toISOString(),
    tier: 'monthly',
    models: platforms.map(catalogEntry),
    quirks: [],
  };
}

function signed(payload: unknown): Response {
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = crypto.sign(null, bytes, privateKey).toString('base64');
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'x-catalog-signature': signature },
  });
}

const sentinelPlatforms = () =>
  (getDb().prepare('SELECT platform FROM api_keys ORDER BY platform').all() as { platform: string }[])
    .map(row => row.platform);

describe('syncCatalog keyless defaults gating (#309)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.CATALOG_PUBKEY = publicPem;
    initDb(':memory:');
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  afterAll(() => {
    if (originalPubkey === undefined) delete process.env.CATALOG_PUBKEY;
    else process.env.CATALOG_PUBKEY = originalPubkey;
  });

  it('leaves keyless defaults pending on a stale catalog, then enables on a valid one', async () => {
    const staleVersion = '2000.01.01';
    expect(staleVersion < MIN_CATALOG_VERSION).toBe(true);
    expect(getSetting('keyless_defaults')).toBe('pending');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog(staleVersion, ['kilo']));
    }));
    const skipped = await syncCatalog(true);
    expect(skipped).toMatchObject({ ok: true, action: 'skipped_older', version: staleVersion });
    expect(sentinelPlatforms()).toEqual([]);
    expect(getSetting('keyless_defaults')).toBe('pending');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog('2099.01.01', ['aihorde']));
    }));
    const applied = await syncCatalog(true);
    expect(applied).toMatchObject({ ok: true, action: 'applied', version: '2099.01.01' });
    expect(getSetting('keyless_defaults')).toBe('done');
    expect(sentinelPlatforms()).toEqual(['aihorde']);
  });

  it('consumes pending defaults on up_to_date when the fetched catalog is already applied', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.02');
    setSetting('catalog_applied_tier', 'monthly');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog('2099.01.02', ['aihorde']));
    }));
    const result = await syncCatalog(true);
    expect(result).toMatchObject({ ok: true, action: 'up_to_date', version: '2099.01.02' });
    expect(getSetting('keyless_defaults')).toBe('done');
    expect(sentinelPlatforms()).toEqual(['aihorde']);
  });

  it('leaves pending defaults alone when the fetched catalog is older than the applied one', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.03');
    setSetting('catalog_applied_tier', 'monthly');

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog('2099.01.02', ['aihorde']));
    }));
    const result = await syncCatalog(true);
    expect(result).toMatchObject({ ok: true, action: 'skipped_older', version: '2099.01.02' });
    expect(getSetting('keyless_defaults')).toBe('pending');
    expect(sentinelPlatforms()).toEqual([]);
  });

  it('retries pending keyless defaults on 304 response (regression for #1178)', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.04');
    setSetting('catalog_applied_tier', 'monthly');
    // Cache the applied catalog so the 304 path has something to run keyless defaults against
    const cachedJson = JSON.stringify(catalog('2099.01.04', ['kilo', 'aihorde']));
    setSetting('catalog_applied_json', cachedJson);

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      // Return 304 - catalog unchanged
      return new Response(null, { status: 304 });
    }));

    const result = await syncCatalog(false);
    expect(result).toMatchObject({ ok: true, action: 'up_to_date', version: '2099.01.04' });
    // After the fix, pending keyless defaults should be consumed on 304
    expect(getSetting('keyless_defaults')).toBe('done');
    expect(sentinelPlatforms()).toEqual(['aihorde', 'kilo']);
    // The 304 retry must not rewrite the cached catalog state
    expect(getSetting('catalog_applied_json')).toBe(cachedJson);
    expect(getSetting('catalog_applied_version')).toBe('2099.01.04');
    expect(getSetting('catalog_applied_tier')).toBe('monthly');
  });

  it('retries pending keyless defaults on boot cached catalog re-apply', () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.05');
    setSetting('catalog_applied_tier', 'monthly');
    setSetting('catalog_applied_json', JSON.stringify(catalog('2099.01.05', ['kilo', 'ovh'])));

    const result = reapplyCachedCatalog();
    expect(result.reapplied).toBe(true);
    expect(getSetting('keyless_defaults')).toBe('done');
    expect(sentinelPlatforms()).toEqual(['kilo', 'ovh']);
  });

  it('leaves pending keyless defaults alone on 304 when the cached catalog does not match the applied version', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.05');
    setSetting('catalog_applied_tier', 'monthly');
    // A cache out of sync with the applied state: the 304 confirms 2099.01.05,
    // but the cached document is the older 2099.01.04 - the wrong catalog to
    // grant providers from.
    setSetting('catalog_applied_json', JSON.stringify(catalog('2099.01.04', ['kilo', 'aihorde'])));

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return new Response(null, { status: 304 });
    }));

    const result = await syncCatalog(false);
    expect(result).toMatchObject({ ok: true, action: 'up_to_date', version: '2099.01.05' });
    expect(getSetting('keyless_defaults')).toBe('pending');
    expect(sentinelPlatforms()).toEqual([]);
  });

  it('leaves pending keyless defaults alone on 304 when the cached catalog has a different tier', async () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.06');
    setSetting('catalog_applied_tier', 'live');
    // Same version, but the cached document is the monthly tier - not what
    // the 304 confirms.
    setSetting('catalog_applied_json', JSON.stringify(catalog('2099.01.06', ['kilo'])));

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return new Response(null, { status: 304 });
    }));

    const result = await syncCatalog(false);
    expect(result).toMatchObject({ ok: true, action: 'up_to_date', version: '2099.01.06' });
    expect(getSetting('keyless_defaults')).toBe('pending');
    expect(sentinelPlatforms()).toEqual([]);
  });

  it('leaves pending keyless defaults alone on boot re-apply when the cached catalog is older than the recorded version', () => {
    getDb().prepare('DELETE FROM api_keys').run();
    setSetting('keyless_defaults', 'pending');
    setSetting('catalog_applied_version', '2099.01.05');
    setSetting('catalog_applied_tier', 'monthly');
    // Downgraded cache: the re-apply re-applies the document, but the older
    // document must not be used to grant providers.
    setSetting('catalog_applied_json', JSON.stringify(catalog('2099.01.04', ['kilo'])));

    const result = reapplyCachedCatalog();
    expect(result.reapplied).toBe(true);
    expect(getSetting('keyless_defaults')).toBe('pending');
    expect(sentinelPlatforms()).toEqual([]);
  });
});
