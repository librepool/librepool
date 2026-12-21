import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { runCustomModelSync, customModelSyncIntervalMs, customModelSyncFreePatterns, startCustomModelSync } from '../../services/custom-model-sync.js';
import { discoverEndpointModels } from '../../services/model-discovery.js';
import { registerCustomModels } from '../../services/custom-model-register.js';
import { recordCustomModelTombstone } from '../../services/custom-model-tombstone.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';
import { decrypt } from '../../lib/crypto.js';
import { NodeScheduler } from '../../lib/scheduler.js';

// The sync pass talks to the outside world ONLY through discoverEndpointModels;
// stub it so each test controls what an endpoint "serves" today.
vi.mock('../../services/model-discovery.js', async () => {
  const actual = await vi.importActual('../../services/model-discovery.js');
  return { ...actual, discoverEndpointModels: vi.fn() };
});

// Stored custom credentials are decrypted by the crypto module; make it return
// a stable plaintext so listCustomEndpoints can read back the rows we insert.
vi.mock('../../lib/crypto.js', async () => {
  const actual = await vi.importActual('../../lib/crypto.js');
  return { ...actual, decrypt: vi.fn(() => 'mocked-api-key') };
});

const ORIGINAL_INTERVAL = process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS;

function addCustomEndpoint(baseUrl: string, label = 'endpoint'): void {
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', ?, 'enc', 'iv', 'tag', 'healthy', 1, ?)
  `).run(label, baseUrl);
}

function addCustomEndpointRow(baseUrl: string, encryptedKey: string, label = 'endpoint'): number {
  const r = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', ?, ?, 'iv', 'tag', 'healthy', 1, ?)
  `).run(label, encryptedKey, baseUrl);
  return Number(r.lastInsertRowid);
}

