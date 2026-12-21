import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { ChatMessage } from '@librepool/shared/types.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { checkVisionCapacity } from '../../lib/vision-gate.js';
import { visionModelAvailability } from '../../services/router.js';

let keySeq = 0;

interface KeyOpts {
  enabled?: boolean;
  status?: string;
  scope?: string[] | null;
  baseUrl?: string | null;
}

function addKey(platform: string, opts: KeyOpts = {}): number {
  const { encrypted, iv, authTag } = encrypt(`secret-${platform}-${++keySeq}`);
  const result = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, model_scope_json, base_url)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform,
    `key-${keySeq}`,
    encrypted,
    iv,
    authTag,
    opts.status ?? 'healthy',
    opts.enabled === false ? 0 : 1,
    opts.scope ? JSON.stringify(opts.scope) : null,
    opts.baseUrl ?? null,
  );
  return Number(result.lastInsertRowid);
}

interface ModelOpts {
  keyId?: number | null;
  endpointScope?: string;
  vision?: boolean;
  enabled?: boolean;
  inChain?: boolean;
}

function addModel(platform: string, modelId: string, opts: ModelOpts = {}): number {
  const db = getDb();
  const result = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, supports_vision, key_id, endpoint_scope)
    VALUES (?, ?, ?, 50, 5, ?, ?, ?, ?)
  `).run(
    platform,
    modelId,
    modelId,
    opts.enabled === false ? 0 : 1,
    opts.vision === false ? 0 : 1,
    opts.keyId ?? null,
    opts.endpointScope ?? '',
  );
  const id = Number(result.lastInsertRowid);
  if (opts.inChain !== false) {
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(id, id);
  }
  return id;
}

function countStatements(run: () => void): number {
  const db = getDb();
  const original = db.prepare.bind(db);
  let count = 0;
  const spy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
    count++;
    return original(sql);
  }) as typeof db.prepare);
  try {
    run();
  } finally {
    spy.mockRestore();
  }
  return count;
}

const imageMessage = {
  role: 'user',
  content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }],
} as unknown as ChatMessage;

describe('vision gate batched availability (#167)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM fallback_config').run();
    db.prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    db.prepare('UPDATE models SET enabled = 0').run();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('counts only models whose key scope allows them', () => {
    addModel('alpha', 'm1');
    addModel('alpha', 'm2');
    addKey('alpha', { scope: ['m2'] });

    expect(visionModelAvailability()).toEqual({ enabledInChain: 2, routable: 1 });
    expect(checkVisionCapacity([imageMessage], 'test')).toBeNull();
  });

  it('excludes a custom model whose bound endpoint has no usable key, and honours key scope', () => {
    const keyA = addKey('custom', { baseUrl: 'https://a.example/v1', enabled: false });
    const keyB = addKey('custom', { baseUrl: 'https://b.example/v1', scope: ['m-allowed'] });
    addModel('custom', 'm-allowed', { keyId: keyA, endpointScope: 'https://a.example/v1' });
    addModel('custom', 'm-allowed', { keyId: keyB, endpointScope: 'https://b.example/v1' });
    addModel('custom', 'm-other', { keyId: keyB, endpointScope: 'https://b.example/v1' });

    expect(visionModelAvailability()).toEqual({ enabledInChain: 3, routable: 1 });
  });

  it('keeps the 422 no_vision_model gate when the only vision model has only disabled keys', () => {
    addModel('gamma', 'g1');
    addKey('gamma', { enabled: false });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(visionModelAvailability()).toEqual({ enabledInChain: 1, routable: 0 });
    const message = checkVisionCapacity([imageMessage], 'test');
    expect(message).toMatch(/none of the 1 enabled vision-capable model has a usable API key/);
    const line = warn.mock.calls.map(c => String(c[0])).find(l => l.startsWith('[vision]'));
    expect(line).toContain('vision_models_enabled=1');
    expect(line).toContain('vision_models_available=0');
  });

  it('does not scale its SQL statement count with the number of vision models', () => {
    addKey('scale', { scope: ['model-1'] });
    addModel('scale', 'model-1');
    const withOne = countStatements(() => { visionModelAvailability(); });

    for (let i = 2; i <= 30; i++) addModel('scale', `model-${i}`);
    const withThirty = countStatements(() => { visionModelAvailability(); });

    expect(withThirty).toBe(withOne);
    expect(withThirty).toBeLessThanOrEqual(8);
  });
});
