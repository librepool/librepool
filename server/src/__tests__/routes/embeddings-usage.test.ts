import { beforeEach, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { encrypt } from '../../lib/crypto.js';

// GET /api/embeddings/usage backs the month-to-date card on the Embeddings tab.
// The response gained `platform`, `quotaLabel` and the two totals; the three
// original per-family fields are load-bearing for the family rows and must keep
// their shape. There is deliberately no budget field — embedding_models carries
// only a free-text quota_label, so a percentage would have to be invented.

let dashToken = '';

async function get(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {},
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function seedFamily(family: string, platform: string, modelId: string, priority: number, quota: string, enabled = 1) {
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label)
    VALUES (?, ?, ?, ?, 1024, ?, ?, ?)
  `).run(family, platform, modelId, modelId, priority, enabled, quota);
}

describe('GET /api/embeddings/usage', () => {
  let app: Express;

  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    getDb().prepare('DELETE FROM embedding_models').run();
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('keeps the original per-family fields', async () => {
    seedFamily('bge-m3', 'cloudflare', '@cf/baai/bge-m3', 1, '10K neurons/day (shared)');

    const { status, body } = await get(app, '/api/embeddings/usage');
    expect(status).toBe(200);
    expect(body.families[0]).toMatchObject({
      family: 'bge-m3',
      requestsToday: 0,
      tokensMonth: 0,
    });
  });

  it('reports the highest-priority enabled provider for the legend', async () => {
    // Priority 2 is seeded first on purpose: order must come from priority.
    seedFamily('bge-m3', 'huggingface', 'BAAI/bge-m3', 2, '$0.10/mo credits');
    seedFamily('bge-m3', 'cloudflare', '@cf/baai/bge-m3', 1, '10K neurons/day (shared)');

    const { body } = await get(app, '/api/embeddings/usage');
    const f = body.families.find((x: any) => x.family === 'bge-m3');
    expect(f.platform).toBe('cloudflare');
    expect(f.quotaLabel).toBe('10K neurons/day (shared)');
  });

  it('sums tokens this month and totals across families', async () => {
    seedFamily('bge-m3', 'cloudflare', '@cf/baai/bge-m3', 1, '10K neurons/day (shared)');
    seedFamily('embed-v4.0', 'cohere', 'embed-v4.0', 1, '1K calls/mo');
    getDb().prepare(`
      INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, created_at, request_type)
      VALUES ('cloudflare', '@cf/baai/bge-m3', 'success', 120, 0, 10, datetime('now'), 'embedding'),
             ('cloudflare', '@cf/baai/bge-m3', 'success', 80, 0, 10, datetime('now'), 'embedding'),
             ('cohere', 'embed-v4.0', 'success', 50, 0, 10, datetime('now'), 'embedding')
    `).run();

    const { body } = await get(app, '/api/embeddings/usage');
    expect(body.totalTokensMonth).toBe(250);
    expect(body.totalRequestsToday).toBe(3);
    expect(body.totalTokensMonth).toBe(
      body.families.reduce((s: number, f: any) => s + f.tokensMonth, 0),
    );
  });

  it('ignores chat traffic on the same platform and model id', async () => {
    seedFamily('bge-m3', 'cloudflare', '@cf/baai/bge-m3', 1, '10K neurons/day (shared)');
    getDb().prepare(`
      INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, created_at, request_type)
      VALUES ('cloudflare', '@cf/baai/bge-m3', 'success', 999, 0, 10, datetime('now'), 'chat')
    `).run();

    const { body } = await get(app, '/api/embeddings/usage');
    expect(body.totalTokensMonth).toBe(0);
  });

  // #619 + #155: a custom embedding row counts only requests served through
  // its own endpoint, and two endpoints sharing a model id each keep their row.
  it('counts only requests served through the row endpoint key (#619)', async () => {
    const addKey = (baseUrl: string) => {
      const { encrypted, iv, authTag } = encrypt(`key-for-${baseUrl}`);
      return Number(getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
        VALUES ('custom', 'relay', ?, ?, ?, 'healthy', 1, ?)
      `).run(encrypted, iv, authTag, baseUrl).lastInsertRowid);
    };
    const keyA = addKey('https://a.example/v1');
    const keyB = addKey('https://b.example/v1');
    // The single custom row is bound to endpoint B's key.
    getDb().prepare(`
      INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id, endpoint_scope)
      VALUES ('same-embed', 'custom', 'same-embed', 'same-embed', 1024, 1, 1, '', ?, 'https://b.example/v1')
    `).run(keyB);
    const addRequest = (keyId: number, tokens: number) => getDb().prepare(`
      INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, created_at, request_type, key_id)
      VALUES ('custom', 'same-embed', 'success', ?, 0, 10, datetime('now'), 'embedding', ?)
    `).run(tokens, keyId);
    addRequest(keyA, 30);
    addRequest(keyB, 70);

    const { status, body } = await get(app, '/api/embeddings/usage');
    expect(status).toBe(200);
    expect(body.families).toHaveLength(1);
    expect(body.families[0]).toMatchObject({ family: 'same-embed', requestsToday: 1, tokensMonth: 70 });
    expect(body.totalTokensMonth).toBe(70);
    expect(body.totalRequestsToday).toBe(1);
  });

  it('joins each custom embedding row to its own endpoint when two share a model id (#155)', async () => {
    const addKey = (baseUrl: string) => {
      const { encrypted, iv, authTag } = encrypt(`key-for-${baseUrl}`);
      return Number(getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
        VALUES ('custom', 'relay', ?, ?, ?, 'healthy', 1, ?)
      `).run(encrypted, iv, authTag, baseUrl).lastInsertRowid);
    };
    const keyA = addKey('https://a.example/v1');
    const keyB = addKey('https://b.example/v1');
    const insertRow = getDb().prepare(`
      INSERT INTO embedding_models
        (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id, endpoint_scope)
      VALUES ('shared-family', 'custom', 'same-embed', ?, 1024, ?, 1, '', ?, ?)
    `);
    insertRow.run('same-embed A', 1, keyA, 'https://a.example/v1');
    insertRow.run('same-embed B', 2, keyB, 'https://b.example/v1');
    const addRequest = (keyId: number, tokens: number) => getDb().prepare(`
      INSERT INTO requests (platform, model_id, status, input_tokens, output_tokens, latency_ms, created_at, request_type, key_id)
      VALUES ('custom', 'same-embed', 'success', ?, 0, 10, datetime('now'), 'embedding', ?)
    `).run(tokens, keyId);
    addRequest(keyA, 30);
    addRequest(keyB, 70);

    const { status, body } = await get(app, '/api/embeddings/usage');
    expect(status).toBe(200);
    expect(body.families).toHaveLength(1);
    expect(body.families[0]).toMatchObject({ family: 'shared-family', requestsToday: 2, tokensMonth: 100 });
    expect(body.totalTokensMonth).toBe(100);
    expect(body.totalRequestsToday).toBe(2);
  });

  it('exposes no budget field — quota labels are not token budgets', async () => {
    seedFamily('bge-m3', 'cloudflare', '@cf/baai/bge-m3', 1, '10K neurons/day (shared)');

    const { body } = await get(app, '/api/embeddings/usage');
    expect(body).not.toHaveProperty('totalBudget');
    for (const f of body.families) expect(f).not.toHaveProperty('budget');
  });
});
