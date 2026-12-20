import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';

// #355: /v1/providers grouped every rollup by platform alone, so all custom
// endpoints collapsed into one 'custom' entry with merged keys, status,
// cooldowns, errors and quota headroom.

async function getProviders(app: Express, unifiedKey: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}/v1/providers`, {
    headers: { Authorization: `Bearer ${unifiedKey}` },
  });
  const body = await res.json();
  server.close();
  return body as {
    providers: Array<Record<string, unknown> & { platform: string; status: string; keys: number }>;
    counts: Record<string, number>;
  };
}

function insertKey(
  platform: string,
  opts: { baseUrl?: string; status?: string } = {},
): number {
  const secret = encrypt(`${platform}-${Math.random()}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, last_health_error)
    VALUES (?, 'test', ?, ?, ?, ?, 1, ?, ?)
  `).run(
    platform, secret.encrypted, secret.iv, secret.authTag, opts.status ?? 'healthy', opts.baseUrl ?? null,
    opts.status === 'invalid' ? `bad key at ${opts.baseUrl ?? platform}` : null,
  ).lastInsertRowid);
}

function insertModel(platform: string, modelId: string, keyId: number, endpointScope = ''): void {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled, key_id, endpoint_scope)
    VALUES (?, ?, ?, 50, 50, 32000, 1, ?, ?)
  `).run(platform, modelId, modelId, keyId, endpointScope);
}

function cool(platform: string, modelId: string, keyId: number, expiresAtMs: number): void {
  getDb().prepare(`
    INSERT OR REPLACE INTO rate_limit_cooldowns (platform, model_id, key_id, expires_at_ms)
    VALUES (?, ?, ?, ?)
  `).run(platform, modelId, keyId, expiresAtMs);
}

describe('GET /v1/providers splits custom endpoints (#355)', () => {
  let app: Express;
  let unifiedKey = '';

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    initDb(':memory:');
    getDb().prepare('UPDATE models SET enabled = 0').run();
    clearAllCooldowns();
    unifiedKey = getUnifiedApiKey();
  });

  it('reports one entry per custom endpoint with its own status and keys', async () => {
    const dead = insertKey('custom', { baseUrl: 'https://dead.example/v1', status: 'invalid' });
    const live = insertKey('custom', { baseUrl: 'https://live.example/v1', status: 'healthy' });
    insertModel('custom', 'dead-model', dead, 'https://dead.example/v1');
    insertModel('custom', 'live-model', live, 'https://live.example/v1');
    insertKey('groq', { status: 'healthy' });

    const body = await getProviders(app, unifiedKey);
    const customs = body.providers.filter(p => p.platform === 'custom');
    expect(customs).toHaveLength(2);
    const deadEntry = customs.find(p => p.provider_id === 'custom:https://dead.example/v1');
    const liveEntry = customs.find(p => p.provider_id === 'custom:https://live.example/v1');
    expect(deadEntry).toMatchObject({ platform: 'custom', status: 'invalid', keys: 1 });
    expect(deadEntry!.last_error).toContain('https://dead.example/v1');
    expect(liveEntry).toMatchObject({ platform: 'custom', status: 'healthy', keys: 1 });
    expect(liveEntry!.last_error).toBeUndefined();
    expect(liveEntry!.resume_at).toBeUndefined();
    expect(body.counts).toMatchObject({ healthy: 2, invalid: 1 });

    const groq = body.providers.find(p => p.platform === 'groq')!;
    expect(groq).toMatchObject({ platform: 'groq', status: 'healthy', keys: 1 });
    expect(groq).not.toHaveProperty('provider_id');
  });

  it('keeps cooldown resume_at on the cooling endpoint only', async () => {
    const coolingKey = insertKey('custom', { baseUrl: 'https://cooling.example/v1' });
    const coolingModel = getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled, key_id, endpoint_scope)
      VALUES ('custom', 'cooling-model', 'cooling-model', 50, 50, 32000, 1, ?, 'https://cooling.example/v1')
    `).run(coolingKey).lastInsertRowid as number;
    const hotKey = insertKey('custom', { baseUrl: 'https://hot.example/v1' });
    insertModel('custom', 'hot-model', hotKey, 'https://hot.example/v1');
    const resume = Date.now() + 120_000;
    cool('custom', 'cooling-model', coolingKey, resume);
    void coolingModel;

    const body = await getProviders(app, unifiedKey);
    const customs = body.providers.filter(p => p.platform === 'custom');
    expect(customs).toHaveLength(2);
    const cooling = customs.find(p => p.provider_id === 'custom:https://cooling.example/v1')!;
    const hot = customs.find(p => p.provider_id === 'custom:https://hot.example/v1')!;
    expect(cooling).toMatchObject({ status: 'rate_limited', resume_at: new Date(resume).toISOString(), cooling_routes: 1 });
    expect(hot).toMatchObject({ status: 'healthy' });
    expect(hot.resume_at).toBeUndefined();
    expect(hot.cooling_routes).toBeUndefined();
  });
});
