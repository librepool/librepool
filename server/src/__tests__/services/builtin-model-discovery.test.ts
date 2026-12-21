import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  builtinDiscoveryMode,
  autoRegistrable,
  builtinDiscoveryEligibility,
  registerDiscoveredModels,
  resetBuiltinDiscoveryThrottle,
  runBuiltinModelDiscovery,
  startBuiltinModelDiscovery,
  triggerBuiltinModelDiscovery,
} from '../../services/builtin-model-discovery.js';
import { NodeScheduler } from '../../lib/scheduler.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { recordCatalogModelTombstone, isCatalogManagedModel } from '../../services/model-state.js';

// #1348: built-in OpenAI-compatible providers the signed catalog carries no
// models for fill their list from their own /models. These tests pin the
// eligibility rules (allowlist, catalog-managed, Premium-gated), the
// precedence of catalog and user rows over discovered ones, and how the
// catalog adopts and retires discovered rows later.

type AnyCatalog = Parameters<typeof applyCatalog>[1];

const realFetch = globalThis.fetch;
const ORIGINAL_MODE = process.env.BUILTIN_MODEL_DISCOVERY;
const ORIGINAL_PATTERNS = process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;

function catalogModel(platform: string, modelId: string, enabled = true): AnyCatalog['models'][number] {
  return {
    platform,
    modelId,
    displayName: `${modelId} (catalog)`,
    intelligenceRank: 10,
    speedRank: 5,
    sizeLabel: 'Large',
    limits: { rpm: 30, rpd: 1000, tpm: null, tpd: null },
    monthlyTokenBudget: '~1M',
    contextWindow: 131072,
    enabled,
    supportsVision: false,
    supportsTools: true,
  };
}

function catalogOf(models: AnyCatalog['models'], extra: Partial<AnyCatalog> = {}): AnyCatalog {
  return { version: '2099.01.01', generatedAt: new Date().toISOString(), tier: 'monthly', models, quirks: [], ...extra };
}

/** Pretend `catalog` was the last one applied (what appliedCatalogPlatforms reads). */
function cacheAppliedCatalog(catalog: AnyCatalog): void {
  getDb().prepare(`
    INSERT INTO settings (key, value) VALUES ('catalog_applied_json', ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(JSON.stringify(catalog));
}

function addKey(platform: string, secret = 'sk-test', status = 'healthy'): number {
  const { encrypted, iv, authTag } = encrypt(secret);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, '', ?, ?, ?, ?, 1)
  `).run(platform, encrypted, iv, authTag, status);
  return Number(info.lastInsertRowid);
}

