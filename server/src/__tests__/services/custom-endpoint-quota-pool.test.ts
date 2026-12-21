import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  inferQuotaPoolKey,
  recordQuotaObservation,
  getQuotaStateForKeys,
} from '../../services/provider-quota.js';
import { getQuotaOutlook } from '../../services/quota-outlook.js';
import { checkKeyHealth } from '../../services/health.js';
import { probeModel } from '../../services/model-probe.js';

const SCOPE_A = 'http://127.0.0.1:9101/v1';
const SCOPE_B = 'http://127.0.0.1:9102/v1';
const SHARED_MODEL = 'deepseek-v3.1';

function addCustomKey(baseUrl: string, label: string): number {
  const enc = encrypt(`sk-${label}`);
  const info = getDb().prepare(`
    INSERT INTO api_keys (platform, label, base_url, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('custom', ?, ?, ?, ?, ?, 'unknown', 1)
  `).run(label, baseUrl, enc.encrypted, enc.iv, enc.authTag);
  return Number(info.lastInsertRowid);
}

function addCustomModel(keyId: number, endpointScope: string, modelId = SHARED_MODEL): number {
  const info = getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled, key_id, endpoint_scope)
    VALUES ('custom', ?, ?, 0, 0, 1, ?, ?)
  `).run(modelId, modelId, keyId, endpointScope);
  return Number(info.lastInsertRowid);
}

function sqliteNow(ms = Date.now()): string {
  return new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

describe('custom-endpoint quota pools (#608)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('keys custom quota pools by endpoint scope and leaves legacy/unscoped rows unchanged', () => {
    expect(inferQuotaPoolKey('custom', SHARED_MODEL, SCOPE_A)).toBe(`custom::${SHARED_MODEL}@${SCOPE_A}`);
    expect(inferQuotaPoolKey('custom', SHARED_MODEL, SCOPE_B)).toBe(`custom::${SHARED_MODEL}@${SCOPE_B}`);
    expect(inferQuotaPoolKey('custom', SHARED_MODEL, SCOPE_A))
      .not.toBe(inferQuotaPoolKey('custom', SHARED_MODEL, SCOPE_B));
    // Trailing slashes are normalized just like models.endpoint_scope.
    expect(inferQuotaPoolKey('custom', SHARED_MODEL, `${SCOPE_A}/`)).toBe(`custom::${SHARED_MODEL}@${SCOPE_A}`);
    // No scope keeps the legacy single-endpoint identity.
    expect(inferQuotaPoolKey('custom', SHARED_MODEL, '')).toBe(`custom::${SHARED_MODEL}`);
    expect(inferQuotaPoolKey('custom', SHARED_MODEL)).toBe(`custom::${SHARED_MODEL}`);
    // Other platforms ignore the scope parameter.
    expect(inferQuotaPoolKey('groq', 'llama', SCOPE_A)).toBe('groq::account');
  });

  it('records observations in distinct pools when endpointScope is supplied instead of quotaPoolKey', () => {
    recordQuotaObservation({
      platform: 'custom', keyId: 1, modelId: SHARED_MODEL, endpointScope: SCOPE_A,
      metric: 'requests', limit: 100, remaining: 40, source: 'header', confidence: 1,
    });
    recordQuotaObservation({
      platform: 'custom', keyId: 2, modelId: SHARED_MODEL, endpointScope: SCOPE_B,
      metric: 'requests', limit: 100, remaining: 90, source: 'header', confidence: 1,
    });
    const pools = getQuotaStateForKeys().map(row => [row.quotaPoolKey, row.remaining]).sort();
    expect(pools).toEqual([
      [`custom::${SHARED_MODEL}@${SCOPE_A}`, 40],
      [`custom::${SHARED_MODEL}@${SCOPE_B}`, 90],
    ]);
  });

  it('distinguishes two custom endpoints serving the same model id in the quota outlook and activity counts', () => {
    const now = Date.now();
    const keyA = addCustomKey(SCOPE_A, 'relay-a');
    const keyB = addCustomKey(SCOPE_B, 'relay-b');
    const modelA = addCustomModel(keyA, SCOPE_A);
    const modelB = addCustomModel(keyB, SCOPE_B);
    const resetAt = new Date(now + 24 * 60 * 60_000).toISOString();
    for (const [keyId, scope, remaining] of [[keyA, SCOPE_A, 40], [keyB, SCOPE_B, 90]] as const) {
      recordQuotaObservation({
        platform: 'custom', keyId, modelId: SHARED_MODEL, endpointScope: scope,
        metric: 'requests', limit: 100, remaining, resetAt,
        source: 'header', confidence: 1, observedAt: new Date(now - 60_000).toISOString(),
      });
    }
    const insert = getDb().prepare(`
      INSERT INTO requests (platform, model_id, key_id, model_db_id, status, input_tokens, output_tokens, latency_ms, created_at)
      VALUES ('custom', ?, ?, ?, 'success', 10, 5, 100, ?)
    `);
    for (let i = 0; i < 3; i++) {
      insert.run(SHARED_MODEL, keyA, modelA, sqliteNow(now - 30_000));
      insert.run(SHARED_MODEL, keyB, modelB, sqliteNow(now - 30_000));
    }

    const outlook = getQuotaOutlook();
    const byPool = new Map(outlook.pools.map(pool => [pool.pool, pool]));
    expect(byPool.get(`custom::${SHARED_MODEL}@${SCOPE_A}`)).toMatchObject({
      remaining: 40, recentRequestCount: 3, ratePerMin: 0.3, status: 'forecast',
    });
    expect(byPool.get(`custom::${SHARED_MODEL}@${SCOPE_B}`)).toMatchObject({
      remaining: 90, recentRequestCount: 3, ratePerMin: 0.3, status: 'forecast',
    });
    expect(byPool.has(`custom::${SHARED_MODEL}`)).toBe(false);
  });

  it('records health quota observations under the key endpoint scope', async () => {
    const keyId = addCustomKey(SCOPE_A, 'relay-a');
    addCustomModel(keyId, SCOPE_A);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse(
      { data: [{ id: SHARED_MODEL }] },
      {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '75',
        'x-ratelimit-reset-requests': '60s',
      },
    ));

    expect(await checkKeyHealth(keyId)).toBe('healthy');
    const rows = getQuotaStateForKeys();
    expect(rows).toHaveLength(1);
    expect(rows[0].quotaPoolKey).toBe(`custom::${SHARED_MODEL}@${SCOPE_A}`);
  });

  it('records model-probe quota observations under the candidate endpoint scope and model', async () => {
    const keyId = addCustomKey(SCOPE_B, 'relay-b');
    const modelDbId = addCustomModel(keyId, SCOPE_B);
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(jsonResponse({
      id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: SHARED_MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }, {
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '80',
      'x-ratelimit-reset-requests': '60s',
    }));

    const outcome = await probeModel({
      keyId, platform: 'custom', modelId: SHARED_MODEL, modelDbId, endpointScope: SCOPE_B,
    });
    expect(outcome.status).toBe('working');
    const rows = getQuotaStateForKeys();
    expect(rows).toHaveLength(1);
    expect(rows[0].quotaPoolKey).toBe(`custom::${SHARED_MODEL}@${SCOPE_B}`);
  });
});
