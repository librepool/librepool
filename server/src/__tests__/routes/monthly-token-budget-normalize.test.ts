import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { initDb, getDb } from '../../db/index.js';
import { modelsRouter } from '../../routes/models.js';
import { applyDeclarativeConfig } from '../../services/declarative-config.js';
import { parseBudget } from '../../lib/budget.js';

function createApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/models', modelsRouter);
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

describe('monthlyTokenBudget normalization on PATCH and declarative config (#327)', () => {
  let app: express.Express;
  let modelDbId: number;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    const row = getDb().prepare('SELECT id FROM models ORDER BY id LIMIT 1').get() as { id: number };
    modelDbId = row.id;
  });

  it('normalizes a plain digit PATCH budget and rejects non-budget text', async () => {
    const ok = await request(app, 'PATCH', `/api/models/${modelDbId}`, { monthlyTokenBudget: '30000000' });
    expect(ok.status).toBe(200);
    const row = getDb().prepare('SELECT monthly_token_budget FROM models WHERE id = ?').get(modelDbId) as { monthly_token_budget: string };
    expect(row.monthly_token_budget).toBe('30M');
    expect(parseBudget(row.monthly_token_budget)).toBe(30_000_000);

    const bad = await request(app, 'PATCH', `/api/models/${modelDbId}`, { monthlyTokenBudget: '40 RPM' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toMatch(/monthlyTokenBudget/);
    const unchanged = getDb().prepare('SELECT monthly_token_budget FROM models WHERE id = ?').get(modelDbId) as { monthly_token_budget: string };
    expect(unchanged.monthly_token_budget).toBe('30M');

    const cleared = await request(app, 'PATCH', `/api/models/${modelDbId}`, { monthlyTokenBudget: '' });
    expect(cleared.status).toBe(200);
    const empty = getDb().prepare('SELECT monthly_token_budget FROM models WHERE id = ?').get(modelDbId) as { monthly_token_budget: string };
    expect(empty.monthly_token_budget).toBe('');
  });

  it('normalizes declarative config model and custom-provider budgets and rejects invalid ones', () => {
    const target = getDb().prepare('SELECT platform, model_id FROM models WHERE platform = ? ORDER BY id LIMIT 1').get('groq') as { platform: string; model_id: string };
    applyDeclarativeConfig({
      customProviders: [{
        baseUrl: 'http://127.0.0.1:18099/v1',
        apiKey: 'local-budget-key',
        models: [{ model: 'decl-custom-budget', monthlyTokenBudget: '30000000' }],
      }],
      models: [{ platform: target.platform, modelId: target.model_id, monthlyTokenBudget: '30000000' }],
    });
    const custom = getDb().prepare("SELECT monthly_token_budget FROM models WHERE platform = 'custom' AND model_id = 'decl-custom-budget'").get() as { monthly_token_budget: string };
    expect(custom.monthly_token_budget).toBe('30M');
    const declared = getDb().prepare('SELECT monthly_token_budget FROM models WHERE platform = ? AND model_id = ?').get(target.platform, target.model_id) as { monthly_token_budget: string };
    expect(declared.monthly_token_budget).toBe('30M');

    expect(() => applyDeclarativeConfig({
      models: [{ platform: target.platform, modelId: target.model_id, monthlyTokenBudget: 'lots' }],
    })).toThrow(/invalid declarative config/);
    expect(() => applyDeclarativeConfig({
      customProviders: [{
        baseUrl: 'http://127.0.0.1:18100/v1',
        apiKey: 'local-budget-key-2',
        models: [{ model: 'decl-custom-bad', monthlyTokenBudget: '40 RPM' }],
      }],
    })).toThrow(/invalid declarative config/);
  });
});
