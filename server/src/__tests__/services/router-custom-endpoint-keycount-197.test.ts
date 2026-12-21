import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';
import { getRoutingScores, refreshStatsCache } from '../../services/router.js';

// #197: custom endpoints have separate per-account allowances. The router's
// monthly-budget headroom must scale a custom model's documented budget by the
// usable keys of ITS endpoint, not by every custom key on the install.

describe('routing headroom scales custom models by their endpoint key count (#197)', () => {
  const relayA = 'http://relay-a.example/v1';
  const relayB = 'http://relay-b.example/v1';
  let modelA = 0;
  let modelB = 0;

  function insertCustomKey(baseUrl: string, label: string): number {
    const { encrypted, iv, authTag } = encrypt(`custom-${label}`);
    return Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', ?, ?, ?, ?, 'healthy', 1, ?)
    `).run(label, encrypted, iv, authTag, baseUrl).lastInsertRowid);
  }

  function insertCustomModel(modelId: string, baseUrl: string, keyId: number): number {
    return Number(getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
                          size_label, monthly_token_budget, enabled, key_id, endpoint_scope)
      VALUES ('custom', ?, ?, 50, 50, '', '~1M', 1, ?, ?)
    `).run(modelId, modelId, keyId, endpointScopeForBaseUrl(baseUrl)).lastInsertRowid);
  }

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    const db = getDb();
    db.prepare('UPDATE models SET enabled = 0').run();

    const keyA = insertCustomKey(relayA, 'relay-a');
    const keyB = insertCustomKey(relayB, 'relay-b');
    modelA = insertCustomModel('shared-model', relayA, keyA);
    modelB = insertCustomModel('shared-model', relayB, keyB);

    // ~950k tokens this month on relay A's copy only: 95% of A's single-key 1M.
    db.prepare(`
      INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, error, request_type, created_at)
      VALUES ('custom', 'shared-model', ?, 'success', 500000, 450000, 10, NULL, 'chat', datetime('now'))
    `).run(keyA);
  });

  beforeEach(() => {
    // Pin the clock late in the month so the burn projection is stable (same
    // approach as router-keycount-budget.test.ts).
    const pinned = new Date();
    pinned.setUTCDate(28);
    pinned.setUTCHours(12, 0, 0, 0);
    vi.useFakeTimers();
    vi.setSystemTime(pinned);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function headroomFor(modelDbId: number): number {
    refreshStatsCache(getDb(), true);
    const { scores } = getRoutingScores();
    const row = scores.find(s => s.modelDbId === modelDbId);
    if (!row) throw new Error('model missing from routing scores');
    return row.headroom;
  }

  it('uses the model endpoint key count rather than all custom keys', () => {
    // Relay A has one usable key: 950k / 1M leaves almost no headroom.
    expect(headroomFor(modelA)).toBeLessThan(1);
    // Relay B is an independent allowance and has consumed nothing.
    expect(headroomFor(modelB)).toBe(1);
  });
});
