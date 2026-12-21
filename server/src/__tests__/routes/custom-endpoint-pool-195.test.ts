import { describe, it, expect, beforeEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { seedSearchEngines } from '../helpers/search-engines.js';
import { getModelById } from '../../services/router.js';
import { searchAvailable, searchStatus, listSearchEngines } from '../../services/search.js';
import { decisionsAvailable, listDecisionModels } from '../../services/decision.js';

// #195: a custom endpoint is a credential pool — every key sharing the model's
// bound key's base_url can serve it (customEndpointKeyIds / reserveProviderCredential).
// Listings, readiness gates and dashboard key counts must all use that pool
// rather than only models.key_id or every custom key on the install.

let app: Express;
let dashToken = '';

async function request(
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const address = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${address.port}${path}`, {
    method,
    headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON */ }
  return { status: res.status, body: json, raw };
}

const dash = () => ({ Authorization: `Bearer ${dashToken}` });
const api = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}` });

function insertKey(
  platform: string,
  opts: {
    baseUrl?: string; enabled?: number; status?: string; scope?: string[];
  } = {},
): number {
  const enc = encrypt(`${platform}-${Math.random()}`);
  return Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, model_scope_json)
    VALUES (?, 'test', ?, ?, ?, ?, ?, ?, ?)
  `).run(
    platform, enc.encrypted, enc.iv, enc.authTag,
    opts.status ?? 'healthy', opts.enabled ?? 1, opts.baseUrl ?? null,
    opts.scope ? JSON.stringify(opts.scope) : null,
  ).lastInsertRowid);
}

function insertModel(platform: string, modelId: string, keyId: number | null = null): number {
  return Number(getDb().prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
                        context_window, enabled, key_id)
    VALUES (?, ?, ?, 50, 50, 'Medium', 128000, 1, ?)
  `).run(platform, modelId, modelId, keyId).lastInsertRowid);
}

function insertMediaModel(
  platform: string,
  modelId: string,
  modality: string,
  keyId: number | null = null,
): number {
  return Number(getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
    VALUES (?, ?, ?, ?, 1, 1, '', ?)
  `).run(platform, modelId, modelId, modality, keyId).lastInsertRowid);
}

function insertEmbeddingModel(modelId: string, keyId: number | null): void {
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES ('pool-family', 'custom', ?, ?, 2, 1, 1, '', ?)
  `).run(modelId, modelId, keyId);
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  process.env.UNIFY_MODELS = 'false';
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
  getDb().prepare('UPDATE models SET enabled = 0').run();
});

