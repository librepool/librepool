import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { isLocalEndpointKey, getCooldownDecisionForLimit, LOCAL_ENDPOINT_COOLDOWN_MS, resetKeyLocalityCache } from '../../services/ratelimit.js';
import { markKeyHealthyFromRequest, clearLastHealthyStampState } from '../../services/health.js';
import { cloudflareNeuronsAvailable, resetCloudflareNeuronMeter } from '../../services/cloudflare-neurons.js';
import { reserveMonthlyCalls } from '../../services/specialist-allowance.js';

// #193: five residual process-lifetime registries keyed by deleted keys/models/
// accounts. Each test records runtime state, deletes (or updates) the owning
// row, and asserts the stale entry is gone / the verdict recomputes.

let dashToken = '';
let app: Express;

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function insertKey(id: number, platform: string, key: string, opts: { baseUrl?: string } = {}): number {
  const enc = encrypt(key);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1, ?)
  `).run(id, platform, `${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, opts.baseUrl ?? null);
  return id;
}

function insertModel(id: number, platform = 'cloudinary', modelId = `registry-test-${id}`) {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
    VALUES (?, ?, ?, ?, 50, 50, 'Small', 1)
  `).run(id, platform, modelId, modelId);
}

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
});

beforeEach(() => {
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare("DELETE FROM models WHERE id >= 900000 OR model_id LIKE 'registry-test-%'").run();
  db.prepare("DELETE FROM settings WHERE key LIKE 'nyckel_usage_%' OR key LIKE 'cloudinary_usage_%'").run();
  resetKeyLocalityCache();
  clearLastHealthyStampState();
  resetCloudflareNeuronMeter();
  vi.restoreAllMocks();
});

afterEach(() => {
  delete process.env.CLOUDFLARE_NEURON_ANALYTICS;
  delete process.env.CLOUDFLARE_DAILY_NEURON_CAP;
  vi.restoreAllMocks();
});

describe('keyLocality (#193)', () => {
  it('recomputes the verdict after a key base_url edit through the update path', async () => {
    const id = 900001;
    insertKey(id, 'custom', 'no-key', { baseUrl: 'https://remote.example/v1' });
    expect(isLocalEndpointKey(id)).toBe(false);

    getDb().prepare("UPDATE api_keys SET base_url = 'http://127.0.0.1:11434/v1' WHERE id = ?").run(id);
    expect((await request('PATCH', `/api/keys/${id}`, { label: 'renamed' })).status).toBe(200);

    expect(isLocalEndpointKey(id)).toBe(true);
    expect(getCooldownDecisionForLimit('custom', 'm', id, { rpd: null, tpd: null }, 60_000).durationMs)
      .toBe(LOCAL_ENDPOINT_COOLDOWN_MS);
  });

  it('drops the cached verdict when a key is deleted', async () => {
    const id = 900002;
    insertKey(id, 'custom', 'no-key', { baseUrl: 'http://127.0.0.1:11434/v1' });
    expect(isLocalEndpointKey(id)).toBe(true);

    expect((await request('DELETE', `/api/keys/${id}`)).status).toBe(200);
    insertKey(id, 'groq', 'gsk_test');

    // Reused id now names a built-in platform (base_url NULL => non-local).
    expect(isLocalEndpointKey(id)).toBe(false);
  });
});

describe('lastHealthyStampedAt (#193)', () => {
  it('forgets the throttle stamp when a key is deleted', async () => {
    const id = 900010;
    insertKey(id, 'groq', 'gsk_test');
    markKeyHealthyFromRequest(id);
    getDb().prepare('UPDATE api_keys SET last_healthy_at = NULL WHERE id = ?').run(id);

    expect((await request('DELETE', `/api/keys/${id}`)).status).toBe(200);
    insertKey(id, 'groq', 'gsk_test_new');

    // Within the 60s throttle window a fresh row with the same id must stamp
    // again; only the forgotten entry allows the write.
    markKeyHealthyFromRequest(id);
    const row = getDb().prepare('SELECT last_healthy_at FROM api_keys WHERE id = ?').get(id) as { last_healthy_at: string | null };
    expect(row.last_healthy_at).not.toBeNull();
  });
});

describe('cloudflare remoteNextCheck (#193)', () => {
  it('forgets the account check timer when its key is deleted', async () => {
    const id = 900020;
    insertKey(id, 'cloudflare', 'acct-one:token-one');
    const fetchMock = vi.spyOn(global, 'fetch').mockImplementation(async () => Response.json({
      data: { viewer: { accounts: [{ aiInferenceAdaptiveGroups: [{ sum: { totalNeurons: 5 } }] }] } },
    }));

    cloudflareNeuronsAvailable('acct-one:token-one', Date.now());
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    expect((await request('DELETE', `/api/keys/${id}`)).status).toBe(200);
    insertKey(900021, 'cloudflare', 'acct-one:token-two');

    cloudflareNeuronsAvailable('acct-one:token-two', Date.now());
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('modelTestCooldowns (#193)', () => {
  it('forgets a model test cooldown when the model is deleted and the id reused', async () => {
    const id = 900030;
    insertModel(id);
    const first = await request('POST', `/api/models/${id}/test`);
    expect(first.status).toBe(200);
    expect((await request('POST', `/api/models/${id}/test`)).status).toBe(429);

    expect((await request('DELETE', `/api/models/${id}`)).status).toBe(200);
    insertModel(id);

    expect((await request('POST', `/api/models/${id}/test`)).status).toBe(200);
  });

  it('keeps a live cooldown when an unrelated model is deleted', async () => {
    const live = 900031;
    const other = 900032;
    insertModel(live);
    insertModel(other);
    expect((await request('POST', `/api/models/${live}/test`)).status).toBe(200);
    expect((await request('POST', `/api/models/${other}/test`)).status).toBe(200);

    expect((await request('DELETE', `/api/models/${other}`)).status).toBe(200);
    expect((await request('POST', `/api/models/${live}/test`)).status).toBe(429);
  });
});

describe('specialist allowance settings rows (#193)', () => {
  it('deletes the provider usage row when its owning key is deleted', async () => {
    const id = 900040;
    insertKey(id, 'nyckel', 'client-one:secret:abc123');
    expect(reserveMonthlyCalls('nyckel', 'client-one', 1)).toBe(true);
    const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'nyckel_usage_%'").get() as { n: number }).n;
    expect(count()).toBe(1);

    expect((await request('DELETE', `/api/keys/${id}`)).status).toBe(200);
    expect(count()).toBe(0);
  });

  it('keeps the usage row while a sibling key of the same account remains', async () => {
    insertKey(900041, 'nyckel', 'client-two:secret:abc123');
    insertKey(900042, 'nyckel', 'client-two:secret:def456');
    expect(reserveMonthlyCalls('nyckel', 'client-two', 1)).toBe(true);

    expect((await request('DELETE', `/api/keys/900041`)).status).toBe(200);
    const count = () => (getDb().prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'nyckel_usage_%'").get() as { n: number }).n;
    expect(count()).toBe(1);
  });
});
