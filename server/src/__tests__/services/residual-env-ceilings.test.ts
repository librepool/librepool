import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import {
  LlmtrProvider,
  LLMTR_VALIDATION_GAP_ENV,
  LLMTR_VALIDATION_MIN_GAP_MS,
} from '../../providers/llmtr.js';
import { ModelScopeProvider } from '../../providers/modelscope.js';
import {
  cacheTtlMs,
  cacheMaxTemperature,
  cacheMaxEntries,
  isCacheableTemperature,
} from '../../services/cache.js';
import {
  getMaxProbesPerProvider,
  runModelProbePass,
  resetModelProbeState,
} from '../../services/model-probe.js';
import {
  runCooldownProbePass,
  resetCooldownProbeState,
} from '../../services/cooldown-probe.js';
import { getKeyConcurrencyLimit, setCooldown } from '../../services/ratelimit.js';
import { idempotencyTtlMs } from '../../services/idempotency.js';
import {
  getCloudflareDailyNeuronCap,
  DEFAULT_CLOUDFLARE_DAILY_NEURON_CAP,
} from '../../services/cloudflare-neurons.js';

// #260: residual env knobs each bound a safety cap. A fat-fingered value must
// fall back to the documented default rather than removing the bound, while
// legitimate values below the ceiling and deliberate 0 semantics still work.

const ENV_KEYS = [
  LLMTR_VALIDATION_GAP_ENV,
  'RESPONSE_CACHE_TTL_SECONDS',
  'RESPONSE_CACHE_MAX_TEMPERATURE',
  'RESPONSE_CACHE_MAX_ENTRIES',
  'MODEL_PROBE_MAX_PER_PASS',
  'LIVE_SIGNAL_PROBE_MAX_PER_PROVIDER',
  'COOLDOWN_PROBE_MAX_PER_PASS',
  'MAX_CONCURRENT_REQUESTS_PER_KEY',
  'MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ',
  'IDEMPOTENCY_TTL_MS',
  'MODELSCOPE_VALIDATE_CACHE_MS',
  'CLOUDFLARE_DAILY_NEURON_CAP',
] as const;

const saved: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) saved[key] = process.env[key];

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_S = 365 * 24 * 60 * 60;
const YEAR_MS = YEAR_S * 1000;
const MAX_TIMER_MS = 2_147_483_647;

const modelNotFound = () => new Response(
  JSON.stringify({ error: { type: 'model_not_found', message: 'Model not found' } }),
  { status: 404 },
);

function fakeClock() {
  const state = { t: 10_000 };
  return {
    now: () => state.t,
    sleep: async (ms: number) => { state.t += ms; },
    at: () => state.t,
  };
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
});

beforeEach(() => {
  restoreEnv();
  initDb(':memory:');
  resetModelProbeState();
  resetCooldownProbeState();
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  restoreEnv();
});

