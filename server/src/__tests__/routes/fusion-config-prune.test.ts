// #638: key deletion and catalog sync removed model rows without pruning the
// saved Fusion config, leaving stale panel/judge ids behind.
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { getDb, initDb, setSetting } from '../../db/index.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { getSavedFusionConfig, setSavedFusionConfig } from '../../services/fusion.js';
import { mintDashboardToken } from '../helpers/auth.js';

let app: Express;
let dashToken = '';

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        Authorization: `Bearer ${dashToken}`,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    server.close();
  }
}

describe('saved Fusion config pruning (#638)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    getDb().prepare('DELETE FROM api_keys').run();
    getDb().prepare("DELETE FROM models WHERE platform = 'custom'").run();
  });

  it('prunes deleted custom endpoint models from the saved Fusion config on key delete', async () => {
    const reg = await request('POST', '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:9301/v1',
      apiKey: 'fusion-prune-secret',
      model: 'custom-fusion-panel-model',
      displayName: 'Custom Fusion Panel Model',
    });
    expect(reg.status).toBe(201);
    const keyId = reg.body.keyId as number;
    const modelDbId = reg.body.modelDbId as number;

    // Save an explicit Fusion panel/judge naming the custom model.
    setSavedFusionConfig({
      mode: 'explicit',
      models: ['custom-fusion-panel-model'],
      judge: 'custom-fusion-panel-model',
      k: 1,
      strategy: 'synthesize',
      expose_panel: false,
    });
    expect(getSavedFusionConfig().models).toEqual(['custom-fusion-panel-model']);

    // Sanity: the saved config names a real row.
    expect(getDb().prepare('SELECT 1 FROM models WHERE id = ?').get(modelDbId)).toBeTruthy();

    const del = await request('DELETE', `/api/keys/${keyId}`);
    expect(del.status).toBe(200);
    expect(getDb().prepare('SELECT 1 FROM models WHERE id = ?').get(modelDbId)).toBeUndefined();

    const after = getSavedFusionConfig();
    expect(after.models).toEqual([]);
    expect(after.judge).toBeNull();
  });

  it('prunes models dropped by catalog apply from the saved Fusion config', () => {
    const model = (modelId: string) => ({
      platform: 'groq', modelId, displayName: modelId,
      intelligenceRank: 50, speedRank: 5, sizeLabel: 'Medium',
      limits: { rpm: null, rpd: null, tpm: null, tpd: null },
      monthlyTokenBudget: '', contextWindow: 8192,
      enabled: true, supportsVision: false, supportsTools: true,
    });
    const catalog = (modelIds: string[]) => ({
      version: '2099.02.01', generatedAt: new Date().toISOString(), tier: 'live' as const,
      models: modelIds.map(model), quirks: [],
    });

    applyCatalog(getDb(), catalog(['fusion-live-model', 'fusion-dropped-model']));
    setSavedFusionConfig({
      mode: 'explicit',
      models: ['fusion-live-model', 'fusion-dropped-model'],
      judge: 'fusion-dropped-model',
      k: 2,
      strategy: 'synthesize',
      expose_panel: false,
    });

    // A later catalog drops fusion-dropped-model.
    applyCatalog(getDb(), catalog(['fusion-live-model']));
    const after = getSavedFusionConfig();
    expect(after.models).toEqual(['fusion-live-model']);
    expect(after.judge).toBeNull();
    // cleanup the model + saved config for the shared DB
    getDb().prepare("DELETE FROM fallback_config WHERE model_db_id IN (SELECT id FROM models WHERE model_id LIKE 'fusion-%')").run();
    getDb().prepare("DELETE FROM models WHERE model_id LIKE 'fusion-%'").run();
    setSetting('fusion_config', '');
  });
});
