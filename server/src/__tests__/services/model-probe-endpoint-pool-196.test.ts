import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import {
  selectProbeCandidates,
  probeModel,
  runModelProbePass,
  resetModelProbeState,
} from '../../services/model-probe.js';
import type { ProbeCandidate } from '../../services/model-probe.js';

// #196: custom models are bound to one endpoint's credential pool, never to
// every custom key on the install; probes must pick a key from that endpoint
// and record quota under a model-aware pool key.

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  delete process.env.LIVE_SIGNAL_PROBE_DISABLED;
  delete process.env.LIVE_SIGNAL_PROBE_MAX_PER_PROVIDER;
  delete process.env.MODEL_PROBE_MAX_PER_PASS;
  resetModelProbeState();
  const db = getDb();
  for (const table of [
    'model_probe_status', 'provider_quota_observations', 'provider_quota_state',
    'model_egress', 'fallback_config', 'profile_models', 'api_keys', 'models',
  ]) {
    db.prepare(`DELETE FROM ${table}`).run();
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function addCustomKey(id: number, baseUrl: string, opts: { enabled?: number; status?: string } = {}): void {
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, 'custom', ?, '', '', '', ?, ?, ?)
  `).run(id, `key-${id}`, opts.status ?? 'healthy', opts.enabled ?? 1, baseUrl);
}

function addCustomModel(id: number, modelId: string, keyId: number | null, endpointScope: string): void {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, endpoint_scope, enabled, key_id)
    VALUES (?, 'custom', ?, ?, 0, 0, ?, 1, ?)
  `).run(id, modelId, modelId, endpointScope, keyId);
}

function addProviderKey(id: number, platform: string): void {
  const enc = encrypt(`sk-${platform}-test`);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1)
  `).run(id, platform, `${platform} key`, enc.encrypted, enc.iv, enc.authTag);
}

function addProviderModel(id: number, platform: string, modelId: string): void {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, enabled)
    VALUES (?, ?, ?, ?, 0, 0, 1)
  `).run(id, platform, modelId, modelId);
}

describe('custom endpoint pool probe candidates (#196)', () => {
  it('pairs a custom model only with keys from its own endpoint', () => {
    addCustomKey(1, 'https://relay-a.example/v1');
    addCustomKey(2, 'https://relay-b.example/v1');
    addCustomModel(1, 'model-a', 1, 'https://relay-a.example/v1');

    const picked = selectProbeCandidates(getDb(), 10);
    expect(picked.map(p => ({ modelId: p.modelId, keyId: p.keyId, endpointScope: p.endpointScope })))
      .toEqual([{ modelId: 'model-a', keyId: 1, endpointScope: 'https://relay-a.example/v1' }]);
  });

  it('keeps sibling keys sharing the bound key base_url in the pool', () => {
    addCustomKey(1, 'https://relay-a.example/v1');
    addCustomKey(2, 'https://relay-a.example/v1');
    addCustomKey(3, 'https://relay-b.example/v1');
    addCustomModel(1, 'model-a', 1, 'https://relay-a.example/v1');

    const picked = selectProbeCandidates(getDb(), 10);
    expect(picked.map(p => p.keyId).sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('keeps the legacy any-custom-key match for key_id-less custom rows', () => {
    addCustomKey(1, 'https://relay-a.example/v1');
    addCustomKey(2, 'https://relay-b.example/v1');
    addCustomModel(1, 'legacy-model', null, '');

    const picked = selectProbeCandidates(getDb(), 10);
    expect(picked.map(p => p.keyId).sort((a, b) => a - b)).toEqual([1, 2]);
  });

  it('caps custom candidates per endpoint bucket, not across all custom models', () => {
    addCustomKey(1, 'https://relay-a.example/v1');
    addCustomKey(2, 'https://relay-b.example/v1');
    addCustomModel(1, 'a-1', 1, 'https://relay-a.example/v1');
    addCustomModel(2, 'a-2', 1, 'https://relay-a.example/v1');
    addCustomModel(3, 'b-1', 2, 'https://relay-b.example/v1');
    addCustomModel(4, 'b-2', 2, 'https://relay-b.example/v1');

    const picked = selectProbeCandidates(getDb(), 10, Date.now(), { maxPerProvider: 1 });
    expect(picked).toHaveLength(2);
    expect(picked.filter(p => p.endpointScope === 'https://relay-a.example/v1')).toHaveLength(1);
    expect(picked.filter(p => p.endpointScope === 'https://relay-b.example/v1')).toHaveLength(1);
  });

  it('a probe pass writes rows only for the model endpoint key', async () => {
    addCustomKey(1, 'https://relay-a.example/v1');
    addCustomKey(2, 'https://relay-b.example/v1');
    addCustomModel(1, 'model-a', 1, 'https://relay-a.example/v1');

    const chat = vi.fn(async () => ({}));
    await runModelProbePass({ chat, jitter: () => 0 });
    const second = await runModelProbePass({ chat, jitter: () => 0 });

    expect(second.probed.map(p => p.keyId)).toEqual([1]);
    expect(chat).toHaveBeenCalledTimes(1);
    const rows = getDb().prepare('SELECT model_id, key_id FROM model_probe_status').all() as
      Array<{ model_id: string; key_id: number }>;
    expect(rows).toEqual([{ model_id: 'model-a', key_id: 1 }]);
  });
});

describe('probe quota observations use the model-aware pool key (#196)', () => {
  const okResponse = () => new Response(JSON.stringify({
    id: 'chatcmpl-probe',
    object: 'chat.completion',
    created: 1,
    model: 'probe-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
  }), {
    status: 200,
    headers: {
      'content-type': 'application/json',
      'x-ratelimit-limit-requests': '100',
      'x-ratelimit-remaining-requests': '75',
      'x-ratelimit-reset-requests': '1s',
    },
  });

  it('records an OpenRouter :free probe under the free pool', async () => {
    addProviderKey(10, 'openrouter');
    addProviderModel(10, 'openrouter', 'meta-llama/llama-3.1-8b-instruct:free');
    vi.spyOn(global, 'fetch').mockResolvedValue(okResponse());
    const candidate: ProbeCandidate = {
      keyId: 10, platform: 'openrouter', modelId: 'meta-llama/llama-3.1-8b-instruct:free',
      modelDbId: 10, endpointScope: '',
    };

    const outcome = await probeModel(candidate);
    expect(outcome.status).toBe('working');
    const pools = getDb().prepare(
      "SELECT DISTINCT quota_pool_key FROM provider_quota_observations WHERE platform = 'openrouter'",
    ).all() as Array<{ quota_pool_key: string }>;
    expect(pools).toEqual([{ quota_pool_key: 'openrouter::free' }]);
  });

  it('records a per-model platform probe under that model pool', async () => {
    addProviderKey(20, 'volcengine');
    addProviderModel(20, 'volcengine', 'doubao-seed-1-6');
    vi.spyOn(global, 'fetch').mockResolvedValue(okResponse());
    const candidate: ProbeCandidate = {
      keyId: 20, platform: 'volcengine', modelId: 'doubao-seed-1-6',
      modelDbId: 20, endpointScope: '',
    };

    const outcome = await probeModel(candidate);
    expect(outcome.status).toBe('working');
    const pools = getDb().prepare(
      "SELECT DISTINCT quota_pool_key FROM provider_quota_observations WHERE platform = 'volcengine'",
    ).all() as Array<{ quota_pool_key: string }>;
    expect(pools).toEqual([{ quota_pool_key: 'volcengine::doubao-seed-1-6' }]);
  });
});