describe('residual env ceilings (#260)', () => {
  it('LLMTR_VALIDATION_MIN_GAP_MS rejects timer-overflow values, accepts the ceiling, and keeps 0 off', async () => {
    const fetchSpy = vi.spyOn(global, 'fetch').mockResolvedValue(modelNotFound());

    process.env[LLMTR_VALIDATION_GAP_ENV] = String(MAX_TIMER_MS + 1);
    let clock = fakeClock();
    let provider = new LlmtrProvider({ now: clock.now, sleep: clock.sleep });
    await provider.validateKey('key-a');
    const fallbackFirstStart = clock.at();
    await provider.validateKey('key-b');
    expect(clock.at() - fallbackFirstStart).toBe(LLMTR_VALIDATION_MIN_GAP_MS);
    expect(console.warn).toHaveBeenCalled();

    process.env[LLMTR_VALIDATION_GAP_ENV] = String(MAX_TIMER_MS);
    clock = fakeClock();
    provider = new LlmtrProvider({ now: clock.now, sleep: clock.sleep });
    await provider.validateKey('key-a');
    const ceilingFirstStart = clock.at();
    await provider.validateKey('key-b');
    expect(clock.at() - ceilingFirstStart).toBe(MAX_TIMER_MS);

    process.env[LLMTR_VALIDATION_GAP_ENV] = '0';
    clock = fakeClock();
    provider = new LlmtrProvider({ now: clock.now, sleep: clock.sleep });
    await provider.validateKey('key-a');
    const zeroFirstStart = clock.at();
    await provider.validateKey('key-b');
    expect(clock.at() - zeroFirstStart).toBe(0);
    expect(zeroFirstStart).toBe(10_000);
    expect(fetchSpy).toHaveBeenCalledTimes(6);
  });

  it('response cache TTL, temperature, and max entries reject absurd values and keep legitimate ones and 0', () => {
    expect(cacheTtlMs()).toBe(3600 * 1000);
    process.env.RESPONSE_CACHE_TTL_SECONDS = String(YEAR_S + 1);
    expect(cacheTtlMs()).toBe(3600 * 1000);
    process.env.RESPONSE_CACHE_TTL_SECONDS = String(YEAR_S);
    expect(cacheTtlMs()).toBe(YEAR_MS);
    process.env.RESPONSE_CACHE_TTL_SECONDS = '0';
    expect(cacheTtlMs()).toBe(0);

    expect(cacheMaxTemperature()).toBe(1.0);
    process.env.RESPONSE_CACHE_MAX_TEMPERATURE = '999';
    expect(cacheMaxTemperature()).toBe(1.0);
    expect(isCacheableTemperature(2)).toBe(false);
    process.env.RESPONSE_CACHE_MAX_TEMPERATURE = '2';
    expect(cacheMaxTemperature()).toBe(2);
    expect(isCacheableTemperature(2)).toBe(true);
    process.env.RESPONSE_CACHE_MAX_TEMPERATURE = '1.5';
    expect(cacheMaxTemperature()).toBe(1.5);
    process.env.RESPONSE_CACHE_MAX_TEMPERATURE = '0';
    expect(cacheMaxTemperature()).toBe(0);

    expect(cacheMaxEntries()).toBe(5000);
    process.env.RESPONSE_CACHE_MAX_ENTRIES = '5000000';
    expect(cacheMaxEntries()).toBe(5000);
    process.env.RESPONSE_CACHE_MAX_ENTRIES = '1000000';
    expect(cacheMaxEntries()).toBe(1_000_000);
    process.env.RESPONSE_CACHE_MAX_ENTRIES = '12345';
    expect(cacheMaxEntries()).toBe(12345);
    process.env.RESPONSE_CACHE_MAX_ENTRIES = '0';
    expect(cacheMaxEntries()).toBe(0);
  });

  it('probe budgets reject absurd values and keep legit values', async () => {
    expect(getMaxProbesPerProvider()).toBe(2);
    process.env.LIVE_SIGNAL_PROBE_MAX_PER_PROVIDER = '99999';
    expect(getMaxProbesPerProvider()).toBe(2);
    process.env.LIVE_SIGNAL_PROBE_MAX_PER_PROVIDER = '10000';
    expect(getMaxProbesPerProvider()).toBe(10_000);
    process.env.LIVE_SIGNAL_PROBE_MAX_PER_PROVIDER = '5';
    expect(getMaxProbesPerProvider()).toBe(5);

    let limitSeen = -1;
    const pass = (opts: { now?: number; jitter?: () => number; select?: (limit: number) => any[] } = {}) =>
      runModelProbePass({
        jitter: () => 0,
        select: (limit) => { limitSeen = limit; return opts.select ? opts.select(limit) : []; },
      });
    process.env.MODEL_PROBE_MAX_PER_PASS = '99999';
    await pass();
    expect(limitSeen).toBe(3);
    process.env.MODEL_PROBE_MAX_PER_PASS = '10000';
    await pass();
    expect(limitSeen).toBe(10_000);
    process.env.MODEL_PROBE_MAX_PER_PASS = '7';
    await pass();
    expect(limitSeen).toBe(7);

    const probe = vi.fn(async () => 'valid' as const);
    const now = Date.now() + 6 * 60_000;
    for (let i = 0; i < 5; i++) {
      setCooldown('probefake', `model-${i}`, 950_000 + i, 10 * 60_000, 'heuristic');
    }
    process.env.COOLDOWN_PROBE_MAX_PER_PASS = '99999';
    await runCooldownProbePass({ now, probe, jitter: () => 0 }); // seed first sightings
    const huge = await runCooldownProbePass({ now, probe, jitter: () => 0 });
    expect(huge.probedKeyIds).toHaveLength(3);

    resetCooldownProbeState();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    for (let i = 0; i < 5; i++) {
      setCooldown('probefake', `model-${i}`, 951_000 + i, 10 * 60_000, 'heuristic');
    }
    process.env.COOLDOWN_PROBE_MAX_PER_PASS = '2';
    await runCooldownProbePass({ now, probe, jitter: () => 0 }); // seed first sightings
    const custom = await runCooldownProbePass({ now, probe, jitter: () => 0 });
    expect(custom.probedKeyIds).toHaveLength(2);
  });

  it('MAX_CONCURRENT_REQUESTS_PER_KEY rejects absurd values and keeps legit values', () => {
    expect(getKeyConcurrencyLimit('groq')).toBeNull();
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '99999';
    expect(getKeyConcurrencyLimit('groq')).toBeNull();
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY = '10000';
    expect(getKeyConcurrencyLimit('groq')).toBe(10_000);
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '99999';
    expect(getKeyConcurrencyLimit('groq')).toBeNull();
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '3';
    expect(getKeyConcurrencyLimit('groq')).toBe(3);
    process.env.MAX_CONCURRENT_REQUESTS_PER_KEY_GROQ = '0';
    expect(getKeyConcurrencyLimit('groq')).toBeNull();
  });

  it('IDEMPOTENCY_TTL_MS rejects absurd values and keeps the ceiling, legit values, and 0', () => {
    expect(idempotencyTtlMs()).toBe(DAY_MS);
    process.env.IDEMPOTENCY_TTL_MS = String(YEAR_MS + 1);
    expect(idempotencyTtlMs()).toBe(DAY_MS);
    process.env.IDEMPOTENCY_TTL_MS = String(YEAR_MS);
    expect(idempotencyTtlMs()).toBe(YEAR_MS);
    process.env.IDEMPOTENCY_TTL_MS = '60000';
    expect(idempotencyTtlMs()).toBe(60_000);
    process.env.IDEMPOTENCY_TTL_MS = '0';
    expect(idempotencyTtlMs()).toBe(0);
  });

  it('MODELSCOPE_VALIDATE_CACHE_MS huge falls back to 24h and legit values still apply', async () => {
    const roster = {
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        object: 'list',
        data: [{ id: 'Qwen/Qwen3-235B-A22B-Instruct-2507', object: 'model' }],
      }),
    };
    const valid = {
      ok: true,
      status: 200,
      json: () => Promise.resolve({
        id: 'chatcmpl-1', object: 'chat.completion', created: 1,
        model: 'Qwen/Qwen3-235B-A22B-Instruct-2507',
        choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'length' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    };
    vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/models')) return roster as unknown as Response;
      return valid as unknown as Response;
    });
    let now = 1_000_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now);

    process.env.MODELSCOPE_VALIDATE_CACHE_MS = String(YEAR_MS * 1000);
    const hugeProvider = new ModelScopeProvider();
    await expect(hugeProvider.validateKey('huge-token')).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    now += DAY_MS + 1;
    await expect(hugeProvider.validateKey('huge-token')).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(4);

    vi.mocked(global.fetch).mockClear();
    now = 2_000_000;
    process.env.MODELSCOPE_VALIDATE_CACHE_MS = String(2 * DAY_MS);
    const customProvider = new ModelScopeProvider();
    await expect(customProvider.validateKey('custom-token')).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    now += DAY_MS + 1;
    await expect(customProvider.validateKey('custom-token')).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    now += DAY_MS + 1;
    await expect(customProvider.validateKey('custom-token')).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(4);
  });

  it('CLOUDFLARE_DAILY_NEURON_CAP rejects an absurd value and preserves legit values and 0', () => {
    expect(getCloudflareDailyNeuronCap()).toBe(DEFAULT_CLOUDFLARE_DAILY_NEURON_CAP);
    process.env.CLOUDFLARE_DAILY_NEURON_CAP = '999999';
    expect(getCloudflareDailyNeuronCap()).toBe(DEFAULT_CLOUDFLARE_DAILY_NEURON_CAP);
    process.env.CLOUDFLARE_DAILY_NEURON_CAP = '90000';
    expect(getCloudflareDailyNeuronCap()).toBe(DEFAULT_CLOUDFLARE_DAILY_NEURON_CAP);
    process.env.CLOUDFLARE_DAILY_NEURON_CAP = '50000';
    expect(getCloudflareDailyNeuronCap()).toBe(50_000);
    process.env.CLOUDFLARE_DAILY_NEURON_CAP = '20000';
    expect(getCloudflareDailyNeuronCap()).toBe(20_000);
    process.env.CLOUDFLARE_DAILY_NEURON_CAP = '0';
    expect(getCloudflareDailyNeuronCap()).toBeNull();
  });
});
