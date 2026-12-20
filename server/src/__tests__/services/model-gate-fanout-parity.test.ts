import { describe, it, expect, beforeEach } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { checkMonthlyBudget, checkMonthlyBudgets } from '../../services/key-budget.js';
import {
  evaluateModelGateFanout,
  hasUsableKeyForModel,
  routableKeyIdsForModel,
  type ModelGateSpec,
} from '../../services/router.js';

function insertKey(
  platform: string,
  opts: { status?: string; enabled?: number; scope?: string[]; baseUrl?: string; requestCap?: number } = {},
): number {
  const secret = encrypt(`${platform}-${Math.random()}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, model_scope_json, base_url, monthly_request_cap)
    VALUES (?, 'test', ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform, secret.encrypted, secret.iv, secret.authTag, opts.status ?? 'healthy', opts.enabled ?? 1,
    opts.scope ? JSON.stringify(opts.scope) : null, opts.baseUrl ?? null, opts.requestCap ?? 0,
  ).lastInsertRowid);
}

function insertModel(
  platform: string,
  modelId: string,
  opts: {
    keyId?: number; rpm?: number; rpd?: number; tpm?: number; tpd?: number; endpointScope?: string;
  } = {},
): number {
  return Number(getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled,
                        key_id, rpm_limit, rpd_limit, tpm_limit, tpd_limit, endpoint_scope)
    VALUES (?, ?, ?, 50, 50, 32000, 1, ?, ?, ?, ?, ?, ?)
  `).run(
    platform, modelId, modelId, opts.keyId ?? null, opts.rpm ?? null, opts.rpd ?? null,
    opts.tpm ?? null, opts.tpd ?? null, opts.endpointScope ?? '',
  ).lastInsertRowid);
}

function cool(platform: string, modelId: string, keyId: number, expiresAtMs: number): void {
  getDb().prepare(`
    INSERT OR REPLACE INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms)
    VALUES (?, ?, ?, ?)
  `).run(platform, modelId, keyId, expiresAtMs);
}

function spec(id: number): ModelGateSpec {
  return getDb().prepare(`
    SELECT id, platform, model_id, rpm_limit, rpd_limit, tpm_limit, tpd_limit, key_id
      FROM models WHERE id = ?
  `).get(id) as ModelGateSpec;
}

describe('evaluateModelGateFanout parity (#190)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('UPDATE models SET enabled = 0').run();
    clearAllCooldowns();
  });

  it('matches hasUsableKeyForModel and routableKeyIdsForModel across budget, scope, cooldown and custom endpoints', () => {
    const now = Date.now();
    const month = new Date(now).toISOString().slice(0, 7);

    // groq: k1 is out of its monthly request budget; k2 is scoped to model-a
    // and cooling there, so neither model has a usable key.
    const k1 = insertKey('groq', { requestCap: 1 });
    const k2 = insertKey('groq', { scope: ['model-a'] });
    getDb().prepare('INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 10)')
      .run(k1, month);
    const groqA = insertModel('groq', 'model-a');
    const groqB = insertModel('groq', 'model-b');
    cool('groq', 'model-a', k2, now + 60_000);

    // A healthy sibling key makes model-a servable again.
    insertKey('groq', { scope: ['model-a'] });
    // Plus a disabled/invalid key that must never participate.
    insertKey('groq', { enabled: 0 });
    insertKey('groq', { status: 'invalid' });

    // custom: relay A's model is cooling on its key; relay B's is free.
    const relayA = insertKey('custom', { baseUrl: 'http://relay-a.example/v1' });
    const relayB = insertKey('custom', { baseUrl: 'http://relay-b.example/v1' });
    const customA = insertModel('custom', 'a-model', { keyId: relayA, endpointScope: 'http://relay-a.example/v1' });
    const customB = insertModel('custom', 'b-model', { keyId: relayB, endpointScope: 'http://relay-b.example/v1' });
    cool('custom', 'a-model', relayA, now + 60_000);

    const ids = [groqA, groqB, customA, customB];
    const verdicts = evaluateModelGateFanout(ids.map(spec), now);
    for (const id of ids) {
      const v = verdicts.get(id)!;
      expect(v.hasUsableKey, `usable ${id}`).toBe(hasUsableKeyForModel(id));
      expect([...v.routableKeyIds].sort((a, b) => a - b), `routable ${id}`)
        .toEqual([...routableKeyIdsForModel(id)].sort((a, b) => a - b));
    }
    expect(verdicts.get(groqA)!.hasUsableKey).toBe(true);
    expect(verdicts.get(groqB)!.hasUsableKey).toBe(false);
    expect(verdicts.get(customA)!.hasUsableKey).toBe(false);
    expect(verdicts.get(customB)!.hasUsableKey).toBe(true);
  });

  it('checkMonthlyBudgets matches checkMonthlyBudget for capped and unlimited keys', () => {
    const now = Date.now();
    const month = new Date(now).toISOString().slice(0, 7);
    const capped = insertKey('groq', { requestCap: 1 });
    const unlimited = insertKey('groq');
    const tokenCapped = insertKey('groq');
    getDb().prepare('UPDATE api_keys SET monthly_token_cap = 100 WHERE id = ?').run(tokenCapped);
    getDb().prepare('INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 10)').run(capped, month);
    getDb().prepare('INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 0, 100)').run(tokenCapped, month);

    const ids = [capped, unlimited, tokenCapped, 999999];
    const batch = checkMonthlyBudgets(ids, 1, now);
    for (const id of ids) {
      expect(batch.get(id), `key ${id}`).toBe(checkMonthlyBudget(id, 1, now).allowed);
    }
    expect(batch.get(capped)).toBe(false);
    expect(batch.get(tokenCapped)).toBe(false);
    expect(batch.get(unlimited)).toBe(true);
    expect(batch.get(999999)).toBe(true);
  });
});
