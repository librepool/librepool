import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  clearAllKeyHealthState,
  recordValidationRateLimited,
  markKeyHealthyFromRequest,
  checkKeyHealth,
  keyHealthStatePresenceForTests,
} from '../../services/health.js';
import {
  runModelProbePass,
  resetModelProbeState,
  hasModelProbeStateForTests,
} from '../../services/model-probe.js';
import {
  noteModelRetirementSignal,
  resetModelRetirementObservations,
  hasModelRetirementObservationForTests,
} from '../../services/model-retirement.js';

// #118 / T78: key-scoped health books, model-probe pacing and retirement
// observations must not outlive the key or model rows that created them.

const validateKey = vi.hoisted(() => vi.fn());

vi.mock('../../providers/index.js', async (importOriginal) => {
  const actual = await importOriginal() as any;
  return {
    ...actual,
    resolveProvider: (platform: string, baseUrl?: string | null) => {
      if (platform === 'mistral' || platform === 'custom') {
        return { name: 'fake', validateKey, supportsKeyValidation: true };
      }
      return actual.resolveProvider(platform, baseUrl);
    },
  };
});

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function insertKey(id: number, platform: string, opts: { baseUrl?: string } = {}): number {
  const enc = encrypt(`sk-${platform}-${id}`);
  getDb().prepare(`
    INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
    VALUES (?, ?, ?, ?, ?, ?, 'healthy', 1, ?)
  `).run(id, platform, `${platform}-${id}`, enc.encrypted, enc.iv, enc.authTag, opts.baseUrl ?? null);
  return id;
}

function insertModel(id: number, platform: string, modelId: string, opts: { keyId?: number | null; scope?: string; source?: string } = {}): number {
  getDb().prepare(`
    INSERT INTO models (id, platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, key_id, source, endpoint_scope)
    VALUES (?, ?, ?, ?, 50, 50, 'Small', 1, ?, ?, ?)
  `).run(id, platform, modelId, modelId, opts.keyId ?? null, opts.source ?? 'user', opts.scope ?? '');
  return id;
}

const PROBABLE_404 = Object.assign(
  new Error('API error 404: this model is no longer available'),
  { status: 404 },
);

async function scheduleProbe(platform: string, modelId: string, modelDbId: number, keyId: number, scope = ''): Promise<void> {
  await runModelProbePass({
    jitter: () => 0,
    select: () => [{ platform, modelId, modelDbId, keyId, endpointScope: scope }],
  });
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
});

beforeEach(() => {
  process.env.HEALTH_TRANSPORT_PARK_AFTER = '2';
  validateKey.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
  clearAllKeyHealthState();
  resetModelProbeState();
  resetModelRetirementObservations();
});

afterEach(() => {
  delete process.env.HEALTH_TRANSPORT_PARK_AFTER;
  vi.restoreAllMocks();
});

async function populateHealthState(id: number): Promise<void> {
  markKeyHealthyFromRequest(id);
  recordValidationRateLimited(id);
  validateKey.mockResolvedValue(false);
  await checkKeyHealth(id);
  validateKey.mockRejectedValue(new Error('getaddrinfo ENOTFOUND api.example'));
  await checkKeyHealth(id);
  expect(keyHealthStatePresenceForTests(id)).toEqual({
    failureCount: true,
    transportFailures: true,
    lastTransportErrorLog: true,
    validationRateLimitedAt: true,
    lastHealthyStampedAt: true,
  });
}

describe('DELETE /api/keys/:id prunes per-key registries (#118)', () => {
  it('drops health books and model-probe pacing for the key, leaving siblings', async () => {
    const doomed = insertKey(940001, 'mistral');
    const sibling = insertKey(940002, 'mistral');
    await populateHealthState(doomed);
    markKeyHealthyFromRequest(sibling);
    recordValidationRateLimited(sibling);

    await scheduleProbe('mistral', 'probe-doomed', 940010, doomed);
    await scheduleProbe('mistral', 'probe-sibling', 940011, sibling);
    expect(hasModelProbeStateForTests('mistral', 'probe-doomed', '', doomed)).toBe(true);
    expect(hasModelProbeStateForTests('mistral', 'probe-sibling', '', sibling)).toBe(true);

    expect((await request('DELETE', `/api/keys/${doomed}`)).status).toBe(200);

    expect(keyHealthStatePresenceForTests(doomed)).toEqual({
      failureCount: false,
      transportFailures: false,
      lastTransportErrorLog: false,
      validationRateLimitedAt: false,
      lastHealthyStampedAt: false,
    });
    expect(hasModelProbeStateForTests('mistral', 'probe-doomed', '', doomed)).toBe(false);
    expect(hasModelProbeStateForTests('mistral', 'probe-sibling', '', sibling)).toBe(true);
    expect(keyHealthStatePresenceForTests(sibling)).toMatchObject({
      validationRateLimitedAt: true,
      lastHealthyStampedAt: true,
    });
  });
});

describe('model deletion prunes model-scoped registries (#118)', () => {
  it('forgets probe pacing and retirement observations for the deleted model', async () => {
    const keyId = insertKey(940020, 'groq');
    const modelId = 'probe-118-model';
    const id = insertModel(940021, 'groq', modelId, { source: 'catalog' });

    await scheduleProbe('groq', modelId, id, keyId);
    expect(hasModelProbeStateForTests('groq', modelId, '', keyId)).toBe(true);
    noteModelRetirementSignal({ modelDbId: id, platform: 'groq', modelId }, PROBABLE_404, {});
    expect(hasModelRetirementObservationForTests('groq', modelId, '')).toBe(true);

    expect((await request('DELETE', `/api/models/${id}`)).status).toBe(200);

    expect(hasModelProbeStateForTests('groq', modelId, '', keyId)).toBe(false);
    expect(hasModelRetirementObservationForTests('groq', modelId, '')).toBe(false);
  });

  it('forgets registries when deleting a custom model and its unused endpoint key', async () => {
    const scope = 'http://127.0.0.1:11434/v1';
    const keyId = insertKey(940030, 'custom', { baseUrl: scope });
    const modelId = 'probe-custom-118';
    const id = insertModel(940031, 'custom', modelId, { keyId, scope });

    await populateHealthState(keyId);
    await scheduleProbe('custom', modelId, id, keyId, scope);
    expect(hasModelProbeStateForTests('custom', modelId, scope, keyId)).toBe(true);

    expect((await request('DELETE', `/api/models/custom/${id}`)).status).toBe(200);

    expect(getDb().prepare('SELECT 1 FROM api_keys WHERE id = ?').get(keyId)).toBeUndefined();
    expect(keyHealthStatePresenceForTests(keyId)).toEqual({
      failureCount: false,
      transportFailures: false,
      lastTransportErrorLog: false,
      validationRateLimitedAt: false,
      lastHealthyStampedAt: false,
    });
    expect(hasModelProbeStateForTests('custom', modelId, scope, keyId)).toBe(false);
  });
});
