import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  acquireLease,
  canMakeRequest,
  canUseProvider,
  canUseProviderMinute,
  canUseProviderTokens,
  canUseTokens,
  clearAllCooldowns,
  createRateGateSnapshot,
  pacificMidnight,
  resetLeases,
} from '../../services/ratelimit.js';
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


function insertUsage(
  platform: string,
  modelId: string,
  keyId: number,
  kind: 'request' | 'tokens',
  tokens: number,
  createdAtMs: number,
): void {
  getDb().prepare(`
    INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(platform, modelId, keyId, kind, tokens, createdAtMs);
}

/** Every gate in the snapshot must agree with the per-key helper that the
 *  router itself still calls. */
function expectGateParity(
  snapshot: ReturnType<typeof createRateGateSnapshot>,
  platform: string,
  modelId: string,
  keyId: number,
  limits: { rpm: number | null; rpd: number | null; tpm: number | null; tpd: number | null },
  estimatedTokens: number,
): void {
  expect(
    snapshot.canMakeRequest(platform, modelId, keyId, limits),
    `canMakeRequest ${platform}/${modelId}/${keyId} rpm=${limits.rpm} rpd=${limits.rpd}`,
  ).toBe(canMakeRequest(platform, modelId, keyId, limits));
  expect(
    snapshot.canUseTokens(platform, modelId, keyId, estimatedTokens, { tpm: limits.tpm, tpd: limits.tpd }),
    `canUseTokens ${platform}/${modelId}/${keyId} tpm=${limits.tpm} tpd=${limits.tpd} est=${estimatedTokens}`,
  ).toBe(canUseTokens(platform, modelId, keyId, estimatedTokens, { tpm: limits.tpm, tpd: limits.tpd }));
  expect(
    snapshot.canUseProvider(platform, keyId),
    `canUseProvider ${platform}/${keyId}`,
  ).toBe(canUseProvider(platform, keyId));
  expect(
    snapshot.canUseProviderMinute(platform, keyId),
    `canUseProviderMinute ${platform}/${keyId}`,
  ).toBe(canUseProviderMinute(platform, keyId));
  expect(
    snapshot.canUseProviderTokens(platform, keyId, modelId, estimatedTokens),
    `canUseProviderTokens ${platform}/${keyId}/${modelId} est=${estimatedTokens}`,
  ).toBe(canUseProviderTokens(platform, keyId, modelId, estimatedTokens));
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
    resetLeases();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetLeases();
    for (const name of [
      'PROVIDER_DAILY_REQUEST_CAP_GROQ', 'PROVIDER_MINUTE_REQUEST_CAP_GROQ',
      'PROVIDER_DAILY_REQUEST_CAP_OPENROUTER', 'PROVIDER_MINUTE_REQUEST_CAP_OPENROUTER',
      'PROVIDER_DAILY_TOKEN_CAP_GROQ', 'PROVIDER_DAILY_TOKEN_CAP_NAVY',
    ]) delete process.env[name];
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

  it('matches rpm/rpd/tpm/tpd gates at exact window boundaries with rows inside and outside each window', () => {
    // 12:00 UTC in summer: minute, sliding day, Pacific day and UTC day all
    // have distinct cutoffs, so a gate using the wrong one changes the verdict.
    const now = Date.parse('2026-06-15T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const MINUTE = 60_000;
    const DAY = 24 * 60 * MINUTE;
    process.env.PROVIDER_DAILY_REQUEST_CAP_GROQ = '0';
    process.env.PROVIDER_MINUTE_REQUEST_CAP_GROQ = '0';
    process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER = '0';
    process.env.PROVIDER_MINUTE_REQUEST_CAP_OPENROUTER = '0';

    // groq uses a sliding day. minute cutoff is now-MINUTE (strict >), day
    // cutoff is now-DAY (strict >).
    const groqKey = insertKey('groq');
    const groqModel = 'sliding-model';
    insertModel('groq', groqModel, { rpm: 2, rpd: 4, tpm: 50, tpd: 120 });
    insertUsage('groq', groqModel, groqKey, 'request', 0, now - DAY); // outside day
    insertUsage('groq', groqModel, groqKey, 'request', 0, now - DAY + 1); // inside day only
    insertUsage('groq', groqModel, groqKey, 'request', 0, now - MINUTE); // outside minute, inside day
    insertUsage('groq', groqModel, groqKey, 'request', 0, now - MINUTE + 1); // inside minute + day
    insertUsage('groq', groqModel, groqKey, 'tokens', 70, now - DAY); // outside day
    insertUsage('groq', groqModel, groqKey, 'tokens', 10, now - DAY + 1); // inside day only
    insertUsage('groq', groqModel, groqKey, 'tokens', 60, now - MINUTE); // outside minute, inside day
    insertUsage('groq', groqModel, groqKey, 'tokens', 40, now - MINUTE + 1); // inside minute + day

    // google resets at midnight Pacific (07:00 UTC in June). Rows before that
    // are outside google's day even though they sit inside a sliding 24h.
    const googleKey = insertKey('google');
    const googleModel = 'pacific-model';
    const pacMid = pacificMidnight(now);
    expect(pacMid).toBe(Date.parse('2026-06-15T07:00:00.000Z'));
    insertModel('google', googleModel, { rpd: 2, tpd: 50 });
    insertUsage('google', googleModel, googleKey, 'request', 0, pacMid - 3_600_000); // sliding only
    insertUsage('google', googleModel, googleKey, 'request', 0, pacMid); // at cutoff: outside
    insertUsage('google', googleModel, googleKey, 'request', 0, pacMid + 1); // inside google day
    insertUsage('google', googleModel, googleKey, 'tokens', 30, pacMid - 3_600_000); // sliding only
    insertUsage('google', googleModel, googleKey, 'tokens', 20, pacMid); // at cutoff: outside
    insertUsage('google', googleModel, googleKey, 'tokens', 50, pacMid + 1); // inside google day

    const snapshot = createRateGateSnapshot(['groq', 'google'], now);

    // groq counts: minute req=1, day req=3, minute tok=40, day tok=110.
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: 2, rpd: null, tpm: null, tpd: null }, 0);
    expect(snapshot.canMakeRequest('groq', groqModel, groqKey, { rpm: 2, rpd: null, tpm: null, tpd: null })).toBe(true);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: 1, rpd: null, tpm: null, tpd: null }, 0);
    expect(snapshot.canMakeRequest('groq', groqModel, groqKey, { rpm: 1, rpd: null, tpm: null, tpd: null })).toBe(false);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: null, rpd: 4, tpm: null, tpd: null }, 0);
    expect(snapshot.canMakeRequest('groq', groqModel, groqKey, { rpm: null, rpd: 4, tpm: null, tpd: null })).toBe(true);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: null, rpd: 3, tpm: null, tpd: null }, 0);
    expect(snapshot.canMakeRequest('groq', groqModel, groqKey, { rpm: null, rpd: 3, tpm: null, tpd: null })).toBe(false);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: null, rpd: null, tpm: 40, tpd: null }, 0);
    expect(snapshot.canUseTokens('groq', groqModel, groqKey, 0, { tpm: 40, tpd: null })).toBe(true);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: null, rpd: null, tpm: 40, tpd: null }, 1);
    expect(snapshot.canUseTokens('groq', groqModel, groqKey, 1, { tpm: 40, tpd: null })).toBe(false);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: null, rpd: null, tpm: null, tpd: 110 }, 0);
    expect(snapshot.canUseTokens('groq', groqModel, groqKey, 0, { tpm: null, tpd: 110 })).toBe(true);
    expectGateParity(snapshot, 'groq', groqModel, groqKey, { rpm: null, rpd: null, tpm: null, tpd: 110 }, 1);
    expect(snapshot.canUseTokens('groq', groqModel, groqKey, 1, { tpm: null, tpd: 110 })).toBe(false);

    // google counts: day req=1 (rows before pacMid ignored), day tok=50.
    expectGateParity(snapshot, 'google', googleModel, googleKey, { rpm: null, rpd: 2, tpm: null, tpd: null }, 0);
    expect(snapshot.canMakeRequest('google', googleModel, googleKey, { rpm: null, rpd: 2, tpm: null, tpd: null })).toBe(true);
    expectGateParity(snapshot, 'google', googleModel, googleKey, { rpm: null, rpd: 1, tpm: null, tpd: null }, 0);
    expect(snapshot.canMakeRequest('google', googleModel, googleKey, { rpm: null, rpd: 1, tpm: null, tpd: null })).toBe(false);
    expectGateParity(snapshot, 'google', googleModel, googleKey, { rpm: null, rpd: null, tpm: null, tpd: 50 }, 0);
    expect(snapshot.canUseTokens('google', googleModel, googleKey, 0, { tpm: null, tpd: 50 })).toBe(true);
    expectGateParity(snapshot, 'google', googleModel, googleKey, { rpm: null, rpd: null, tpm: null, tpd: 50 }, 1);
    expect(snapshot.canUseTokens('google', googleModel, googleKey, 1, { tpm: null, tpd: 50 })).toBe(false);
  });

  it('counts active leases in every gate exactly like the per-key helpers', () => {
    const now = Date.parse('2026-06-15T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER = '2';
    process.env.PROVIDER_MINUTE_REQUEST_CAP_OPENROUTER = '1';
    process.env.PROVIDER_DAILY_TOKEN_CAP_OPENROUTER = '100';

    const key = insertKey('openrouter');
    const modelId = 'leased-model';
    insertModel('openrouter', modelId, { rpm: 2, rpd: 2, tpm: 100, tpd: 100 });
    insertUsage('openrouter', modelId, key, 'request', 0, now - 1_000);
    insertUsage('openrouter', modelId, key, 'tokens', 40, now - 1_000);

    // Lease contributes one request in every request window and 10 tokens in
    // the token windows and provider token total.
    acquireLease('openrouter', modelId, key, 10, now);
    const snapshot = createRateGateSnapshot(['openrouter'], now);
    const limits = { rpm: 2, rpd: 2, tpm: 50, tpd: 50 };
    // minute/day req: 1 persisted + 1 lease = 2 => saturated at 2.
    // minute/day tok: 40 persisted + 10 lease = 50 => exactly at limit with est 0.
    expectGateParity(snapshot, 'openrouter', modelId, key, limits, 0);
    expect(snapshot.canMakeRequest('openrouter', modelId, key, limits)).toBe(false);
    expect(snapshot.canUseTokens('openrouter', modelId, key, 0, limits)).toBe(true);
    expectGateParity(snapshot, 'openrouter', modelId, key, limits, 1);
    expect(snapshot.canUseTokens('openrouter', modelId, key, 1, limits)).toBe(false);
    // Provider minute: 1 persisted + 1 lease = 2 at cap 1 (blocked); daily: 2 at cap 2 (blocked).
    expect(snapshot.canUseProviderMinute('openrouter', key)).toBe(false);
    expect(snapshot.canUseProvider('openrouter', key)).toBe(false);
    // Provider token: 40 persisted + 10 lease = 50; est 50 fits exactly, 51 does not.
    expectGateParity(snapshot, 'openrouter', modelId, key, limits, 50);
    expect(snapshot.canUseProviderTokens('openrouter', key, modelId, 50)).toBe(true);
    expectGateParity(snapshot, 'openrouter', modelId, key, limits, 51);
    expect(snapshot.canUseProviderTokens('openrouter', key, modelId, 51)).toBe(false);

    clearAllCooldowns();
    resetLeases();
  });

  it('matches provider request caps and token caps, including the Navy token multiplier', () => {
    const now = Date.parse('2026-06-15T12:00:00.000Z');
    vi.spyOn(Date, 'now').mockReturnValue(now);
    const MINUTE = 60_000;
    const midnightUtc = new Date(now).setUTCHours(0, 0, 0, 0);

    // openrouter: daily cap 3 requests, minute cap 2 requests. The row at
    // midnight UTC is outside the provider day; the row at now-MINUTE is
    // outside the minute window.
    process.env.PROVIDER_DAILY_REQUEST_CAP_OPENROUTER = '3';
    process.env.PROVIDER_MINUTE_REQUEST_CAP_OPENROUTER = '2';
    const orKey = insertKey('openrouter');
    insertModel('openrouter', 'or-a', {});
    insertModel('openrouter', 'or-b', {});
    insertUsage('openrouter', 'or-a', orKey, 'request', 0, midnightUtc); // outside provider day
    insertUsage('openrouter', 'or-a', orKey, 'request', 0, midnightUtc + 1); // inside day
    insertUsage('openrouter', 'or-b', orKey, 'request', 0, now - 7_200_000); // inside day, outside minute
    insertUsage('openrouter', 'or-a', orKey, 'request', 0, now - MINUTE); // inside day, outside minute
    insertUsage('openrouter', 'or-b', orKey, 'request', 0, now - MINUTE + 1); // inside day + minute

    // navy: daily token cap 100 and a model with a 4x multiplier (tpd_limit 25
    // < cap 100). 10 persisted raw tokens bill as 40; 15 estimated as 60.
    process.env.PROVIDER_DAILY_TOKEN_CAP_NAVY = '100';
    const navyKey = insertKey('navy');
    const navyModel = insertModel('navy', 'navy-multiplier', { tpd: 25 });
    insertModel('navy', 'navy-plain', {});
    insertUsage('navy', 'navy-multiplier', navyKey, 'tokens', 10, now - 1_000);
    insertUsage('navy', 'navy-plain', navyKey, 'tokens', 20, now - 1_000);

    const snapshot = createRateGateSnapshot(['openrouter', 'navy'], now);
    const orLimits = { rpm: null, rpd: null, tpm: null, tpd: null };

    // Provider daily requests: 4 inside UTC day (midnight+1, 10:00, 11:59, 11:59:00.001).
    expectGateParity(snapshot, 'openrouter', 'or-a', orKey, orLimits, 0);
    expect(snapshot.canUseProvider('openrouter', orKey)).toBe(false);
    // Provider minute requests: 1 inside minute (11:59:00.001). Cap 2 allows.
    process.env.PROVIDER_MINUTE_REQUEST_CAP_OPENROUTER = '1';
    const tighter = createRateGateSnapshot(['openrouter', 'navy'], now);
    expectGateParity(tighter, 'openrouter', 'or-a', orKey, orLimits, 0);
    expect(tighter.canUseProviderMinute('openrouter', orKey)).toBe(false);
    process.env.PROVIDER_MINUTE_REQUEST_CAP_OPENROUTER = '2';
    const looser = createRateGateSnapshot(['openrouter', 'navy'], now);
    expectGateParity(looser, 'openrouter', 'or-a', orKey, orLimits, 0);
    expect(looser.canUseProviderMinute('openrouter', orKey)).toBe(true);

    // Navy provider tokens: 10 raw x 4 = 40, plus 20 raw x 1 = 20 => 60 used.
    expect(navyModel).toBeGreaterThan(0);
    expect(snapshot.canUseProviderTokens('navy', navyKey, 'navy-multiplier', 10)).toBe(true); // 60 + ceil(10*4) = 100
    expectGateParity(snapshot, 'navy', 'navy-multiplier', navyKey, orLimits, 10);
    expect(snapshot.canUseProviderTokens('navy', navyKey, 'navy-multiplier', 11)).toBe(false); // 60 + 44 > 100
    expectGateParity(snapshot, 'navy', 'navy-multiplier', navyKey, orLimits, 11);
    // The estimate uses the requested model's multiplier (1x for navy-plain):
    // 60 + 40 = 100 fits, 60 + 41 exceeds.
    expect(snapshot.canUseProviderTokens('navy', navyKey, 'navy-plain', 40)).toBe(true);
    expectGateParity(snapshot, 'navy', 'navy-plain', navyKey, orLimits, 40);
    expect(snapshot.canUseProviderTokens('navy', navyKey, 'navy-plain', 41)).toBe(false);
    expectGateParity(snapshot, 'navy', 'navy-plain', navyKey, orLimits, 41);
  });
});
