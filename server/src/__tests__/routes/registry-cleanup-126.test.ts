import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  routePinnedModel,
  MAX_ROUND_ROBIN_ENTRIES,
  forgetRoundRobinState,
  hasRoundRobinStateForTests,
  roundRobinStateSizeForTests,
} from '../../services/router.js';
import {
  __memoryWindowKeysForTests,
  recordRequest,
  resetKeyLocalityCache,
} from '../../services/ratelimit.js';
import {
  deleteTombstonedCatalogModels,
  recordCatalogModelTombstone,
  retireCatalogModelUpstream,
} from '../../services/model-state.js';

// #126 / T84: three more process-lifetime registries missed by the T66/T78
// sweep — router round-robin cursors, keyLocality, and degraded-mode windows.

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
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function insertKey(id: number | undefined, platform: string, opts: { key?: string; baseUrl?: string } = {}): number {
  const enc = encrypt(opts.key ?? `sk-${platform}-${id ?? 'auto'}`);
  const db = getDb();
  if (id !== undefined) {
    db.prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1, ?)
    `).run(id, platform, `${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, opts.baseUrl ?? null);
    return id;
  }
  return Number(db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, ?, ?, ?, 'healthy', 1, ?)
  `).run(platform, `${platform}-auto`, enc.encrypted, enc.iv, enc.authTag, opts.baseUrl ?? null).lastInsertRowid);
}

function insertModel(id: number, platform: string, modelId: string, opts: { keyId?: number | null; scope?: string; source?: string } = {}): number {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, key_id, source, endpoint_scope)
    VALUES (?, ?, ?, ?, 50, 50, 'Small', 1, ?, ?, ?)
  `).run(id, platform, modelId, modelId, opts.keyId ?? null, opts.source ?? 'user', opts.scope ?? '');
  return id;
}

function routeModel(modelDbId: number): boolean {
  const result = routePinnedModel(modelDbId, 10);
  if (!result) return false;
  result.release();
  return true;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
});

