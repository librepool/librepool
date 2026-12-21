import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { requireAuth } from '../../middleware/requireAuth.js';
import { getProvider } from '../../providers/index.js';
import { healthRouter } from '../../routes/health.js';
import {
  resetModelProbeState,
  startModelProbe,
  stopModelProbe,
} from '../../services/model-probe.js';
import { mintDashboardToken } from '../helpers/auth.js';

describe('POST /api/health/probe-models joins an in-flight scheduled pass (#173)', () => {
  let server: Server;
  let url: string;
  let token: string;
  let keyId: number;

  beforeAll(async () => {
    vi.stubEnv('ENCRYPTION_KEY', '0'.repeat(64));
    initDb(':memory:');
    token = mintDashboardToken();
    const app = express();
    app.use(express.json());
    app.use('/api/health', requireAuth, healthRouter);
    server = app.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve()));
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    resetModelProbeState();
    const db = getDb();
    db.prepare('DELETE FROM model_probe_status').run();
    db.prepare('DELETE FROM fallback_config').run();
    db.prepare('DELETE FROM profile_models').run();
    db.prepare('DELETE FROM models').run();
    db.prepare('DELETE FROM api_keys').run();
    const enc = encrypt('groq-secret');
    const row = db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status)
      VALUES ('groq', 'probe-key', ?, ?, ?, 1, 'healthy')
    `).run(enc.encrypted, enc.iv, enc.authTag);
    keyId = Number(row.lastInsertRowid);
    db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, endpoint_scope, enabled)
      VALUES ('groq', 'probe-model', 'Probe Model', 0, 0, '', 1)
    `).run();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    stopModelProbe();
    delete process.env.MODEL_PROBE_ENABLED;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    resetModelProbeState();
  });

  it('the manual route waits for and returns the blocked pass without probing twice', async () => {
    process.env.MODEL_PROBE_ENABLED = '1';
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let tick: (() => Promise<void>) | undefined;
    const scheduler = {
      every: vi.fn((_ms: number, fn: () => Promise<void>) => {
        tick = fn;
        return () => undefined;
      }),
    };
    startModelProbe(scheduler as any);
    expect(tick).toBeTypeOf('function');

    // First scheduled pass only records the first sighting (with jitter 0).
    await tick!();

    let started!: () => void;
    const probeStarted = new Promise<void>(resolve => { started = resolve; });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const chat = vi.spyOn(getProvider('groq')!, 'chatCompletion').mockImplementation(async () => {
      started();
      await gate;
      return {} as any;
    });

    // Second scheduled pass actually probes and blocks in chatCompletion.
    const scheduledPass = tick!();
    await probeStarted;
    expect(chat).toHaveBeenCalledTimes(1);

    const resPromise = fetch(`${url}/api/health/probe-models`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    let res: Response | null = null;
    try {
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(chat).toHaveBeenCalledTimes(1);
    } finally {
      release();
      [res] = await Promise.all([resPromise, scheduledPass]);
    }
    expect(res.status).toBe(200);
    const body = await res.json() as {
      probed: Array<{ platform: string; modelId: string; keyId: number; endpointScope: string }>;
      outcomes: Array<{ platform: string; modelId: string; keyId: number; status: string }>;
    };
    expect(chat).toHaveBeenCalledTimes(1);
    expect(body.probed).toEqual([{
      platform: 'groq',
      modelId: 'probe-model',
      keyId,
      endpointScope: '',
    }]);
    expect(body.outcomes).toHaveLength(1);
    expect(body.outcomes[0]).toMatchObject({
      platform: 'groq',
      modelId: 'probe-model',
      keyId,
      status: 'working',
    });
  });
});
