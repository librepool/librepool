// #228: model_monthly_usage was keyed by (platform, model_id, month), so two
// custom endpoints serving the same model id shared one usage row.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { initDb, getDb } from '../../db/index.js';
import { keysRouter } from '../../routes/keys.js';
import { modelsRouter } from '../../routes/models.js';
import { fallbackRouter } from '../../routes/fallback.js';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/keys', keysRouter);
  app.use('/api/models', modelsRouter);
  app.use('/api/fallback', fallbackRouter);
  return app;
}

async function request(app: express.Express, method: string, path: string, body?: unknown) {
  const server = createServer(app);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const json = await res.json().catch(() => null);
    return { status: res.status, body: json };
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

function logChat(keyId: number, modelDbId: number, inputTokens: number, outputTokens: number): void {
  getDb().prepare(`
    INSERT INTO requests (platform, model_id, key_id, status, input_tokens, output_tokens, latency_ms, request_type, model_db_id)
    VALUES ('custom', 'shared-custom-model', ?, 'success', ?, ?, 10, 'chat', ?)
  `).run(keyId, inputTokens, outputTokens, modelDbId);
}

describe('token-usage keeps custom endpoint usage separate (#228)', () => {
  let app: express.Express;

  beforeEach(() => {
    process.env.ALLOW_PRIVATE_CUSTOM_URLS = 'true';
    initDb(':memory:');
    app = createApp();
  });

  afterEach(() => {
    delete process.env.ALLOW_PRIVATE_CUSTOM_URLS;
  });

  it('attributes usage per endpoint even when two custom endpoints share a model id', async () => {
    const ep1 = await request(app, 'POST', '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:18100/v1',
      models: ['shared-custom-model'],
      apiKey: 'sk-scope-ep1',
      monthlyTokenBudget: '~1M',
    });
    expect(ep1.status).toBe(201);
    const ep2 = await request(app, 'POST', '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:18101/v1',
      models: ['shared-custom-model'],
      apiKey: 'sk-scope-ep2',
      monthlyTokenBudget: '~1M',
    });
    expect(ep2.status).toBe(201);

    const ep1ModelId = ep1.body.models[0].modelDbId as number;
    const ep2ModelId = ep2.body.models[0].modelDbId as number;
    expect(ep1ModelId).not.toBe(ep2ModelId);

    logChat(ep1.body.keyId, ep1ModelId, 100, 20);
    logChat(ep2.body.keyId, ep2ModelId, 40, 10);

    const usage = await request(app, 'GET', '/api/fallback/token-usage');
    expect(usage.status).toBe(200);
    const row1 = usage.body.models.find((m: any) => m.modelDbId === ep1ModelId);
    const row2 = usage.body.models.find((m: any) => m.modelDbId === ep2ModelId);
    expect(row1?.used).toBe(120);
    expect(row2?.used).toBe(50);
    expect(usage.body.totalUsed).toBe(170);
    expect(usage.body.cappedUsed).toBe(170);
  });
});
