import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

const realFetch = globalThis.fetch;
let dashToken = '';
let app: Express;

async function request(method: string, path: string, body?: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data as any };
}

function embeddingResponse(dimensions: number) {
  return new Response(JSON.stringify({
    data: [{ index: 0, embedding: Array(dimensions).fill(0.1) }],
    usage: { prompt_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

function probeBodies(fetchMock: ReturnType<typeof vi.fn>) {
  return fetchMock.mock.calls.map(call => JSON.parse(String((call[1] as RequestInit).body)));
}

describe('custom embedding endpoint identity over HTTP (#155)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('keeps identical embedding model ids on separate endpoints, with independent settings and deletion', async () => {
    globalThis.fetch = vi.fn(async () => embeddingResponse(4)) as unknown as typeof fetch;

    const a = await request('POST', '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8181/v1/', model: 'shared-embed', family: 'shared-embed',
      displayName: 'Shared A', apiKey: 'key-a', inputType: 'query', rpmLimit: 30,
    });
    const b = await request('POST', '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8182/v1', model: 'shared-embed', family: 'shared-embed',
      displayName: 'Shared B', apiKey: 'key-b', inputType: 'passage', rpdLimit: 500,
    });

    expect(a.status).toBe(201);
    expect(b.status).toBe(201);
    expect(a.body).toMatchObject({
      modelDbId: expect.any(Number), keyId: expect.any(Number),
      endpointScope: 'http://127.0.0.1:8181/v1',
    });
    expect(b.body).toMatchObject({
      modelDbId: expect.any(Number), keyId: expect.any(Number),
      endpointScope: 'http://127.0.0.1:8182/v1',
    });
    expect(a.body.modelDbId).not.toBe(b.body.modelDbId);
    expect(a.body.keyId).not.toBe(b.body.keyId);

    const db = getDb();
    const rows = db.prepare(`
      SELECT em.id, em.display_name, em.endpoint_scope, em.input_type, em.rpm_limit, em.rpd_limit,
             k.base_url
        FROM embedding_models em JOIN api_keys k ON k.id = em.key_id
       WHERE em.platform = 'custom' AND em.model_id = 'shared-embed' ORDER BY em.id
    `).all();
    expect(rows).toEqual([
      {
        id: a.body.modelDbId, display_name: 'Shared A', endpoint_scope: 'http://127.0.0.1:8181/v1',
        input_type: 'query', rpm_limit: 30, rpd_limit: null, base_url: 'http://127.0.0.1:8181/v1',
      },
      {
        id: b.body.modelDbId, display_name: 'Shared B', endpoint_scope: 'http://127.0.0.1:8182/v1',
        input_type: 'passage', rpm_limit: null, rpd_limit: 500, base_url: 'http://127.0.0.1:8182/v1',
      },
    ]);

    const listed = await request('GET', '/api/embeddings');
    expect(listed.status).toBe(200);
    const family = listed.body.families.find((f: any) => f.family === 'shared-embed');
    expect(family.providers).toHaveLength(2);
    expect(family.providers.map((p: any) => p.endpointScope)).toEqual([
      'http://127.0.0.1:8181/v1', 'http://127.0.0.1:8182/v1',
    ]);

    expect((await request('DELETE', `/api/embeddings/custom/${a.body.modelDbId}`)).status).toBe(200);
    expect(db.prepare("SELECT model_id, endpoint_scope FROM embedding_models WHERE platform = 'custom'").all())
      .toEqual([{ model_id: 'shared-embed', endpoint_scope: 'http://127.0.0.1:8182/v1' }]);
    expect(db.prepare('SELECT base_url FROM api_keys WHERE platform = \'custom\'').all())
      .toEqual([{ base_url: 'http://127.0.0.1:8182/v1' }]);

    expect((await request('DELETE', `/api/embeddings/custom/${b.body.modelDbId}`)).status).toBe(200);
    expect(db.prepare("SELECT COUNT(*) AS n FROM embedding_models WHERE platform = 'custom'").get()).toEqual({ n: 0 });
    expect(db.prepare("SELECT COUNT(*) AS n FROM api_keys WHERE platform = 'custom'").get()).toEqual({ n: 0 });
  });

  it('does not let one endpoint input_type leak into another endpoint probe', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(4));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect((await request('POST', '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8181/v1', model: 'shared-asym', family: 'shared-asym',
      apiKey: 'key-a', inputType: 'query',
    })).status).toBe(201);
    expect((await request('POST', '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8182/v1', model: 'shared-asym', family: 'shared-asym',
      apiKey: 'key-b',
    })).status).toBe(201);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(probeBodies(fetchMock)[1]).not.toHaveProperty('input_type');
    expect(getDb().prepare(`
      SELECT endpoint_scope, input_type FROM embedding_models
       WHERE platform = 'custom' AND model_id = 'shared-asym' ORDER BY id
    `).all()).toEqual([
      { endpoint_scope: 'http://127.0.0.1:8181/v1', input_type: 'query' },
      { endpoint_scope: 'http://127.0.0.1:8182/v1', input_type: null },
    ]);
  });

  it('probes the second endpoint and rejects a conflicting dimension instead of reusing the first endpoint', async () => {
    const fetchMock = vi.fn(async (input: unknown) =>
      embeddingResponse(String(input).includes('8181') ? 4 : 2));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect((await request('POST', '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8181/v1', model: 'dim-embed', family: 'dim-embed', apiKey: 'key-a',
    })).status).toBe(201);

    const second = await request('POST', '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8182/v1', model: 'dim-embed', family: 'dim-embed', apiKey: 'key-b',
    });

    expect(second.status).toBe(400);
    expect(second.body.error.message).toMatch(/Use a new family name/);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:8182/v1/embeddings');
    expect(getDb().prepare(`
      SELECT endpoint_scope, dimensions FROM embedding_models
       WHERE platform = 'custom' AND model_id = 'dim-embed'
    `).all()).toEqual([{ endpoint_scope: 'http://127.0.0.1:8181/v1', dimensions: 4 }]);
  });

  it('scopes POST /api/keys/custom embedding dimension reuse to the endpoint', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(4));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect((await request('POST', '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8281/v1', model: 'keys-shared-embedding', apiKey: 'key-a',
    })).status).toBe(201);
    expect((await request('POST', '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8282/v1', model: 'keys-shared-embedding', apiKey: 'key-b',
    })).status).toBe(201);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:8282/v1/embeddings');
    expect(getDb().prepare(`
      SELECT em.endpoint_scope, k.base_url
        FROM embedding_models em JOIN api_keys k ON k.id = em.key_id
       WHERE em.platform = 'custom' AND em.model_id = 'keys-shared-embedding'
       ORDER BY em.id
    `).all()).toEqual([
      { endpoint_scope: 'http://127.0.0.1:8281/v1', base_url: 'http://127.0.0.1:8281/v1' },
      { endpoint_scope: 'http://127.0.0.1:8282/v1', base_url: 'http://127.0.0.1:8282/v1' },
    ]);
  });

  it('scopes bulk key import embedding dimension reuse to the endpoint', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(4));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    for (const port of [8381, 8382]) {
      const res = await request('POST', '/api/keys/import-selected', {
        keys: [{
          keyName: `Relay ${port}`,
          keyValue: `sk-relay-${port}`,
          platform: 'custom',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          models: [{ id: 'import-shared-embedding' }],
        }],
      });
      expect(res.status).toBe(200);
      expect(res.body.errors).toEqual([]);
      expect(res.body.modelsRegistered).toBe(1);
    }

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1][0])).toBe('http://127.0.0.1:8382/v1/embeddings');
    expect(getDb().prepare(`
      SELECT em.endpoint_scope, k.base_url
        FROM embedding_models em JOIN api_keys k ON k.id = em.key_id
       WHERE em.platform = 'custom' AND em.model_id = 'import-shared-embedding'
       ORDER BY em.id
    `).all()).toEqual([
      { endpoint_scope: 'http://127.0.0.1:8381/v1', base_url: 'http://127.0.0.1:8381/v1' },
      { endpoint_scope: 'http://127.0.0.1:8382/v1', base_url: 'http://127.0.0.1:8382/v1' },
    ]);
  });
});