describe('custom endpoint credential-pool availability and counts (#195)', () => {
  it('lists a custom model as available/ready through a sibling key and keeps its named chain usable', async () => {
    const poolUrl = 'https://pool.example/v1';
    const otherUrl = 'https://other.example/v1';
    const brokenUrl = 'https://broken.example/v1';
    const boundDisabled = insertKey('custom', { baseUrl: poolUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: poolUrl, status: 'healthy' });
    // Another endpoint's only key is disabled, so its model has no pool to
    // borrow from.
    insertKey('custom', { baseUrl: otherUrl, enabled: 0, status: 'healthy' });
    const poolModel = insertModel('custom', 'pool-model', boundDisabled);

    // Enabled-but-invalid sibling: the endpoint has keys, all of them blocked,
    // which is `exhausted`, not `needsKey`.
    const brokenBound = insertKey('custom', { baseUrl: brokenUrl, enabled: 0, status: 'invalid' });
    insertKey('custom', { baseUrl: brokenUrl, status: 'invalid' });
    insertModel('custom', 'broken-model', brokenBound);

    // A model bound to another endpoint must not borrow the first pool's key.
    const otherKey = insertKey('custom', { baseUrl: otherUrl, enabled: 0, status: 'healthy' });
    insertModel('custom', 'other-model', otherKey);

    const profileId = Number(getDb().prepare("INSERT INTO profiles (name, type) VALUES ('pool-chain', 'custom')")
      .run().lastInsertRowid);
    getDb().prepare('INSERT INTO profile_models (profile_id, model_db_id, priority, enabled) VALUES (?, ?, 1, 1)')
      .run(profileId, poolModel);

    const res = await request('GET', '/v1/models', undefined, api());
    expect(res.status).toBe(200);
    const rows = res.body.data as Array<Record<string, any>>;
    const byId = (id: string) => rows.find(r => r.id === id);
    expect(byId('pool-model')).toMatchObject({
      available: true, unavailable_reason: null, execution_status: 'ready',
    });
    expect(byId('broken-model')).toMatchObject({
      available: false, execution_status: 'exhausted',
    });
    expect(byId('other-model')).toMatchObject({
      available: false, unavailable_reason: 'no_key', execution_status: 'needsKey',
    });
    expect(byId('auto:pool-chain')).toMatchObject({ available: true, unavailable_reason: null });

    const ready = await request('GET', '/v1/models?execution_status=ready', undefined, api());
    expect((ready.body.data as any[]).map(r => r.id)).toContain('pool-model');
  });

  it('counts custom search relays using their endpoint pool for availability, status and dashboard counts', async () => {
    seedSearchEngines();
    const poolUrl = 'https://search-pool.example/v1';
    const boundDisabled = insertKey('custom', { baseUrl: poolUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: poolUrl, status: 'healthy' });
    // Another endpoint's key must not make this relay look usable/counted.
    insertKey('custom', { baseUrl: 'https://search-other.example/v1', status: 'healthy' });
    insertMediaModel('custom', 'pool-search', 'search', boundDisabled);

    expect(searchAvailable()).toBe(true);
    expect(searchStatus().engines.find(e => e.engine === 'pool-search')?.state).toBe('ready');
    const engines = listSearchEngines();
    expect(engines.find(e => e.engineId === 'pool-search')).toMatchObject({
      keyCount: 2, healthyKeyCount: 1, isCustom: true,
    });

    const status = await request('GET', '/api/search/status', undefined, dash());
    expect(status.status).toBe(200);
    expect(status.body.status).toBe('ready');
    const list = await request('GET', '/api/search/engines', undefined, dash());
    expect(list.body.find((e: any) => e.engineId === 'pool-search')).toMatchObject({
      keyCount: 2, healthyKeyCount: 1,
    });
  });

  it('reports custom decision availability through a sibling key', () => {
    const poolUrl = 'https://decide-pool.example/v1';
    const boundDisabled = insertKey('custom', { baseUrl: poolUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: poolUrl, status: 'healthy' });
    insertKey('custom', { baseUrl: 'https://decide-other.example/v1', status: 'healthy' });
    insertMediaModel('custom', 'pool-decision', 'decision', boundDisabled);

    expect(decisionsAvailable()).toBe(true);
    expect(listDecisionModels().find(m => m.modelId === 'pool-decision')).toMatchObject({
      keyCount: 2, healthyKeyCount: 1,
    });

    // A sibling scoped away from the model still cannot serve it.
    const scopedUrl = 'https://decide-scoped.example/v1';
    const scopedBound = insertKey('custom', { baseUrl: scopedUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: scopedUrl, status: 'healthy', scope: ['some-other-model'] });
    insertMediaModel('custom', 'scoped-decision', 'decision', scopedBound);
    expect(listDecisionModels().find(m => m.modelId === 'scoped-decision')).toMatchObject({
      keyCount: 1, healthyKeyCount: 0,
    });
  });

  it('answers decisionsAvailable for several custom rows sharing one platform from the batched pool', () => {
    const poolUrl = 'https://batch-decide.example/v1';
    const boundDisabled = insertKey('custom', { baseUrl: poolUrl, enabled: 0, status: 'healthy' });
    const sidelined = insertKey('custom', { baseUrl: poolUrl, enabled: 0, status: 'healthy', scope: ['unrelated-model'] });
    insertKey('custom', { baseUrl: poolUrl, status: 'healthy', scope: ['decision-b'] });
    insertKey('custom', { baseUrl: 'https://batch-other.example/v1', status: 'healthy', scope: ['decision-a', 'decision-c'] });

    insertMediaModel('custom', 'decision-a', 'decision', boundDisabled);
    insertMediaModel('custom', 'decision-b', 'decision', sidelined);
    insertMediaModel('custom', 'decision-c', 'decision', boundDisabled);
    expect(decisionsAvailable()).toBe(true);

    // Restrict the healthy sibling to an unrelated model: none of the three
    // rows may borrow it, even though they share the platform.
    getDb().prepare("UPDATE api_keys SET model_scope_json = ? WHERE platform = 'custom' AND base_url = ? AND enabled = 1")
      .run(JSON.stringify(['unrelated-model']), poolUrl);
    expect(decisionsAvailable()).toBe(false);
  });

  it('answers decisionsAvailable for a custom row bound to a key with no base_url', () => {
    const bound = insertKey('custom', { status: 'healthy', scope: ['local-decider'] });
    const rowId = insertMediaModel('custom', 'local-decider', 'decision', bound);
    expect(decisionsAvailable()).toBe(true);

    // Scoping the bound key away from the row makes it unavailable.
    getDb().prepare('UPDATE api_keys SET model_scope_json = ? WHERE id = ?')
      .run(JSON.stringify(['other-model']), bound);
    expect(decisionsAvailable()).toBe(false);
    expect(rowId).toBeGreaterThan(0);
  });

  it('counts healthy sibling keys in /api/embeddings and /api/media for custom endpoint models', async () => {
    const embedUrl = 'https://embed-pool.example/v1';
    const embedBound = insertKey('custom', { baseUrl: embedUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: embedUrl, status: 'healthy' });
    insertKey('custom', { baseUrl: 'https://embed-other.example/v1', status: 'healthy' });
    insertEmbeddingModel('pool-embed', embedBound);

    const imageUrl = 'https://image-pool.example/v1';
    const imageBound = insertKey('custom', { baseUrl: imageUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: imageUrl, status: 'healthy' });
    insertKey('custom', { baseUrl: 'https://image-other.example/v1', status: 'healthy' });
    insertMediaModel('custom', 'pool-image', 'image', imageBound);

    const embed = await request('GET', '/api/embeddings', undefined, dash());
    expect(embed.status).toBe(200);
    const embedRows = (embed.body.families as any[]).flatMap(f => f.providers);
    expect(embedRows.find(p => p.modelId === 'pool-embed')?.keyCount).toBe(1);

    const media = await request('GET', '/api/media', undefined, dash());
    expect(media.status).toBe(200);
    expect((media.body.models as any[]).find(m => m.modelId === 'pool-image')?.keyCount).toBe(1);
  });

  it('GET /api/models counts only the endpoint pool of enabled keys, not every custom key', async () => {
    const poolUrl = 'https://api-pool.example/v1';
    const bound = insertKey('custom', { baseUrl: poolUrl, status: 'healthy' });
    insertKey('custom', { baseUrl: poolUrl, status: 'healthy' });
    insertModel('custom', 'api-pool-model', bound);
    // Another endpoint with two enabled keys must not inflate this model.
    insertKey('custom', { baseUrl: 'https://api-other.example/v1', status: 'healthy' });
    insertKey('custom', { baseUrl: 'https://api-other.example/v1', status: 'healthy' });

    const res = await request('GET', '/api/models', undefined, dash());
    expect(res.status).toBe(200);
    expect((res.body as any[]).find(m => m.modelId === 'api-pool-model')?.keyCount).toBe(2);

    // Disabling one pool key drops the endpoint's count to its enabled sibling.
    getDb().prepare("UPDATE api_keys SET enabled = 0 WHERE id = ?").run(bound);
    const after = await request('GET', '/api/models', undefined, dash());
    expect((after.body as any[]).find(m => m.modelId === 'api-pool-model')?.keyCount).toBe(1);
  });

  it('MCP provider_health counts a custom model available through its endpoint sibling', async () => {
    setSetting('enable_mcp', '1');
    const poolUrl = 'https://mcp-pool.example/v1';
    const boundDisabled = insertKey('custom', { baseUrl: poolUrl, enabled: 0, status: 'healthy' });
    insertKey('custom', { baseUrl: poolUrl, status: 'healthy' });
    insertModel('custom', 'mcp-pool-model', boundDisabled);
    void getModelById;

    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const addr = server.address() as { port: number };
    let health: any;
    try {
      const res = await fetch(`http://127.0.0.1:${addr.port}/mcp`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}` },
        body: JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'provider_health', arguments: {} },
        }),
      });
      const body = await res.json() as any;
      health = JSON.parse(body.result.content[0].text);
    } finally {
      server.close();
    }
    expect(health.custom?.available_models).toBe(1);
  });
});
