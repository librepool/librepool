import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { resolveProvider } from '../../providers/index.js';
import { inferQuotaPoolKey } from '../../services/provider-quota.js';
import { checkKeyHealth, pollKeyQuota } from '../../services/health.js';

function addKey(platform: string): { id: number; row: any } {
  const enc = encrypt(`sk-${platform}-test`);
  const res = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
    VALUES (?, ?, ?, ?, ?, 1, 'unknown')
  `).run(platform, `${platform} key`, enc.encrypted, enc.iv, enc.authTag);
  const id = Number(res.lastInsertRowid);
  const row = getDb().prepare('SELECT * FROM api_keys WHERE id = ?').get(id);
  return { id, row };
}

function addModel(platform: string, modelId: string): void {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, enabled)
    VALUES (?, ?, ?, 50, 50, 1)
  `).run(platform, modelId, modelId);
}

function quotaState(platform: string) {
  return getDb().prepare(
    'SELECT quota_pool_key, metric, source FROM provider_quota_state WHERE platform = ? ORDER BY metric, source',
  ).all(platform) as { quota_pool_key: string; metric: string; source: string }[];
}

function jsonResponse(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM provider_quota_state').run();
  db.prepare('DELETE FROM provider_quota_observations').run();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare('DELETE FROM fallback_config').run();
  db.prepare('DELETE FROM models').run();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('health quota observations use readable pools (#460)', () => {
  it('pollKeyQuota records the SiliconFlow credit balance in the same shared pool free-tier reads', async () => {
    addModel('siliconflow', 'Qwen/Qwen3-8B');
    const { id, row } = addKey('siliconflow');
    vi.spyOn(global, 'fetch').mockResolvedValue(jsonResponse({
      data: { balance: '7.5', totalBalance: '12.5' },
    }));

    const provider = resolveProvider('siliconflow')!;
    expect(await pollKeyQuota(id, row, provider)).toBe(true);

    const expectedPool = inferQuotaPoolKey('siliconflow', 'Qwen/Qwen3-8B');
    expect(quotaState('siliconflow')).toEqual([
      { quota_pool_key: expectedPool, metric: 'credits', source: 'quota_api' },
    ]);
  });

  it('checkKeyHealth records /models headers in the pool the platform models use', async () => {
    addModel('volcengine', 'doubao-seed-1-6');
    const { id } = addKey('volcengine');
    vi.spyOn(global, 'fetch').mockResolvedValue(jsonResponse(
      { data: [{ id: 'doubao-seed-1-6' }] },
      {
        'x-ratelimit-limit-requests': '100',
        'x-ratelimit-remaining-requests': '75',
        'x-ratelimit-reset-requests': '1s',
      },
    ));

    expect(await checkKeyHealth(id)).toBe('healthy');

    expect(quotaState('volcengine')).toEqual([
      { quota_pool_key: 'volcengine::doubao-seed-1-6', metric: 'requests', source: 'header' },
    ]);
  });

  it('checkKeyHealth records SiliconFlow /models headers in the shared account pool', async () => {
    addModel('siliconflow', 'Qwen/Qwen3-8B');
    const { id } = addKey('siliconflow');
    vi.spyOn(global, 'fetch').mockImplementation(async (input) => {
      if (String(input).includes('/user/info')) {
        return jsonResponse({ data: { balance: '7.5', totalBalance: '12.5' } });
      }
      return jsonResponse(
        { data: [{ id: 'Qwen/Qwen3-8B' }] },
        {
          'x-ratelimit-limit-requests': '100',
          'x-ratelimit-remaining-requests': '75',
          'x-ratelimit-reset-requests': '1s',
        },
      );
    });

    expect(await checkKeyHealth(id)).toBe('healthy');
    await new Promise(r => setImmediate(r));

    const expectedPool = inferQuotaPoolKey('siliconflow', 'Qwen/Qwen3-8B');
    expect(quotaState('siliconflow')).toEqual(expect.arrayContaining([
      { quota_pool_key: expectedPool, metric: 'requests', source: 'header' },
      { quota_pool_key: expectedPool, metric: 'credits', source: 'quota_api' },
    ]));
    expect(quotaState('siliconflow').every(row => row.quota_pool_key === expectedPool)).toBe(true);
  });
});
