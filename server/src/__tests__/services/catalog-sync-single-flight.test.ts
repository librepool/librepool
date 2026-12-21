// #671: concurrent catalog syncs ran in parallel and a slower older payload
// could overwrite a newer applied catalog. syncCatalog now coalesces runs and
// refuses to stamp an older version inside the apply transaction.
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

describe('syncCatalog single-flight (#671)', () => {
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

  it('coalesces concurrent non-forced syncs into one in-flight pass', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (!url.includes('/v1/latest')) return new Response('{}', { status: 404 });
      calls.push(url);
      await gate;
      return signed(catalog('2099.01.01', 'monthly'));
    }));

    const first = syncCatalog(false);
    const second = syncCatalog(false);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    release();
    const [a, b] = await Promise.all([first, second]);
    expect(a).toMatchObject({ ok: true, action: 'applied', version: '2099.01.01' });
    expect(b).toEqual(a);
    expect(calls).toHaveLength(1);
    expect(getSetting('catalog_applied_version')).toBe('2099.01.01');
  });

  it('queues exactly one forced follow-up after an in-flight pass and uses the new key', async () => {
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const authHeaders: Array<string | undefined> = [];
    let request = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes('/v1/latest')) return new Response('{}', { status: 404 });
      request++;
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get('authorization') ?? undefined);
      if (request === 1) {
        await firstGate;
        return signed(catalog('2099.01.01', 'monthly'));
      }
      if (request === 2) return signed(catalog('2099.01.02', 'live'));
      return signed(catalog('2099.01.03', 'live'));
    }));

    const first = syncCatalog(true);
    // The first pass captured the key before this change; the follow-up must
    // read the new key/tier.
    setSetting('premium_license_key', 'lp_test_key_123');
    const second = syncCatalog(true);
    const third = syncCatalog(true);
    releaseFirst();
    const [a, b, c] = await Promise.all([first, second, third]);

    expect(a).toMatchObject({ ok: true, action: 'applied', version: '2099.01.01', tier: 'monthly' });
    expect(b).toMatchObject({ ok: true, action: 'applied', version: '2099.01.02', tier: 'live' });
    expect(c).toEqual(b);
    expect(authHeaders).toEqual([undefined, 'Bearer lp_test_key_123']);
    expect(getSetting('catalog_applied_version')).toBe('2099.01.02');
    expect(getSetting('catalog_applied_tier')).toBe('live');
  });

  it('never stamps an older catalog over a newer applied version', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      await gate;
      return signed(catalog('2099.01.01', 'monthly'));
    }));

    const pending = syncCatalog(true);
    // Simulate another process applying a newer catalog while this fetch is in
    // flight (the write-time guard must still reject the stale response).
    setSetting('catalog_applied_version', '2099.01.02');
    setSetting('catalog_applied_tier', 'live');
    setSetting('catalog_applied_json', '{"marker":"newer"}');
    release();
    const result = await pending;

    expect(result).toMatchObject({ ok: true, action: 'skipped_older', version: '2099.01.01' });
    expect(getSetting('catalog_applied_version')).toBe('2099.01.02');
    expect(getSetting('catalog_applied_tier')).toBe('live');
    expect(getSetting('catalog_applied_json')).toBe('{"marker":"newer"}');
  });

  it('compares catalog versions numerically, not lexicographically', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog('2099.01.10', 'live'));
    }));
    setSetting('catalog_applied_version', '2099.1.2');
    setSetting('catalog_applied_tier', 'monthly');
    const newer = await syncCatalog(true);
    expect(newer).toMatchObject({ ok: true, action: 'applied', version: '2099.01.10' });

    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog('2099.1.2', 'monthly'));
    }));
    const older = await syncCatalog(true);
    expect(older).toMatchObject({ ok: true, action: 'skipped_older', version: '2099.1.2' });
    expect(getSetting('catalog_applied_version')).toBe('2099.01.10');
  });

  it('treats missing version components as zero (1.0 == 1.0.0)', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signed(catalog('2099.1', 'live'));
    }));
    setSetting('catalog_applied_version', '2099.1.0');
    setSetting('catalog_applied_tier', 'live');
    const same = await syncCatalog(true);
    expect(same).toMatchObject({ ok: true, action: 'up_to_date', version: '2099.1' });
  });

  it('queues a fresh follow-up for a force caller arriving during the queued pass', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    let secondStarted!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const secondStartedP = new Promise<void>((resolve) => { secondStarted = resolve; });
    const authHeaders: Array<string | undefined> = [];
    let request = 0;
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (!url.includes('/v1/latest')) return new Response('{}', { status: 404 });
      request++;
      const headers = new Headers(init?.headers);
      authHeaders.push(headers.get('authorization') ?? undefined);
      if (request === 1) {
        await firstGate;
        return signed(catalog('2099.01.01', 'monthly'));
      }
      if (request === 2) {
        secondStarted();
        await secondGate;
        return signed(catalog('2099.01.02', 'live'));
      }
      return signed(catalog('2099.01.03', 'live'));
    }));

    const first = syncCatalog(true);
    setSetting('premium_license_key', 'lp_test_key_1');
    const second = syncCatalog(true);
    releaseFirst();
    await secondStartedP;
    setSetting('premium_license_key', 'lp_test_key_2');
    const third = syncCatalog(true);
    releaseSecond();
    const [a, b, c] = await Promise.all([first, second, third]);

    expect(third).not.toBe(second);
    expect(a).toMatchObject({ ok: true, version: '2099.01.01' });
    expect(b).toMatchObject({ ok: true, version: '2099.01.02', tier: 'live' });
    expect(c).toMatchObject({ ok: true, version: '2099.01.03', tier: 'live' });
    expect(authHeaders).toEqual([undefined, 'Bearer lp_test_key_1', 'Bearer lp_test_key_2']);
    expect(getSetting('catalog_applied_version')).toBe('2099.01.03');
  });
});

