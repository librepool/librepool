import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';

// #134: route-level prune hooks for the process-lifetime registries keyed by
// deleted keys/models (lastRevalidation, tool-capability benches).
const { mockCheckKeyHealth } = vi.hoisted(() => ({ mockCheckKeyHealth: vi.fn() }));
vi.mock('../../services/health.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/health.js')>();
  return { ...actual, checkKeyHealth: mockCheckKeyHealth };
});

const { createApp } = await import('../../app.js');
const { initDb, getDb } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const {
  newFallbackState,
  recordAuthFailure,
  resetKeyRevalidations,
  MAX_KEY_REVALIDATION_ENTRIES,
} = await import('../../lib/fallback-loop.js');
const {
  benchForTools,
  isToolBenched,
  resetToolCapability,
  toolCapabilityKey,
} = await import('../../lib/tool-capability.js');
const { noteModelRetirementSignal, resetModelRetirementObservations } = await import('../../services/model-retirement.js');
const { mintDashboardToken } = await import('../helpers/auth.js');
const typeRoute = {} as any;

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${dashToken}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function insertKey(platform: string, label = 'cleanup-key', id?: number) {
  const { encrypted, iv, authTag } = encrypt(`sk-${platform}-${label}`);
  const db = getDb();
  if (id !== undefined) {
    db.prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1)
    `).run(id, platform, label, encrypted, iv, authTag);
    return id;
  }
  return Number(db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1)
  `).run(platform, label, encrypted, iv, authTag).lastInsertRowid);
}

function routeFor(platform: string, modelId: string, keyId: number) {
  return {
    provider: typeRoute,
    modelId,
    modelDbId: 9001,
    apiKey: 'k',
    keyId,
    platform,
    displayName: modelId,
    rpdLimit: null,
    tpdLimit: null,
    endpointScope: '',
  } as any;
}

originBeforeEach();

function originBeforeEach() {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
    mockCheckKeyHealth.mockReset().mockResolvedValue('invalid');
    resetToolCapability();
    resetModelRetirementObservations();
    resetKeyRevalidations();
  });
}

describe('process-lifetime registry cleanup on delete (#134)', () => {
  it('forgets a deleted key revalidation stamp, while an unrelated live key stays deduped', async () => {
    const key1 = insertKey('groq', 'one');
    const key2 = insertKey('groq', 'two');
    const r1 = routeFor('groq', 'm1', key1);
    const r2 = routeFor('groq', 'm2', key2);

    recordAuthFailure(r1, newFallbackState());
    recordAuthFailure(r1, newFallbackState());
    recordAuthFailure(r2, newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(2);

    expect((await request('DELETE', `/api/keys/${key1}`)).status).toBe(200);
    // Reuse the exact id to observe the stamp directly (AUTOINCREMENT never
    // reuses ids in normal operation, but a stale map entry would still hide).
    insertKey('groq', 'one-again', key1);
    recordAuthFailure(r1, newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(3);
    // The unrelated key's stamp survived the other delete.
    recordAuthFailure(r2, newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(3);
    expect(mockCheckKeyHealth.mock.calls.map(c => c[0])).toEqual([key1, key2, key1]);
  });

  it('forgets the revalidation stamp when custom-provider cleanup deletes the endpoint key', async () => {
    const keyId = insertKey('custom', 'custom-key');
    const db = getDb();
    db.prepare("UPDATE api_keys SET base_url = 'https://relay.example/v1' WHERE id = ?").run(keyId);
    const modelId = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, key_id, source, endpoint_scope)
      VALUES ('custom', 'cleanup-model', 'Cleanup', 50, 50, 1, ?, 'user', 'https://relay.example/v1')
    `).run(keyId).lastInsertRowid);

    const route = routeFor('custom', 'cleanup-model', keyId);
    recordAuthFailure(route, newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(1);

    expect((await request('DELETE', `/api/models/custom/${modelId}`)).status).toBe(200);
    expect(db.prepare('SELECT 1 FROM api_keys WHERE id = ?').get(keyId)).toBeUndefined();
    insertKey('custom', 'custom-key-again', keyId);
    db.prepare("UPDATE api_keys SET base_url = 'https://relay.example/v1' WHERE id = ?").run(keyId);
    recordAuthFailure(route, newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(2);
  });

  it('caps the key revalidation map and evicts the oldest-inserted entry', () => {
    const base = 90_000;
    for (let i = 0; i <= MAX_KEY_REVALIDATION_ENTRIES; i++) {
      recordAuthFailure(routeFor('groq', 'cap-model', base + i), newFallbackState());
    }
    const callsAfterFill = mockCheckKeyHealth.mock.calls.length;
    expect(callsAfterFill).toBe(MAX_KEY_REVALIDATION_ENTRIES + 1);
    // The oldest id was evicted, so it is revalidated immediately again.
    recordAuthFailure(routeFor('groq', 'cap-model', base), newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(callsAfterFill + 1);
    // A recent id stayed in the map and is still deduped.
    recordAuthFailure(routeFor('groq', 'cap-model', base + MAX_KEY_REVALIDATION_ENTRIES), newFallbackState());
    expect(mockCheckKeyHealth).toHaveBeenCalledTimes(callsAfterFill + 1);
  });

  it('forgets tool-capability state when a custom model is deleted, leaving siblings', async () => {
    const db = getDb();
    const insertModel = (modelId: string) => Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source, endpoint_scope)
      VALUES ('custom', ?, ?, 50, 50, 1, 'user', 'https://relay.example/v1')
    `).run(modelId, modelId).lastInsertRowid);
    const doomed = insertModel('tools-doomed');
    insertModel('tools-kept');
    const keepKey = toolCapabilityKey('custom', 'tools-kept', 'https://relay.example/v1');
    const doomedKey = toolCapabilityKey('custom', 'tools-doomed', 'https://relay.example/v1');
    benchForTools(keepKey);
    benchForTools(doomedKey);

    expect((await request('DELETE', `/api/models/custom/${doomed}`)).status).toBe(200);
    expect(isToolBenched('custom', 'tools-doomed', 'https://relay.example/v1')).toBe(false);
    expect(isToolBenched('custom', 'tools-kept', 'https://relay.example/v1')).toBe(true);
  });

  it('forgets tool-capability state when a standard model is deleted', async () => {
    const db = getDb();
    const id = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
      VALUES ('groq', 'std-doomed', 'Std', 50, 50, 1, 'user')
    `).run().lastInsertRowid);
    benchForTools(toolCapabilityKey('groq', 'std-doomed', ''));
    expect((await request('DELETE', `/api/models/${id}`)).status).toBe(200);
    expect(isToolBenched('groq', 'std-doomed', '')).toBe(false);
  });

  it('forgets tool-capability state when upstream retirement retires a model', () => {
    const db = getDb();
    const id = Number(db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, source)
      VALUES ('groq', 'retired-tools', 'Retired', 50, 50, 1, 'catalog')
    `).run().lastInsertRowid);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 999, 1)').run(id);
    benchForTools(toolCapabilityKey('groq', 'retired-tools', ''));
    const retired = noteModelRetirementSignal(
      { modelDbId: id, platform: 'groq', modelId: 'retired-tools' },
      Object.assign(new Error('NVIDIA NIM API error 410: the model has reached its end of life'), { status: 410 }),
    );
    expect(retired).toBe(true);
    expect(isToolBenched('groq', 'retired-tools', '')).toBe(false);
  });
});