function addDisabledCustomEndpoint(baseUrl: string, label = 'disabled-endpoint'): void {
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES ('custom', ?, 'enc', 'iv', 'tag', 'healthy', 0, ?)
  `).run(label, baseUrl);
}

function customModelIds(): string[] {
  const rows = getDb().prepare("SELECT model_id FROM models WHERE platform = 'custom'").all() as { model_id: string }[];
  return rows.map(r => r.model_id).sort();
}

describe('custom model sync', () => {
  beforeEach(() => {
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    initDb(':memory:');
    // initDb seeds the real catalog; wipe it so each test controls its own rows.
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
    vi.clearAllMocks();
    vi.mocked(decrypt).mockImplementation(() => 'mocked-api-key');
  });

  afterEach(() => {
    if (ORIGINAL_INTERVAL === undefined) {
      delete process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS;
    } else {
      process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = ORIGINAL_INTERVAL;
    }
  });

  it('reports zero endpoints when none are configured', async () => {
    const result = await runCustomModelSync(getDb());
    expect(result.endpoints).toBe(0);
    expect(result.added).toBe(0);
    expect(result.skipped).toBe(0);
    expect(result.failures).toEqual([]);
  });

  it('registers newly discovered models for a configured endpoint', async () => {
    addCustomEndpoint('http://localhost:9999');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
      { id: 'model-b', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.endpoints).toBe(1);
    expect(result.added).toBe(2);
    expect(result.skipped).toBe(0);
    expect(result.failures).toEqual([]);
    expect(customModelIds()).toEqual(['model-a', 'model-b']);
  });

  it('skips models already registered on the endpoint and adds the rest', async () => {
    addCustomEndpoint('http://localhost:9999');
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, endpoint_scope)
      VALUES ('custom', 'model-a', 'model-a', 50, 50, 'Medium', 1, ?)
    `).run(endpointScopeForBaseUrl('http://localhost:9999'));
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
      { id: 'model-b', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.added).toBe(1);
    expect(result.skipped).toBe(1);
    expect(customModelIds()).toEqual(['model-a', 'model-b']);
  });

  it('never polls a disabled endpoint', async () => {
    addDisabledCustomEndpoint('http://off:9999');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    // Turning an endpoint off means "stop using this": the unattended pass must
    // not reach out to it, nor register (enabled) rows behind the operator's back.
    expect(discoverEndpointModels).not.toHaveBeenCalled();
    expect(result.endpoints).toBe(0);
    expect(result.added).toBe(0);
    expect(customModelIds()).toEqual([]);
  });

  it('syncs the enabled endpoint while skipping a disabled one', async () => {
    addDisabledCustomEndpoint('http://off:9999');
    addCustomEndpoint('http://on:9999');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.endpoints).toBe(1);
    expect(discoverEndpointModels).toHaveBeenCalledTimes(1);
    expect((discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![0]).toBe('http://on:9999');
    expect(customModelIds()).toEqual(['model-a']);
  });

  it('discovers with the first decryptable sibling credential and pins that key id (#233)', async () => {
    addCustomEndpointRow('http://localhost:9999', 'bad-cipher', 'bad');
    const goodKeyId = addCustomEndpointRow('http://localhost:9999', 'good-cipher', 'good');
    vi.mocked(decrypt).mockImplementation((encrypted) => {
      if (encrypted === 'bad-cipher') throw new Error('cannot decrypt');
      if (encrypted === 'good-cipher') return 'working-secret';
      return 'mocked-api-key';
    });
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.failures).toEqual([]);
    expect(result.added).toBe(1);
    expect(discoverEndpointModels).toHaveBeenCalledWith('http://localhost:9999', 'working-secret', expect.objectContaining({
      proxyUrl: '',
      quotaContext: expect.objectContaining({ platform: 'custom', keyId: goodKeyId, endpoint: 'models' }),
    }));
    const model = getDb().prepare(
      "SELECT key_id FROM models WHERE platform = 'custom' AND model_id = 'model-a'",
    ).get() as { key_id: number };
    expect(model.key_id).toBe(goodKeyId);
  });

  it('keeps the genuine no-key placeholder for anonymous endpoints (#233)', async () => {
    const keyId = addCustomEndpointRow('http://localhost:9999', 'no-key-cipher', 'keyless');
    vi.mocked(decrypt).mockImplementation((encrypted) => encrypted === 'no-key-cipher' ? 'no-key' : 'mocked-api-key');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([]);

    const result = await runCustomModelSync(getDb());

    expect(result.failures).toEqual([]);
    expect(discoverEndpointModels).toHaveBeenCalledWith('http://localhost:9999', 'no-key', expect.objectContaining({
      proxyUrl: '',
      quotaContext: expect.objectContaining({ platform: 'custom', keyId, endpoint: 'models' }),
    }));
  });

  it('records a failure without discovery when every enabled credential is undecryptable (#233)', async () => {
    addCustomEndpointRow('http://localhost:9999', 'bad-cipher', 'bad');
    addDisabledCustomEndpoint('http://localhost:9999');
    vi.mocked(decrypt).mockImplementation((encrypted) => {
      if (encrypted === 'bad-cipher') throw new Error('cannot decrypt');
      return 'working-secret';
    });

    const result = await runCustomModelSync(getDb());

    expect(result.endpoints).toBe(1);
    expect(result.added).toBe(0);
    expect(discoverEndpointModels).not.toHaveBeenCalled();
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.baseUrl).toBe('http://localhost:9999');
    expect(result.failures[0]!.error).toMatch(/credential|decrypt/i);
  });

  it('isolates a failing endpoint and keeps syncing the rest', async () => {
    addCustomEndpoint('http://bad:9999');
    addCustomEndpoint('http://good:9999');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>)
      .mockRejectedValueOnce(new Error('boom'))
      .mockResolvedValueOnce([{ id: 'model-c', ownedBy: null }]);

    const result = await runCustomModelSync(getDb());

    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]!.baseUrl).toBe('http://bad:9999');
    expect(result.failures[0]!.error).toContain('boom');
    expect(result.added).toBe(1);
    expect(customModelIds()).toEqual(['model-c']);
  });

  it('parses the interval env: daily default, 0 disables the scheduled pass', () => {
    delete process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS;
    expect(customModelSyncIntervalMs()).toBe(24 * 60 * 60 * 1000);

    process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = '3600000';
    expect(customModelSyncIntervalMs()).toBe(3600000);

    process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = '0';
    expect(customModelSyncIntervalMs()).toBe(0);
    expect(startCustomModelSync(getDb(), { every: vi.fn(), after: vi.fn() } as never)).toBeNull();

    process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = '2147483647';
    expect(customModelSyncIntervalMs()).toBe(2_147_483_647);
    process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = '3000000000';
    expect(customModelSyncIntervalMs()).toBe(24 * 60 * 60 * 1000);
  });

  it('parses free patterns from env', () => {
    const prev = process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    expect(customModelSyncFreePatterns()).toEqual([]);
    process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS = ' *-free, free-* ,paid';
    expect(customModelSyncFreePatterns()).toEqual(['*-free', 'free-*', 'paid']);
    if (prev === undefined) delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    else process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS = prev;
  });

  it('skips models that match no free pattern when FREE_PATTERNS is set', async () => {
    const prev = process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS = '*:free,free-*';
    addCustomEndpoint('http://localhost:9999');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'free-model-a', ownedBy: null },
      { id: 'gpt-oss:free', ownedBy: null },
      { id: 'paid-model', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.added).toBe(2);
    expect(result.paidSkipped).toBe(1);
    expect(customModelIds()).toEqual(['free-model-a', 'gpt-oss:free']);
    if (prev === undefined) delete process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS;
    else process.env.CUSTOM_MODEL_SYNC_FREE_PATTERNS = prev;
  });

  it('does not resurrect a model the operator deleted (tombstoned)', async () => {
    addCustomEndpoint('http://localhost:9999');
    const scope = endpointScopeForBaseUrl('http://localhost:9999');
    // The operator deleted this model from the list; the tombstone records that.
    recordCustomModelTombstone(getDb(), scope, 'model-a');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
      { id: 'model-b', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.tombstoned).toBe(1);
    expect(result.added).toBe(1);
    expect(customModelIds()).toEqual(['model-b']);
  });

  it('keeps the tombstone scoped: a deletion on one relay never hides the same id on another', async () => {
    addCustomEndpoint('http://relay-a:9999');
    addCustomEndpoint('http://relay-b:9999');
    recordCustomModelTombstone(getDb(), endpointScopeForBaseUrl('http://relay-a:9999'), 'shared-model');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'shared-model', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    expect(result.tombstoned).toBe(1);
    expect(result.added).toBe(1);
    // relay-b still registered its copy: only relay-a's deletion is honored.
    const rows = getDb().prepare(
      "SELECT model_id, endpoint_scope FROM models WHERE platform = 'custom' AND model_id = 'shared-model'",
    ).all() as { model_id: string; endpoint_scope: string }[];
    expect(rows).toEqual([{ model_id: 'shared-model', endpoint_scope: endpointScopeForBaseUrl('http://relay-b:9999') }]);
  });

  it('an explicit re-registration clears the tombstone so the next sync can add it again', async () => {
    addCustomEndpoint('http://localhost:9999');
    const scope = endpointScopeForBaseUrl('http://localhost:9999');
    recordCustomModelTombstone(getDb(), scope, 'model-a');
    // Operator changes their mind and explicitly re-adds the model.
    registerCustomModels(getDb(), 'http://localhost:9999', undefined, 'endpoint', undefined, [
      { modelId: 'model-a', displayName: null },
    ]);

    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-a', ownedBy: null },
    ]);

    const result = await runCustomModelSync(getDb());

    // Tombstone is gone: model-a is already registered again, so the pass just
    // sees an existing row (skipped), never a tombstoned one.
    expect(result.tombstoned).toBe(0);
    expect(result.skipped).toBe(1);
    expect(customModelIds()).toEqual(['model-a']);
  });

  it('sync registering new models preserves an invalid key health state (#218)', async () => {
    addCustomEndpoint('http://localhost:9999');
    const db = getDb();
    db.prepare(`
      UPDATE api_keys
         SET status = 'invalid', enabled = 1,
             last_checked_at = '2026-12-15 10:00:00', last_health_error = '401 unauthorized'
       WHERE base_url = 'http://localhost:9999'
    `).run();
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'model-new', ownedBy: null },
    ]);

    const result = await runCustomModelSync(db);

    expect(result.added).toBe(1);
    expect(customModelIds()).toEqual(['model-new']);
    const key = db.prepare("SELECT status, enabled, last_checked_at, last_health_error FROM api_keys WHERE base_url = 'http://localhost:9999'")
      .get() as { status: string; enabled: number; last_checked_at: string; last_health_error: string };
    expect(key).toEqual({
      status: 'invalid',
      enabled: 1,
      last_checked_at: '2026-12-15 10:00:00',
      last_health_error: '401 unauthorized',
    });
  });

  it('explicit registration still re-enables an existing credential and inserts a new secret (#218)', async () => {
    addCustomEndpoint('http://localhost:9999');
    const db = getDb();
    db.prepare("UPDATE api_keys SET status = 'invalid', enabled = 0 WHERE base_url = 'http://localhost:9999'").run();

    // Explicit POST re-submitting the endpoint's existing credential (no key
    // supplied) still resets status and re-enables the row, as before.
    const resubmitted = registerCustomModels(db, 'http://localhost:9999', undefined, 'endpoint', undefined, [
      { modelId: 'model-manual', displayName: null },
    ]);
    const afterResubmit = db.prepare("SELECT status, enabled FROM api_keys WHERE id = ?")
      .get(resubmitted.keyId) as { status: string; enabled: number };
    expect(afterResubmit).toEqual({ status: 'unknown', enabled: 1 });

    // A new secret for the same endpoint adds a second credential row.
    const added = registerCustomModels(db, 'http://localhost:9999', 'brand-new-secret', 'second', undefined, [
      { modelId: 'model-second', displayName: null },
    ]);
    expect(added.keyId).not.toBe(resubmitted.keyId);
    const rows = db.prepare("SELECT id FROM api_keys WHERE base_url = 'http://localhost:9999' ORDER BY id").all() as { id: number }[];
    expect(rows).toHaveLength(2);
  });

  it('scheduler catches and logs a DB error and keeps running later ticks (#129)', async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      process.env.CUSTOM_MODEL_SYNC_INTERVAL_MS = '1000';
      const scheduler = new NodeScheduler();
      const explodingDb = {
        prepare: () => { throw new Error('DB locked'); },
      } as unknown as Parameters<typeof runCustomModelSync>[0];
      const stop = startCustomModelSync(explodingDb, scheduler);
      expect(stop).not.toBeNull();

      await vi.advanceTimersByTimeAsync(1000);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('[scheduler:custom-model-sync] background job failed'),
        expect.any(Error),
      );
      const callsAfterFirstTick = errorSpy.mock.calls.length;

      await vi.advanceTimersByTimeAsync(1000);
      expect(errorSpy.mock.calls.length).toBeGreaterThan(callsAfterFirstTick);

      stop!();
      scheduler.stop();
    } finally {
      vi.useRealTimers();
      errorSpy.mockRestore();
    }
  });

  it('skips discovered media/embedding models instead of registering them as chat (#1051)', async () => {
    addCustomEndpoint('http://localhost:9999');
    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: 'glm-chat-mini', ownedBy: null },
      { id: 'stable-diffusion-3-5-large', ownedBy: null, kind: 'image' },
      { id: 'whisper-large-v3', ownedBy: null, kind: 'transcription' },
      { id: 'Wan2.2-T2V-A14B', ownedBy: null, kind: 'video' },
      { id: 'text-embedding-3-small', ownedBy: null, kind: 'embedding' },
    ]);

    const result = await runCustomModelSync(getDb());
    expect(result.added).toBe(1);
    expect(result.nonChatSkipped).toBe(4);
    expect(customModelIds()).toEqual(['glm-chat-mini']);
  });
});
