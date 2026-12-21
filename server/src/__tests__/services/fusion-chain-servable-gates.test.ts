import { describe, it, expect, beforeEach, afterEach } from 'vitest';

// #570: getOrderedFusionChain must apply the same per-key gates as
// selectKeyForModel — per-model tpm/tpd windows, the per-key monthly budget and
// key concurrency — so an auto-panel slot is never handed to a model whose only
// healthy key cannot serve it.

import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { recordTokens, acquireLease, releaseLease, resetLeases, clearAllCooldowns } from '../../services/ratelimit.js';
import {
  getOrderedFusionChain, routePinnedModel, setRoutingStrategy,
} from '../../services/router.js';

const MODEL_ID = 'gated-fusion-model';
let modelDbId: number;
let keyId: number;

function setupModel(tokens = 50): void {
  const db = getDb();
  db.prepare('UPDATE models SET enabled = 0').run();
  modelDbId = Number(db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        monthly_token_budget, context_window, enabled, supports_vision, supports_tools)
    VALUES ('groq', ?, ?, 1, 1, 'Small', '~1M', 128000, 1, 0, 1)
  `).run(MODEL_ID, MODEL_ID).lastInsertRowid);
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(modelDbId);
  const profile = db.prepare("SELECT value FROM settings WHERE key = 'active_profile_id'").get() as { value: string } | undefined;
  if (profile) {
    db.prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)')
      .run(Number(profile.value), modelDbId);
  }
  void tokens;
}

function addHealthyKey(): void {
  const { encrypted, iv, authTag } = encrypt('sk-gated-key');
  keyId = Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, monthly_request_cap)
    VALUES ('groq', 'gated-key', ?, ?, ?, 'healthy', 1, 0)
  `).run(encrypted, iv, authTag).lastInsertRowid);
}

const chainIds = (estimatedTokens = 50) => getOrderedFusionChain(estimatedTokens).map(c => c.modelId);

describe('getOrderedFusionChain servable key gates (#570)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    setRoutingStrategy('priority');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    resetLeases();
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare('DELETE FROM key_monthly_usage').run();
    getDb().prepare('DELETE FROM rate_limit_usage').run();
    getDb().prepare("DELETE FROM settings WHERE key = 'active_profile_id'").run();
    setupModel();
    addHealthyKey();
  });

  afterEach(() => {
    resetLeases();
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY;
    delete process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ;
  });

  it('control: an unconstrained healthy key keeps the model in the chain', () => {
    expect(chainIds()).toEqual([MODEL_ID]);
    expect(routePinnedModel(modelDbId, 50)).not.toBeNull();
  });

  it('excludes a model whose only key exceeds its per-model tpm window', () => {
    getDb().prepare('UPDATE models SET tpm_limit = 100 WHERE id = ?').run(modelDbId);
    recordTokens('groq', MODEL_ID, keyId, 80);

    expect(chainIds(50)).toEqual([]);
    expect(routePinnedModel(modelDbId, 50)).toBeNull();
  });

  it('excludes a model whose only key exceeds its per-model tpd window', () => {
    getDb().prepare('UPDATE models SET tpd_limit = 100 WHERE id = ?').run(modelDbId);
    recordTokens('groq', MODEL_ID, keyId, 80);

    expect(chainIds(50)).toEqual([]);
    expect(routePinnedModel(modelDbId, 50)).toBeNull();
  });

  it('excludes a model whose only key spent its monthly request cap', () => {
    getDb().prepare('UPDATE api_keys SET monthly_request_cap = 1 WHERE id = ?').run(keyId);
    getDb().prepare('INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 10)')
      .run(keyId, new Date().toISOString().slice(0, 7));

    expect(chainIds()).toEqual([]);
    expect(routePinnedModel(modelDbId, 50)).toBeNull();
  });

  it('excludes a model whose only key is at its concurrency cap', () => {
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '1';
    const lease = acquireLease('groq', MODEL_ID, keyId, 100);

    expect(chainIds()).toEqual([]);
    expect(routePinnedModel(modelDbId, 50)).toBeNull();

    releaseLease(lease);
    expect(chainIds()).toEqual([MODEL_ID]);
  });

  it('keeps the model when a sibling key is still under the monthly cap and token windows', () => {
    const first = keyId;
    getDb().prepare('UPDATE api_keys SET monthly_request_cap = 1 WHERE id = ?').run(first);
    getDb().prepare('INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 10)')
      .run(first, new Date().toISOString().slice(0, 7));
    getDb().prepare('UPDATE models SET tpm_limit = 100 WHERE id = ?').run(modelDbId);
    recordTokens('groq', MODEL_ID, first, 80);
    addHealthyKey();

    expect(chainIds(50)).toEqual([MODEL_ID]);
    expect(routePinnedModel(modelDbId, 50)).not.toBeNull();
  });
});
