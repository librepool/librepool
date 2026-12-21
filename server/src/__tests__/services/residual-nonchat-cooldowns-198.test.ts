import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { createApp } from '../../app.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { runRerank, RerankError } from '../../services/rerank.js';
import { clearAllCooldowns, setCooldown } from '../../services/ratelimit.js';
import { stubPublicDns } from '../helpers/dns.js';

// #198: non-chat routing surfaces must honour and write the shared
// (platform, model_id, key_id) cooldown state, and rerank must honor the
// provider account windows that chat/embeddings enforce.

const realFetch = globalThis.fetch;

function addKey(platform: string, label: string, secret: string, createdAt?: string): number {
  const { encrypted, iv, authTag } = encrypt(secret);
  const row = createdAt
    ? getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, created_at)
        VALUES (?, ?, ?, ?, ?, 'healthy', 1, ?)
      `).run(platform, label, encrypted, iv, authTag, createdAt)
    : getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, ?, ?, ?, ?, 'healthy', 1)
      `).run(platform, label, encrypted, iv, authTag);
  return Number(row.lastInsertRowid);
}

const okRerank = () => new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.9 }] }), { status: 200 });

function cooldownRow(platform: string, modelId: string, keyId: number) {
  return getDb().prepare(
    'SELECT platform, model_id, key_id, expires_at_ms FROM rate_limit_cooldowns WHERE platform = ? AND model_id = ? AND key_id = ?',
  ).get(platform, modelId, keyId) as { expires_at_ms: number } | undefined;
}

describe('rerank honors cooldowns and provider windows (#198)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    stubPublicDns();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    delete process.env.PROVIDER_MINUTE_REQUEST_CAP_COHERE;
    delete process.env.PROVIDER_DAILY_REQUEST_CAP_COHERE;
    vi.restoreAllMocks();
  });

  it('skips a cooled cohere key and serves from a healthy sibling', async () => {
    const cooled = addKey('cohere', 'cooled', 'key-cooled', '2026-01-01 00:00:00');
    addKey('cohere', 'healthy', 'key-healthy', '2026-01-01 00:00:01');
    setCooldown('cohere', 'rerank-v3.5', cooled, 60_000);

    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(okRerank());
    await expect(runRerank(undefined, 'q', ['a'])).resolves.toMatchObject({ platform: 'cohere' });
    expect(fetch).toHaveBeenCalledTimes(1);
    const headers = fetch.mock.calls[0][1]?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer key-healthy');
  });

  it('benches a key that answers 429 so the next request does not call upstream', async () => {
    const keyId = addKey('cohere', 'limited', 'key-limited');
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }))
      .mockResolvedValue(okRerank());

    await expect(runRerank(undefined, 'q', ['a'])).rejects.toBeInstanceOf(RerankError);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(cooldownRow('cohere', 'rerank-v3.5', keyId)).toBeDefined();

    await expect(runRerank(undefined, 'q', ['a'])).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('honors the provider minute cap across rerank calls', async () => {
    process.env.PROVIDER_MINUTE_REQUEST_CAP_COHERE = '1';
    addKey('cohere', 'limited', 'key-limited');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(okRerank());

    await expect(runRerank(undefined, 'q', ['a'])).resolves.toMatchObject({ platform: 'cohere' });
    expect(fetch).toHaveBeenCalledTimes(1);

    await expect(runRerank(undefined, 'q', ['a'])).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('honors the provider daily request cap across rerank calls', async () => {
    process.env.PROVIDER_DAILY_REQUEST_CAP_COHERE = '1';
    addKey('cohere', 'limited', 'key-limited');
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(okRerank());

    await expect(runRerank(undefined, 'q', ['a'])).resolves.toMatchObject({ platform: 'cohere' });
    expect(fetch).toHaveBeenCalledTimes(1);

    await expect(runRerank(undefined, 'q', ['a'])).rejects.toMatchObject({ status: 429 });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('specialist text honors cooldowns and benches failing keys (#198)', () => {
  const cat = {
    version: '2099.01.01',
    generatedAt: new Date().toISOString(),
    tier: 'live' as const,
    models: [],
    quirks: [],
  };

  async function setup(platform: 'cohere' | 'blaze', modelId: string) {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
    applyCatalog(getDb(), {
      ...cat,
      specialistTextModels: [{ platform, modelId, displayName: modelId, enabled: true, task: 'translation' }],
    });
    const app = createApp().listen(0, '127.0.0.1');
    await once(app, 'listening');
    const root = 'http://127.0.0.1:' + (app.address() as AddressInfo).port + '/v1/text/';
    const http = (path: string, data: unknown) => realFetch(root + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + getUnifiedApiKey(), 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    return { app, http };
  }

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('skips a cooled cohere translation key without calling upstream', async () => {
    const model = 'command-a-translate-08-2025';
    const { app, http } = await setup('cohere', model);
    const keyId = addKey('cohere', 'cooled', 'key-cooled');
    setCooldown('cohere', model, keyId, 60_000);
    const upstream = vi.fn(async () => okRerank());
    vi.stubGlobal('fetch', upstream);
    const body = { model, input: 'Hello', source_language: 'en', target_language: 'fr' };
    try {
      const res = await http('translate', body);
      expect(res.status).toBe(429);
      expect(upstream).not.toHaveBeenCalled();
    } finally {
      app.close();
      getDb().close();
    }
  });

  it('benches a cohere translation key on 429 and does not call upstream again', async () => {
    const model = 'command-a-translate-08-2025';
    const { app, http } = await setup('cohere', model);
    const keyId = addKey('cohere', 'limited', 'key-limited');
    const upstream = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }));
    vi.stubGlobal('fetch', upstream);
    const body = { model, input: 'Hello', source_language: 'en', target_language: 'fr' };
    try {
      const first = await http('translate', body);
      expect(first.status).toBe(429);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(cooldownRow('cohere', model, keyId)).toBeDefined();

      const second = await http('translate', body);
      expect(second.status).not.toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      app.close();
      getDb().close();
    }
  });

  it('benches a blaze translation key on 429 and does not call upstream again', async () => {
    const model = 'free/hunyuan-mt-7b';
    const { app, http } = await setup('blaze', model);
    const keyId = addKey('blaze', 'limited', 'key-limited');
    const upstream = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      new Response('slow down', { status: 429, headers: { 'retry-after': '30' } }));
    vi.stubGlobal('fetch', upstream);
    const body = { model, input: 'Hello', source_language: 'en', target_language: 'fr' };
    try {
      const first = await http('translate', body);
      expect(first.status).not.toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(cooldownRow('blaze', model, keyId)).toBeDefined();

      const second = await http('translate', body);
      expect(second.status).not.toBe(200);
      expect(upstream).toHaveBeenCalledTimes(1);
    } finally {
      app.close();
      getDb().close();
    }
  });
});
