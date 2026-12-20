import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

const { initDb, getDb } = await import('../../db/index.js');
const { encrypt } = await import('../../lib/crypto.js');
const {
  computeHealthSnapshot,
  updateDegradationState,
  getDegradationStatus,
  isDegraded,
  resetDegradationState,
} = await import('../../services/degradation.js');
const { setCooldown, clearAllCooldowns } = await import('../../services/ratelimit.js');

// #904 degraded-mode state machine: when the healthy-provider ratio stays
// below the threshold for a sustained period, the gateway flips to degraded
// mode (router stops exploring, health endpoint reports the state); recovery
// needs the ratio back above threshold for a longer grace period.

let nextId = 40000;

function seedKey(platform: string, opts: { status?: string; enabled?: number } = {}): number {
  const id = ++nextId;
  const enc = encrypt(`deg-${id}`);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, platform, `deg-${id}`, enc.encrypted, enc.iv, enc.authTag, opts.enabled ?? 1, opts.status ?? 'healthy');
  return id;
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  getDb().prepare('DELETE FROM api_keys').run();
  getDb().prepare("DELETE FROM models WHERE platform = 'custom'").run();
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  getDb().prepare('DELETE FROM rate_limit_usage').run();
  resetDegradationState();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('degraded-mode state machine', () => {
  it('reports normal with all providers healthy', () => {
    seedKey('groq');
    seedKey('cloudflare');
    seedKey('mistral');
    const s = updateDegradationState(0);
    expect(s.state).toBe('normal');
    expect(s.healthyProviders).toBe(3);
    expect(s.totalProviders).toBe(3);
    expect(s.ratio).toBe(1);
    expect(isDegraded()).toBe(false);
  });

  it('counts unknown-status keys as usable, error keys as not', () => {
    seedKey('groq', { status: 'unknown' });
    seedKey('cloudflare', { status: 'healthy' });
    seedKey('mistral', { status: 'error' });
    const snap = computeHealthSnapshot();
    expect(snap.healthyProviders).toBe(2);
    expect(snap.totalProviders).toBe(3);
    expect(snap.ratio).toBeCloseTo(2 / 3);
  });

  it('ignores disabled keys', () => {
    seedKey('groq', { enabled: 0, status: 'healthy' });
    seedKey('cloudflare', { enabled: 0, status: 'healthy' });
    seedKey('mistral', { enabled: 0, status: 'healthy' });
    const snap = computeHealthSnapshot();
    expect(snap.totalProviders).toBe(0);
    expect(snap.ratio).toBe(1); // no providers to judge → not degraded
  });

  it('enters degraded mode only after the ratio stays low for the grace period', () => {
    seedKey('groq', { status: 'healthy' });
    seedKey('cloudflare', { status: 'error' });
    seedKey('mistral', { status: 'error' });
    seedKey('openai', { status: 'error' });

    // Below threshold (1/4 = 25% < 50%) but grace period not elapsed yet.
    const early = updateDegradationState(0);
    expect(early.state).toBe('normal');
    expect(isDegraded()).toBe(false);

    // Within the entry grace (60s default) still normal.
    const within = updateDegradationState(59_000);
    expect(within.state).toBe('normal');

    // Past the grace → degraded.
    const degraded = updateDegradationState(60_000);
    expect(degraded.state).toBe('degraded');
    expect(degraded.degradedAt).not.toBeNull();
    expect(isDegraded()).toBe(true);
  });

  it('stays normal when the ratio is at or above the threshold', () => {
    seedKey('groq', { status: 'healthy' });
    seedKey('cloudflare', { status: 'healthy' });
    seedKey('mistral', { status: 'error' });
    seedKey('openai', { status: 'error' });
    // 2/4 = 50% — exactly at the default threshold → not below.
    const s = updateDegradationState(0);
    expect(s.state).toBe('normal');
  });

  it('exits degraded mode only after recovery grace elapses', () => {
    seedKey('groq', { status: 'healthy' });
    seedKey('cloudflare', { status: 'error' });
    seedKey('mistral', { status: 'error' });
    seedKey('openai', { status: 'error' });
    updateDegradationState(0);
    updateDegradationState(60_000);
    expect(isDegraded()).toBe(true);

    // Providers recover, but the exit grace (120s default) hasn't elapsed.
    getDb().prepare("UPDATE api_keys SET status = 'healthy' WHERE platform IN ('cloudflare', 'mistral', 'openai')").run();
    const recovering = updateDegradationState(60_001);
    expect(recovering.state).toBe('degraded'); // still degraded
    expect(isDegraded()).toBe(true);

    // Past the exit grace → back to normal.
    const recovered = updateDegradationState(60_001 + 120_000);
    expect(recovered.state).toBe('normal');
    expect(recovered.degradedAt).toBeNull();
    expect(isDegraded()).toBe(false);
  });

  it('does not flap: a transient single-pass recovery resets the recovery streak', () => {
    seedKey('groq', { status: 'healthy' });
    seedKey('cloudflare', { status: 'error' });
    seedKey('mistral', { status: 'error' });
    seedKey('openai', { status: 'error' });
    updateDegradationState(0);
    updateDegradationState(60_000);
    expect(isDegraded()).toBe(true);

    // One good pass then back down: the recovery streak must reset so the
    // gateway stays degraded instead of exiting early.
    getDb().prepare("UPDATE api_keys SET status = 'healthy' WHERE platform = 'cloudflare'").run();
    updateDegradationState(60_001); // recovered pass starts streak
    getDb().prepare("UPDATE api_keys SET status = 'error' WHERE platform = 'cloudflare'").run();
    updateDegradationState(60_002); // down again — streak reset
    getDb().prepare("UPDATE api_keys SET status = 'healthy' WHERE platform IN ('cloudflare', 'mistral', 'openai')").run();
    const afterLongRecovery = updateDegradationState(60_002 + 120_000);
    expect(afterLongRecovery.state).toBe('degraded'); // exit streak restarted at 60_002
  });

  it('does not degrade when there are fewer providers than DEGRADED_MIN_PROVIDERS', () => {
    seedKey('groq', { status: 'healthy' });
    seedKey('cloudflare', { status: 'error' });
    // Only 2 providers < default min of 3 → never degraded.
    const s = updateDegradationState(0);
    updateDegradationState(60_000);
    expect(s.state).toBe('normal');
    expect(isDegraded()).toBe(false);
  });

  it('getDegradationStatus returns the last snapshot without re-querying', () => {
    seedKey('groq', { status: 'healthy' });
    updateDegradationState(0);
    const status = getDegradationStatus();
    expect(status.totalProviders).toBe(1);
    expect(status.state).toBe('normal');
  });

  it('treats providers whose healthy keys are all cooled down as unhealthy (#666)', () => {
    const platforms = ['groq', 'cloudflare', 'mistral'] as const;
    const keys = platforms.map(platform => seedKey(platform, { status: 'healthy' }));
    for (const [i, platform] of platforms.entries()) {
      const models = getDb().prepare("SELECT model_id FROM models WHERE platform = ? AND enabled = 1").all(platform) as { model_id: string }[];
      expect(models.length).toBeGreaterThan(0);
      for (const model of models) setCooldown(platform, model.model_id, keys[i], 10 * 60 * 1000);
    }

    const snap = computeHealthSnapshot();
    expect(snap).toEqual({ healthyProviders: 0, totalProviders: 3, ratio: 0 });
    updateDegradationState(1_000);
    expect(isDegraded()).toBe(false);
    const degraded = updateDegradationState(61_000);
    expect(degraded.state).toBe('degraded');
    expect(isDegraded()).toBe(true);

    // Clearing cooldowns restores the ratio and the exit grace returns to normal.
    clearAllCooldowns();
    const recovering = updateDegradationState(61_001);
    expect(recovering.state).toBe('degraded');
    expect(updateDegradationState(61_001 + 120_000).state).toBe('normal');
  });

  it('counts each custom endpoint as its own provider and checks its models (#666)', () => {
    const seedCustom = (n: number, enabledModel = true) => {
      const id = seedKey('custom', { status: 'healthy' });
      getDb().prepare("UPDATE api_keys SET base_url = ? WHERE id = ?").run(`http://127.0.0.1:${9000 + n}/v1`, id);
      getDb().prepare(`
        INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                            enabled, key_id, endpoint_scope, source)
        VALUES ('custom', ?, ?, 50, 50, 'Custom', ?, ?, ?, 'user')
      `).run(`custom-model-${n}`, `Custom ${n}`, enabledModel ? 1 : 0, id, `http://127.0.0.1:${9000 + n}/v1`);
      return id;
    };
    seedCustom(1);
    seedCustom(2);
    seedCustom(3, false);

    const snap = computeHealthSnapshot();
    // Three endpoint scopes, not one 'custom' platform; the endpoint whose only
    // model is disabled cannot serve and is not healthy.
    expect(snap).toEqual({ healthyProviders: 2, totalProviders: 3, ratio: 2 / 3 });
    expect(updateDegradationState(1_000).state).toBe('normal');
  });

  it('counts a custom endpoint with models but no enabled key as an unhealthy provider (#666 review)', () => {
    seedKey('groq', { status: 'healthy' });
    const disabledKey = seedKey('custom', { status: 'healthy', enabled: 0 });
    getDb().prepare("UPDATE api_keys SET base_url = ? WHERE id = ?").run('http://127.0.0.1:9201/v1', disabledKey);
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                          enabled, key_id, endpoint_scope, source)
      VALUES ('custom', 'orphan-model', 'Orphan', 50, 50, 'Custom', 1, ?, ?, 'user')
    `).run(disabledKey, 'http://127.0.0.1:9201/v1');

    const snap = computeHealthSnapshot();
    expect(snap).toEqual({ healthyProviders: 1, totalProviders: 2, ratio: 0.5 });
  });

  it('ignores stale custom model rows with no key row at all (#666 review)', () => {
    seedKey('groq', { status: 'healthy' });
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                          enabled, key_id, endpoint_scope, source)
      VALUES ('custom', 'stale-orphan', 'Stale', 50, 50, 'Custom', 1, NULL, 'http://127.0.0.1:9301/v1', 'user')
    `).run();

    const snap = computeHealthSnapshot();
    expect(snap).toEqual({ healthyProviders: 1, totalProviders: 1, ratio: 1 });
  });

  it('normalizes endpoint_scope so trailing-slash variants group with their key (#666 review)', () => {
    const seedCustom = (keyBaseUrl: string, scope: string, enabledModel: boolean) => {
      const id = seedKey('custom', { status: 'healthy' });
      getDb().prepare("UPDATE api_keys SET base_url = ? WHERE id = ?").run(keyBaseUrl, id);
      getDb().prepare(`
        INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                            enabled, key_id, endpoint_scope, source)
        VALUES ('custom', ?, ?, 50, 50, 'Custom', ?, ?, ?, 'user')
      `).run(`scope-model-${id}`, `Scope ${id}`, enabledModel ? 1 : 0, id, scope);
      return id;
    };
    // Stored scope carries a trailing slash while the key's base_url does not.
    seedCustom('http://127.0.0.1:9101/v1', 'http://127.0.0.1:9101/v1/', false);
    // And the reverse: trailing slash on the key's base_url, clean scope.
    seedCustom('http://127.0.0.1:9102/v1/', 'http://127.0.0.1:9102/v1', true);

    const snap = computeHealthSnapshot();
    // Endpoint 1's only model is disabled -> unhealthy (not a key-status fallback);
    // endpoint 2 is enabled -> healthy. Total 2 endpoints.
    expect(snap).toEqual({ healthyProviders: 1, totalProviders: 2, ratio: 0.5 });
  });

  it('counts a key that exhausted its monthly request budget as unusable (#666 review)', () => {
    const exhausted = seedKey('groq', { status: 'healthy' });
    getDb().prepare('UPDATE api_keys SET monthly_request_cap = 1 WHERE id = ?').run(exhausted);
    const month = new Date().toISOString().slice(0, 7);
    getDb().prepare(
      'INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 0)',
    ).run(exhausted, month);
    seedKey('cloudflare', { status: 'healthy' });
    const snap = computeHealthSnapshot();
    expect(snap).toEqual({ healthyProviders: 1, totalProviders: 2, ratio: 0.5 });
  });

  it('filters out a key that exhausted its provider daily token cap before scanning models (#666 review)', () => {
    const key = seedKey('groq', { status: 'healthy' });
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                          enabled, source)
      VALUES ('groq', 'llama-test', 'Llama Test', 50, 50, 'Small', 1, 'catalog')
    `).run();
    const now = Date.now();
    getDb().prepare(`
      INSERT INTO rate_limit_usage (platform, model_id, key_id, kind, tokens, created_at_ms)
      VALUES ('groq', 'llama-test', ?, 'tokens', 100, ?)
    `).run(key, now);
    process.env.PROVIDER_DAILY_TOKEN_CAP_GROQ = '100';
    try {
      const snap = computeHealthSnapshot();
      expect(snap).toEqual({ healthyProviders: 0, totalProviders: 1, ratio: 0 });
    } finally {
      delete process.env.PROVIDER_DAILY_TOKEN_CAP_GROQ;
    }
  });

  it('falls back to key status when a provider has no model rows yet (#666)', () => {
    seedKey('freshplatform', { status: 'healthy' });
    seedKey('groq', { status: 'healthy' });
    const snap = computeHealthSnapshot();
    expect(snap).toEqual({ healthyProviders: 2, totalProviders: 2, ratio: 1 });
  });
});
