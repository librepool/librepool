import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns, recordRequest, setCooldown } from '../../services/ratelimit.js';

async function readyz(app: Express) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}/readyz`);
  const body = await res.json();
  server.close();
  return { status: res.status, body };
}

function insertKey(
  platform: string,
  opts: {
    enabled?: number;
    status?: string;
    scope?: string[];
    baseUrl?: string;
    monthlyRequestCap?: number;
    monthlyTokenCap?: number;
  } = {},
): number {
  const secret = encrypt(`${platform}-test-key-${opts.baseUrl ?? ''}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, base_url, encrypted_key, iv, auth_tag, status, enabled, model_scope_json,
                          monthly_request_cap, monthly_token_cap)
    VALUES (?, 'test', ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform, opts.baseUrl ?? null, secret.encrypted, secret.iv, secret.authTag, opts.status ?? 'healthy', opts.enabled ?? 1,
    opts.scope ? JSON.stringify(opts.scope) : null,
    opts.monthlyRequestCap ?? 0, opts.monthlyTokenCap ?? 0,
  ).lastInsertRowid);
}

function insertModel(
  platform: string,
  modelId: string,
  opts: {
    enabled?: number;
    rpm?: number;
    rpd?: number;
    tpm?: number;
    tpd?: number;
    endpointScope?: string;
  } = {},
): void {
  getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, context_window, enabled,
                        rpm_limit, rpd_limit, tpm_limit, tpd_limit, endpoint_scope)
    VALUES (?, ?, ?, 50, 50, 32000, ?, ?, ?, ?, ?, ?)
  `).run(
    platform, modelId, modelId, opts.enabled ?? 1,
    opts.rpm ?? null, opts.rpd ?? null, opts.tpm ?? null, opts.tpd ?? null,
    opts.endpointScope ?? '',
  );
}

describe('GET /readyz reflects router serviceability (#254)', () => {
  let app: Express;
  const previousEncryptionKey = process.env.ENCRYPTION_KEY;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  afterAll(() => {
    if (previousEncryptionKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = previousEncryptionKey;
  });

  beforeEach(() => {
    // Fresh DB per case with the seeded catalog disabled, so only the routes
    // each case creates can serve.
    initDb(':memory:');
    getDb().prepare('UPDATE models SET enabled = 0').run();
    clearAllCooldowns();
  });

  it('is ready and counts only platforms with a currently usable model key', async () => {
    insertKey('groq');
    insertModel('groq', 'model-a');
    insertKey('cerebras');
    insertModel('cerebras', 'model-b');
    const mistralKey = insertKey('mistral');
    insertModel('mistral', 'model-c');
    setCooldown('mistral', 'model-c', mistralKey, 60_000, 'heuristic');

    const { status, body } = await readyz(app);
    expect(status).toBe(200);
    expect(body).toEqual({ status: 'ok', ready_upstreams: 2 });
  });

  it('returns 503 all_upstreams_rate_limited when the only healthy key has its only model cooling down', async () => {
    const keyId = insertKey('groq');
    insertModel('groq', 'model-a');
    setCooldown('groq', 'model-a', keyId, 60_000, 'heuristic');

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_rate_limited' });
  });

  it('returns 503 all_upstreams_rate_limited when every model spent its rpm window', async () => {
    const keyId = insertKey('groq');
    insertModel('groq', 'model-a', { rpm: 1 });
    recordRequest('groq', 'model-a', keyId);

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_rate_limited' });
  });

  it('returns 503 all_upstreams_rate_limited when every key spent its monthly cap', async () => {
    const keyId = insertKey('groq', { monthlyRequestCap: 1 });
    insertModel('groq', 'model-a');
    getDb().prepare(
      'INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 10)',
    ).run(keyId, new Date().toISOString().slice(0, 7));

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_rate_limited' });
  });

  it('returns 503 all_upstreams_rate_limited when the only serving model is scoped out by its healthy key', async () => {
    insertKey('groq', { scope: ['some-other-model'] });
    insertModel('groq', 'model-a');

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_unhealthy' });
  });

  it('does not call the model rate-limited when no key permits both its scope and endpoint', async () => {
    const endpointA = 'https://a.example/v1';
    const endpointB = 'https://b.example/v1';
    // Endpoint A's key is scoped away from this model, while an unscoped key on
    // endpoint B has spent its rpm window. Neither key can serve this model on
    // its own endpoint, so the reason is unhealthy, not rate-limited.
    insertKey('custom', { baseUrl: endpointA, scope: ['some-other-model'] });
    const keyB = insertKey('custom', { baseUrl: endpointB });
    insertModel('custom', 'model-a', { endpointScope: endpointA, rpm: 1 });
    recordRequest('custom', 'model-a', keyB);

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_unhealthy' });
  });

  it('returns all_upstreams_rate_limited when a key permitting the custom model endpoint is throttled', async () => {
    const endpoint = 'https://relay.example/v1';
    const keyId = insertKey('custom', { baseUrl: endpoint });
    insertModel('custom', 'model-a', { endpointScope: endpoint, rpm: 1 });
    recordRequest('custom', 'model-a', keyId);

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_rate_limited' });
  });

  it('keeps 503 no_upstreams_configured when the only key is disabled', async () => {
    insertKey('groq', { enabled: 0 });
    insertModel('groq', 'model-a');

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'no_upstreams_configured' });
  });

  it('keeps 503 no_upstreams_configured when no keys exist', async () => {
    insertModel('groq', 'model-a');

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'no_upstreams_configured' });
  });

  it('returns 503 all_upstreams_unhealthy when every enabled key is invalid', async () => {
    insertKey('groq', { status: 'invalid' });
    insertModel('groq', 'model-a');

    const { status, body } = await readyz(app);
    expect(status).toBe(503);
    expect(body).toEqual({ status: 'unavailable', reason: 'all_upstreams_unhealthy' });
  });
});