function stubModels(ids: Array<string | Record<string, unknown>>) {
  const mock = vi.fn(async () => new Response(
    JSON.stringify({ object: 'list', data: ids.map(id => typeof id === 'string' ? { id } : id) }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  ));
  globalThis.fetch = mock as any;
  return mock;
}

function rows(platform: string) {
  return getDb().prepare(
    'SELECT id, model_id, source, display_name, enabled, key_id FROM models WHERE platform = ? ORDER BY model_id',
  ).all(platform) as Array<{ id: number; model_id: string; source: string; display_name: string; enabled: number; key_id: number | null }>;
}

describe('built-in model discovery (#1348)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.BUILTIN_MODEL_DISCOVERY = 'auto';
    delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    initDb(':memory:');
    resetBuiltinDiscoveryThrottle();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
    if (ORIGINAL_MODE === undefined) delete process.env.BUILTIN_MODEL_DISCOVERY;
    else process.env.BUILTIN_MODEL_DISCOVERY = ORIGINAL_MODE;
    if (ORIGINAL_PATTERNS === undefined) delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    else process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS = ORIGINAL_PATTERNS;
  });

  it('defaults to manual so nothing is registered without the operator picking it', () => {
    delete process.env.BUILTIN_MODEL_DISCOVERY;
    expect(builtinDiscoveryMode()).toBe('manual');
    process.env.BUILTIN_MODEL_DISCOVERY = 'auto';
    expect(builtinDiscoveryMode()).toBe('auto');
  });

  describe('eligibility', () => {
    it('lets Fetch models reach any built-in OpenAI-compatible provider with no catalog rows', () => {
      const db = getDb();
      for (const platform of ['siliconflow', 'longcat', 'radeon', 'routeway']) {
        expect(builtinDiscoveryEligibility(db, platform).eligible).toBe(true);
      }
      // Catalog-managed providers are never discoverable, whatever their state.
      expect(builtinDiscoveryEligibility(db, 'groq')).toMatchObject({ eligible: false, reason: 'catalog_managed' });
      expect(builtinDiscoveryEligibility(db, 'custom').eligible).toBe(false);
    });

    it('is off limits once the applied catalog lists the platform, even with a disabled row', () => {
      cacheAppliedCatalog(catalogOf([catalogModel('siliconflow', 'Qwen/Qwen3-8B', false)]));
      expect(builtinDiscoveryEligibility(getDb(), 'siliconflow')).toMatchObject({ eligible: false, reason: 'catalog_managed' });
      expect(builtinDiscoveryEligibility(getDb(), 'longcat').eligible).toBe(true);
    });

    it('honors a names-only managedPlatforms entry (Premium window, no rows in this tier)', () => {
      cacheAppliedCatalog(catalogOf([], { managedPlatforms: ['longcat'] }));
      expect(builtinDiscoveryEligibility(getDb(), 'longcat')).toMatchObject({ eligible: false, reason: 'catalog_managed' });
    });

    it('can be switched off', () => {
      process.env.BUILTIN_MODEL_DISCOVERY = 'off';
      expect(builtinDiscoveryEligibility(getDb(), 'siliconflow')).toMatchObject({ eligible: false, reason: 'disabled' });
    });
  });

  describe('registration precedence', () => {
    it('writes discovered rows that route like catalog rows but are marked discovered', () => {
      const result = registerDiscoveredModels(getDb(), 'siliconflow', [{ modelId: 'deepseek-ai/DeepSeek-V3', contextWindow: 65536 }], { explicit: false });
      expect(result.created).toEqual(['deepseek-ai/DeepSeek-V3']);
      const [row] = rows('siliconflow');
      expect(row).toMatchObject({ model_id: 'deepseek-ai/DeepSeek-V3', source: 'discovered', enabled: 1, key_id: null });
      expect(getDb().prepare('SELECT 1 FROM fallback_config WHERE model_db_id = ?').get(row!.id)).toBeTruthy();
      // Deleting one records a catalog tombstone, the "stays deleted" contract.
      expect(isCatalogManagedModel({ platform: 'siliconflow', key_id: null, source: 'discovered' })).toBe(true);
    });

    it('never overwrites an existing catalog or user row', () => {
      const db = getDb();
      db.prepare(`INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, source)
                  VALUES ('siliconflow', 'from-user', 'Mine', 1, 1, 'Large', 'user')`).run();
      const result = registerDiscoveredModels(db, 'siliconflow', [{ modelId: 'from-user' }, { modelId: 'fresh' }], { explicit: true });
      expect(result.existing).toEqual(['from-user']);
      expect(result.created).toEqual(['fresh']);
      expect(rows('siliconflow').find(r => r.model_id === 'from-user')).toMatchObject({ source: 'user', display_name: 'Mine' });
    });

    it('keeps a deleted model deleted on automatic passes; an explicit pick lifts it', () => {
      const db = getDb();
      recordCatalogModelTombstone(db, 'chat', 'siliconflow', 'gone');
      expect(registerDiscoveredModels(db, 'siliconflow', [{ modelId: 'gone' }], { explicit: false }).tombstoned).toEqual(['gone']);
      expect(rows('siliconflow')).toEqual([]);
      expect(registerDiscoveredModels(db, 'siliconflow', [{ modelId: 'gone' }], { explicit: true }).created).toEqual(['gone']);
    });
  });

  describe('automatic filtering', () => {
    it('registers chat models only and skips models the upstream prices as paid', () => {
      const { accepted, nonChat, paid } = autoRegistrable([
        { id: 'chat-a', ownedBy: null },
        { id: 'text-embedding-3', ownedBy: null, kind: 'embedding' },
        { id: 'black-forest-labs/FLUX.1-schnell', ownedBy: null, kind: 'image' },
        { id: 'paid-chat', ownedBy: null, priceNote: '$1/M in $2/M out', isFree: false },
        { id: 'free-chat', ownedBy: null, priceNote: 'free', isFree: true },
      ], 'siliconflow');
      expect(accepted.map(m => m.id)).toEqual(['chat-a', 'free-chat']);
      expect(nonChat).toBe(2);
      expect(paid).toBe(1);
    });

    it('applies CUSTOM_MODEL_SYNC_FREE_PATTERNS when set', () => {
      process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS = '*:free';
      const { accepted } = autoRegistrable([{ id: 'a:free', ownedBy: null }, { id: 'b', ownedBy: null }], 'siliconflow');
      expect(accepted.map(m => m.id)).toEqual(['a:free']);
    });

    it('adds nothing for a provider with no free policy', () => {
      const { accepted } = autoRegistrable([
        { id: 'a:free', ownedBy: null, priceNote: 'free', isFree: true },
        { id: 'plain', ownedBy: null },
      ], 'routeway');
      expect(accepted).toEqual([]);
    });

    it('adds only zero-priced routes for a priced-listing provider and never a paid model', () => {
      const models = [
        { id: 'free-route', ownedBy: null, priceNote: 'free', isFree: true },
        { id: 'paid-route', ownedBy: null, priceNote: '$1/M in $2/M out', isFree: false },
        { id: 'unpriced-route', ownedBy: null },
      ];
      expect(autoRegistrable(models, 'openrouter').accepted.map(m => m.id)).toEqual(['free-route']);
      expect(autoRegistrable([{ id: 'paid', ownedBy: null, priceNote: '$1/M in', isFree: false }], 'longcat').accepted).toEqual([]);
    });

    it('applies per-provider id patterns such as unorouter :free and bazaarlink auto:free', () => {
      const models = [
        { id: 'glm-5.3-flash:free', ownedBy: null },
        { id: 'glm-5.3-flash', ownedBy: null },
        { id: 'auto:free', ownedBy: null },
      ];
      expect(autoRegistrable(models, 'unorouter').accepted.map(m => m.id)).toEqual(['glm-5.3-flash:free', 'auto:free']);
      expect(autoRegistrable(models, 'bazaarlink').accepted.map(m => m.id)).toEqual(['auto:free']);
    });

    it('registers a policy-covered provider on auto passes only when BUILTIN_MODEL_DISCOVERY=auto', async () => {
      addKey('unorouter', 'sk-uno');
      const mock = stubModels(['glm-5.3-flash:free', 'glm-5.3-flash']);
      process.env.BUILTIN_MODEL_DISCOVERY = 'manual';
      expect((await runBuiltinModelDiscovery(getDb(), 'unorouter')).platforms).toBe(0);
      expect(mock).not.toHaveBeenCalled();

      process.env.BUILTIN_MODEL_DISCOVERY = 'auto';
      const result = await runBuiltinModelDiscovery(getDb(), 'unorouter');
      expect(result.added).toBe(1);
      expect(rows('unorouter').map(r => r.model_id)).toEqual(['glm-5.3-flash:free']);
    });
  });

  describe('runBuiltinModelDiscovery', () => {
    it('fetches the registered base URL with the stored key and registers new chat models', async () => {
      addKey('siliconflow', 'sk-silicon');
      const mock = stubModels(['deepseek-ai/DeepSeek-V3', 'BAAI/bge-m3-embedding', 'Qwen/Qwen3-8B']);

      const result = await runBuiltinModelDiscovery(getDb());

      expect(String(mock.mock.calls[0]![0])).toBe('https://api.siliconflow.com/v1/models');
      const init = mock.mock.calls[0]![1] as RequestInit;
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-silicon');
      expect(result.added).toBe(2);
      expect(result.nonChatSkipped).toBe(1);
      expect(rows('siliconflow').map(r => r.model_id)).toEqual(['Qwen/Qwen3-8B', 'deepseek-ai/DeepSeek-V3']);
    });

    it('does nothing for a platform without a usable key, or in manual mode', async () => {
      const mock = stubModels(['x']);
      expect((await runBuiltinModelDiscovery(getDb())).platforms).toBe(0);
      addKey('siliconflow');
      process.env.BUILTIN_MODEL_DISCOVERY = 'manual';
      expect((await runBuiltinModelDiscovery(getDb())).platforms).toBe(0);
      expect(mock).not.toHaveBeenCalled();
    });

    it('never registers anything automatically for a provider outside the allowlist', async () => {
      addKey('routeway');
      const mock = stubModels(['a:free']);
      await runBuiltinModelDiscovery(getDb(), 'routeway');
      expect(triggerBuiltinModelDiscovery(getDb(), 'routeway', 'key_added')).toBeNull();
      expect(mock).not.toHaveBeenCalled();
      expect(rows('routeway')).toEqual([]);
    });

    it('records upstream failures without throwing', async () => {
      addKey('longcat');
      globalThis.fetch = vi.fn(async () => new Response('{"error":{"message":"bad key"}}', { status: 401 })) as any;
      const result = await runBuiltinModelDiscovery(getDb());
      expect(result.failures).toEqual([{ platform: 'longcat', error: expect.stringContaining('rejected the key') }]);
    });

    it('skips an undecryptable first key and discovers with a healthy sibling (#274)', async () => {
      const db = getDb();
      db.prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES ('siliconflow', '', 'not-ciphertext', '0', '0', 'healthy', 1)
      `).run();
      addKey('siliconflow', 'sk-good');
      const mock = stubModels(['deepseek-ai/DeepSeek-V3']);

      const result = await runBuiltinModelDiscovery(db);

      expect(result.failures).toEqual([]);
      expect(result.added).toBe(1);
      expect(rows('siliconflow').map(r => r.model_id)).toEqual(['deepseek-ai/DeepSeek-V3']);
      const init = mock.mock.calls[0]![1] as RequestInit;
      expect((init.headers as Record<string, string>).Authorization).toBe('Bearer sk-good');
    });

    it('tries the next key when the first is rejected, then registers its models (#274)', async () => {
      addKey('longcat', 'bad-key');
      addKey('longcat', 'good-key');
      const mock = vi.fn(async (_url: string, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (auth === 'Bearer bad-key') {
          return new Response('{"error":{"message":"bad key"}}', { status: 401 });
        }
        return new Response(JSON.stringify({ object: 'list', data: [{ id: 'LongCat-Flash-Chat' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      });
      globalThis.fetch = mock as any;

      const result = await runBuiltinModelDiscovery(getDb());

      expect(result.failures).toEqual([]);
      expect(result.added).toBe(1);
      expect(mock).toHaveBeenCalledTimes(2);
      expect(rows('longcat').map(r => r.model_id)).toEqual(['LongCat-Flash-Chat']);
    });

    it('records one failure after all keys fail and continues to later platforms (#274)', async () => {
      addKey('longcat', 'bad-1');
      addKey('longcat', 'bad-2');
      addKey('siliconflow', 'good-key');
      const mock = vi.fn(async (url: string, init?: RequestInit) => {
        const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
        if (String(url).includes('longcat') || auth !== 'Bearer good-key') {
          return new Response('{"error":{"message":"bad key"}}', { status: 401 });
        }
        return new Response(JSON.stringify({ object: 'list', data: [{ id: 'Qwen/Qwen3-8B' }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      });
      globalThis.fetch = mock as any;

      const result = await runBuiltinModelDiscovery(getDb());

      expect(result.failures).toHaveLength(1);
      expect(result.failures[0]?.platform).toBe('longcat');
      expect(result.added).toBe(1);
      expect(rows('siliconflow').map(r => r.model_id)).toEqual(['Qwen/Qwen3-8B']);
    });

    it('the healthy-check trigger runs once for an empty platform and then stays quiet', async () => {
      addKey('longcat');
      const mock = stubModels(['LongCat-Flash-Chat']);
      await triggerBuiltinModelDiscovery(getDb(), 'longcat', 'healthy');
      expect(rows('longcat').map(r => r.model_id)).toEqual(['LongCat-Flash-Chat']);
      expect(triggerBuiltinModelDiscovery(getDb(), 'longcat', 'healthy')).toBeNull();
      expect(mock).toHaveBeenCalledTimes(1);
    });
  });

  describe('catalog precedence on sync', () => {
    function stripCatalogRows(): AnyCatalog['models'] {
      // Keep every baseline catalog row so the apply only exercises the rows under test.
      return (getDb().prepare("SELECT platform, model_id FROM models WHERE source = 'catalog'").all() as Array<{ platform: string; model_id: string }>)
        .map(r => catalogModel(r.platform, r.model_id));
    }

    it('adopts a discovered row the catalog lists and retires the rest of that platform', () => {
      const db = getDb();
      registerDiscoveredModels(db, 'siliconflow', [{ modelId: 'listed' }, { modelId: 'unlisted' }], { explicit: false });
      registerDiscoveredModels(db, 'longcat', [{ modelId: 'untouched' }], { explicit: false });
      const listedId = rows('siliconflow').find(r => r.model_id === 'listed')!.id;

      applyCatalog(db, catalogOf([...stripCatalogRows(), catalogModel('siliconflow', 'listed')]));

      const silicon = rows('siliconflow');
      expect(silicon).toEqual([
        expect.objectContaining({ id: listedId, model_id: 'listed', source: 'catalog', display_name: 'listed (catalog)' }),
      ]);
      // A platform the catalog still does not manage keeps its discovered rows.
      expect(rows('longcat')).toEqual([expect.objectContaining({ model_id: 'untouched', source: 'discovered' })]);
    });

    it('retires discovered rows when the catalog manages the platform by name only', () => {
      const db = getDb();
      registerDiscoveredModels(db, 'longcat', [{ modelId: 'a' }], { explicit: false });
      applyCatalog(db, catalogOf(stripCatalogRows(), { managedPlatforms: ['longcat'] }));
      expect(rows('longcat')).toEqual([]);
    });

    it('scheduler catches and logs a DB error and keeps running later ticks (#129)', async () => {
      vi.useFakeTimers();
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const prevInterval = process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS;
      try {
        process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = '1000';
        const scheduler = new NodeScheduler();
        const explodingDb = {
          prepare: () => { throw new Error('DB locked'); },
        } as unknown as Parameters<typeof runBuiltinModelDiscovery>[0];
        const stop = startBuiltinModelDiscovery(explodingDb, scheduler);
        expect(stop).not.toBeNull();

        await vi.advanceTimersByTimeAsync(1000);
        expect(errorSpy).toHaveBeenCalledWith(
          expect.stringContaining('[scheduler:builtin-model-discovery] background job failed'),
          expect.any(Error),
        );
        const callsAfterFirstTick = errorSpy.mock.calls.length;

        await vi.advanceTimersByTimeAsync(1000);
        expect(errorSpy.mock.calls.length).toBeGreaterThan(callsAfterFirstTick);

        stop!();
        scheduler.stop();
      } finally {
        if (prevInterval === undefined) delete process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS;
        else process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = prevInterval;
        vi.useRealTimers();
        errorSpy.mockRestore();
      }
    });

    it('keeps a local disable when the catalog adopts a discovered row', () => {
      const db = getDb();
      registerDiscoveredModels(db, 'siliconflow', [{ modelId: 'listed' }], { explicit: false });
      db.prepare("UPDATE models SET enabled = 0 WHERE platform = 'siliconflow'").run();
      applyCatalog(db, catalogOf([...stripCatalogRows(), catalogModel('siliconflow', 'listed')]));
      expect(rows('siliconflow')[0]).toMatchObject({ source: 'catalog', enabled: 0 });
    });
  });
});