beforeEach(() => {
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
  forgetRoundRobinState();
  resetKeyLocalityCache();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('roundRobinIndex cleanup (#126)', () => {
  it('forgets a model cursor when the model is deleted', async () => {
    insertKey(910010, 'groq');
    const modelId = insertModel(910011, 'groq', 'rr-deleted-model');
    expect(routeModel(modelId)).toBe(true);
    expect(hasRoundRobinStateForTests(modelId)).toBe(true);

    expect((await request('DELETE', `/api/models/${modelId}`)).status).toBe(200);
    expect(hasRoundRobinStateForTests(modelId)).toBe(false);
  });

  it('forgets cursors for models cascaded away with a deleted key', async () => {
    const keyId = insertKey(910020, 'groq');
    const modelId = insertModel(910021, 'groq', 'rr-key-cascade', { keyId });
    expect(routeModel(modelId)).toBe(true);
    expect(hasRoundRobinStateForTests(modelId)).toBe(true);

    expect((await request('DELETE', `/api/keys/${keyId}`)).status).toBe(200);
    expect(getDb().prepare('SELECT 1 FROM models WHERE id = ?').get(modelId)).toBeUndefined();
    expect(hasRoundRobinStateForTests(modelId)).toBe(false);
  });

  it('forgets a custom model cursor when the model is deleted', async () => {
    const scope = 'https://relay.example/v1';
    const keyId = insertKey(910030, 'custom', { baseUrl: scope });
    const modelId = insertModel(910031, 'custom', 'rr-custom-model', { keyId, scope });
    expect(routeModel(modelId)).toBe(true);
    expect(hasRoundRobinStateForTests(modelId)).toBe(true);

    expect((await request('DELETE', `/api/models/custom/${modelId}`)).status).toBe(200);
    expect(getDb().prepare('SELECT 1 FROM api_keys WHERE id = ?').get(keyId)).toBeUndefined();
    expect(hasRoundRobinStateForTests(modelId)).toBe(false);
  });

  it('forgets a cursor when a tombstoned catalog model is deleted', () => {
    insertKey(910035, 'groq');
    const modelId = insertModel(910036, 'groq', 'rr-tombstoned-model', { source: 'catalog' });
    expect(routeModel(modelId)).toBe(true);
    expect(hasRoundRobinStateForTests(modelId)).toBe(true);

    const db = getDb();
    recordCatalogModelTombstone(db, 'chat', 'groq', 'rr-tombstoned-model');
    expect(deleteTombstonedCatalogModels(db)).toBe(1);
    expect(db.prepare('SELECT 1 FROM models WHERE id = ?').get(modelId)).toBeUndefined();
    expect(hasRoundRobinStateForTests(modelId)).toBe(false);
  });

  it('forgets a cursor when upstream retirement disables a model', () => {
    insertKey(910037, 'groq');
    const modelId = insertModel(910038, 'groq', 'rr-retired-model', { source: 'catalog' });
    expect(routeModel(modelId)).toBe(true);
    expect(hasRoundRobinStateForTests(modelId)).toBe(true);

    expect(retireCatalogModelUpstream(getDb(), modelId, 'groq', 'rr-retired-model', 'gone')).toBe(true);
    expect(hasRoundRobinStateForTests(modelId)).toBe(false);
  });

  it('caps the cursor map and evicts the oldest insertion', () => {
    insertKey(910040, 'groq');
    const base = 920000;
    const insert = getDb().prepare(`
      INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, source)
      VALUES (?, 'groq', ?, ?, 50, 50, 'Small', 1, 'user')
    `);
    getDb().transaction(() => {
      for (let i = 0; i <= MAX_ROUND_ROBIN_ENTRIES; i++) insert.run(base + i, `rr-cap-${i}`, `rr-cap-${i}`);
    })();

    for (let i = 0; i <= MAX_ROUND_ROBIN_ENTRIES; i++) {
      expect(routeModel(base + i)).toBe(true);
    }

    expect(roundRobinStateSizeForTests()).toBe(MAX_ROUND_ROBIN_ENTRIES);
    expect(hasRoundRobinStateForTests(base)).toBe(false);
    expect(hasRoundRobinStateForTests(base + 1)).toBe(true);
    expect(hasRoundRobinStateForTests(base + MAX_ROUND_ROBIN_ENTRIES)).toBe(true);
  });
});

describe('DELETE /api/keys/:id forgets degraded-mode rate-limit state (#126)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('drops memory windows and locality for the deleted key, leaving siblings', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-126-'));
    tempDirs.push(dir);
    const dbPath = path.join(dir, 'test.db');
    initDb(dbPath);
    const doomed = insertKey(910050, 'custom', { baseUrl: 'http://127.0.0.1:11434/v1' });
    const sibling = insertKey(910051, 'groq');

    // Populate process-local windows through the degraded (DB-unavailable) path.
    getDb().close();
    recordRequest('custom', 'degraded-model', doomed);
    recordRequest('groq', 'sibling-model', sibling);
    expect(__memoryWindowKeysForTests()).toContain(`custom:degraded-model:${doomed}:rpm`);
    expect(__memoryWindowKeysForTests()).toContain(`groq:sibling-model:${sibling}:rpm`);

    // Re-open the same database so the dashboard route can delete the key.
    initDb(dbPath);
    app = createApp();
    dashToken = mintDashboardToken();
    resetKeyLocalityCache();

    expect((await request('DELETE', `/api/keys/${doomed}`)).status).toBe(200);

    const keys = __memoryWindowKeysForTests();
    expect(keys.filter(k => k.endsWith(`:${doomed}:rpm`) || k.endsWith(`:${doomed}:rpd`))).toEqual([]);
    expect(keys).toContain(`groq:sibling-model:${sibling}:rpm`);
    expect(keys).toContain(`groq:sibling-model:${sibling}:rpd`);
  });
});
