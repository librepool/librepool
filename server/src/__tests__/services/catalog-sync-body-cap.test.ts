import crypto from 'node:crypto';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, getSetting, initDb } from '../../db/index.js';
import { syncCatalog } from '../../services/catalog-sync.js';

const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const originalPubkey = process.env.CATALOG_PUBKEY;
const originalBaseUrl = process.env.CATALOG_BASE_URL;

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

function signedResponse(payload: unknown): Response {
  const bytes = Buffer.from(JSON.stringify(payload));
  const signature = crypto.sign(null, bytes, privateKey).toString('base64');
  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'x-catalog-signature': signature },
  });
}

function clearCatalogState(): void {
  getDb().prepare(
    "DELETE FROM settings WHERE key IN ('catalog_applied_version', 'catalog_applied_tier', 'catalog_applied_json', 'catalog_last_sync_ms', 'catalog_last_error', 'premium_license_key', 'premium_license_status')",
  ).run();
}

describe('syncCatalog catalog body byte cap (#131)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.CATALOG_PUBKEY = publicPem;
    process.env.CATALOG_BASE_URL = 'https://catalog.test';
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
    if (originalBaseUrl === undefined) delete process.env.CATALOG_BASE_URL;
    else process.env.CATALOG_BASE_URL = originalBaseUrl;
  });

  it('fails sync on an oversized catalog document and cancels before buffering it all', async () => {
    const encoder = new TextEncoder();
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(
          '{"version":"2099.04.01","generatedAt":"2099-04-01T00:00:00.000Z","tier":"monthly","models":[],"quirks":[],"padding":"',
        ));
      },
      pull(controller) {
        if (pulled >= 40) {
          controller.enqueue(encoder.encode('"}'));
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(new Uint8Array(1024 * 1024).fill(0x61));
      },
      cancel() { cancelled = true; },
    });
    const response = new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json', 'x-catalog-signature': 'AAAA' },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return response;
    }));

    const result = await syncCatalog(true);

    expect(result).toMatchObject({ ok: false, action: 'error' });
    expect(result.detail).toMatch(/too large|exceeded/i);
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(40);
    expect(getSetting('catalog_applied_version')).toBeUndefined();
  });

  it('still applies a valid signed ~2MB catalog under the cap', async () => {
    const payload = {
      version: '2099.05.01',
      generatedAt: '2099-05-01T00:00:00.000Z',
      tier: 'monthly',
      models: [catalogEntry('groq')],
      quirks: [],
      padding: 'p'.repeat(2 * 1024 * 1024),
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      if (!String(input).includes('/v1/latest')) return new Response('{}', { status: 404 });
      return signedResponse(payload);
    }));

    const result = await syncCatalog(true);

    expect(result).toMatchObject({ ok: true, action: 'applied', version: '2099.05.01' });
    expect(getSetting('catalog_applied_version')).toBe('2099.05.01');
  });
});
