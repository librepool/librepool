import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// #191: DEGRADED_HEALTHY_RATIO is read at module load, so each case imports a
// fresh copy with the env knob set.
const ENV_KEYS = [
  'DEGRADED_HEALTHY_RATIO',
  'DEGRADED_MIN_PROVIDERS',
  'DEGRADED_ENTRY_GRACE_MS',
  'DEGRADED_EXIT_GRACE_MS',
] as const;

const saved: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) saved[key] = process.env[key];

function restoreEnv() {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

beforeEach(() => {
  vi.resetModules();
  restoreEnv();
});

afterEach(() => {
  restoreEnv();
  vi.resetModules();
});

async function freshDegradation(env: Partial<Record<(typeof ENV_KEYS)[number], string>>) {
  for (const [key, value] of Object.entries(env)) process.env[key] = value;
  const dbMod = await import('../../db/index.js');
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  dbMod.initDb(':memory:');
  const { encrypt } = await import('../../lib/crypto.js');
  const db = dbMod.getDb();
  db.prepare('DELETE FROM api_keys').run();
  for (const platform of ['groq', 'cloudflare', 'mistral']) {
    const enc = encrypt(`${platform}-key`);
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
      VALUES (?, ?, ?, ?, ?, 1, 'healthy')
    `).run(platform, platform, enc.encrypted, enc.iv, enc.authTag);
  }
  const degradation = await import('../../services/degradation.js');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return degradation;
}

describe('degradation env ceilings (#191)', () => {
  it('falls back to the 0.5 ratio default when DEGRADED_HEALTHY_RATIO is out of range', async () => {
    const mod = await freshDegradation({ DEGRADED_HEALTHY_RATIO: '5' });
    // All three providers healthy (ratio 1): the buggy threshold 5 would keep
    // the ratio "below threshold" forever and enter degraded mode after grace.
    expect(mod.updateDegradationState(0).state).toBe('normal');
    expect(mod.updateDegradationState(60_000).state).toBe('normal');
    expect(mod.isDegraded()).toBe(false);
  });

  it('falls back to defaults for huge min-providers and grace knobs', async () => {
    const mod = await freshDegradation({
      DEGRADED_MIN_PROVIDERS: '9999',
      DEGRADED_ENTRY_GRACE_MS: '999999999999999',
      DEGRADED_EXIT_GRACE_MS: '999999999999999',
    });
    // Default min-providers is 3 and default entry grace 60s. Seed a low ratio
    // by making two of the three providers unhealthy (only their key status
    // counts: these platforms have model rows, so mark keys error).
    const { getDb } = await import('../../db/index.js');
    getDb().prepare("UPDATE api_keys SET status = 'error' WHERE platform IN ('cloudflare', 'mistral')").run();
    expect(mod.updateDegradationState(0).state).toBe('normal');
    expect(mod.updateDegradationState(59_000).state).toBe('normal');
    expect(mod.updateDegradationState(60_000).state).toBe('degraded');
  });
});
