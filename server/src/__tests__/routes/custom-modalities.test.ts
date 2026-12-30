import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb } from '../../db/index.js';
import { decrypt, encrypt } from '../../lib/crypto.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';

const realFetch = globalThis.fetch;

let dashToken = '';

async function post(app: Express, path: string, body: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

async function get(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    headers: isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {},
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

async function put(app: Express, path: string, body: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

async function del(app: Express, path: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await realFetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'DELETE',
    headers: isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {},
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

function embeddingResponse(dimensions: number) {
  return new Response(JSON.stringify({
    data: [{ index: 0, embedding: Array(dimensions).fill(0.1) }],
    usage: { prompt_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } });
}

describe('custom provider modalities', () => {
  let app: Express;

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

  it('keeps identical media model ids on separate custom endpoints', async () => {
    for (const port of [8181, 8182]) {
      expect((await post(app, '/api/media/custom', {
        baseUrl: `http://127.0.0.1:${port}/v1`, model: 'shared-image',
        modality: 'image', apiKey: `key-${port}`,
      })).status).toBe(201);
    }
    const rows = getDb().prepare(`
      SELECT k.base_url FROM media_models m JOIN api_keys k ON k.id = m.key_id
      WHERE m.platform = 'custom' AND m.model_id = 'shared-image' ORDER BY k.base_url
    `).all();
    expect(rows).toEqual([
      { base_url: 'http://127.0.0.1:8181/v1' },
      { base_url: 'http://127.0.0.1:8182/v1' },
    ]);
  });

  it('sanitizes and caps custom labels and display names across all three registration routes (#567)', async () => {
    const dirty = '  hello\nworld\t' + 'x'.repeat(250) + '\r\n';
    const clean = ('hello world ' + 'x'.repeat(250)).slice(0, 200);
    const db = getDb();

    const chat = await post(app, '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8384/v1', model: 'chat-dirty', apiKey: 'chat-dirty-secret',
      label: dirty, displayName: dirty,
    });
    expect(chat.status).toBe(201);
    expect(chat.body.displayName).toBe(clean);
    expect((db.prepare("SELECT label FROM api_keys WHERE platform = 'custom' AND base_url = 'http://127.0.0.1:8384/v1'").get() as any).label).toBe(clean);
    expect((db.prepare("SELECT display_name FROM models WHERE platform = 'custom' AND model_id = 'chat-dirty'").get() as any).display_name).toBe(clean);

    const media = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8385/v1', model: 'media-dirty', modality: 'image', apiKey: 'media-dirty-secret',
      label: dirty, displayName: dirty,
    });
    expect(media.status).toBe(201);
    expect(media.body.displayName).toBe(clean);
    expect((db.prepare("SELECT label FROM api_keys WHERE platform = 'custom' AND base_url = 'http://127.0.0.1:8385/v1'").get() as any).label).toBe(clean);
    expect((db.prepare("SELECT display_name FROM media_models WHERE platform = 'custom' AND model_id = 'media-dirty'").get() as any).display_name).toBe(clean);

    globalThis.fetch = vi.fn(async () => embeddingResponse(3)) as any;
    const embed = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8386/v1', model: 'embed-dirty', family: 'embed-dirty', apiKey: 'embed-dirty-secret',
      label: dirty, displayName: dirty,
    });
    expect(embed.status).toBe(201);
    expect(embed.body.displayName).toBe(clean);
    expect((db.prepare("SELECT label FROM api_keys WHERE platform = 'custom' AND base_url = 'http://127.0.0.1:8386/v1'").get() as any).label).toBe(clean);
    expect((db.prepare("SELECT display_name FROM embedding_models WHERE platform = 'custom' AND model_id = 'embed-dirty'").get() as any).display_name).toBe(clean);
  });

  it('sanitizes and bounds quotaLabel on custom media and embedding registration (#647)', async () => {
    const dirty = '  quota\nline\t' + 'q'.repeat(220) + '\u0000  ';
    const clean = ('quota line ' + 'q'.repeat(220)).slice(0, 80);
    const db = getDb();

    const media = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8391/v1', model: 'media-quota', modality: 'image', apiKey: 'media-quota-secret',
      quotaLabel: dirty,
    });
    expect(media.status).toBe(201);
    expect((db.prepare("SELECT quota_label FROM media_models WHERE platform = 'custom' AND model_id = 'media-quota'").get() as any).quota_label).toBe(clean);

    globalThis.fetch = vi.fn(async () => embeddingResponse(3)) as any;
    const embed = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8392/v1', model: 'embed-quota', family: 'embed-quota-family', apiKey: 'embed-quota-secret',
      quotaLabel: dirty,
    });
    expect(embed.status).toBe(201);
    expect((db.prepare("SELECT quota_label FROM embedding_models WHERE platform = 'custom' AND model_id = 'embed-quota'").get() as any).quota_label).toBe(clean);
  });

  it('registers a custom embedding provider after probing dimensions', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(3));
    globalThis.fetch = fetchMock as any;

    const { status, body } = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8181/v1/',
      model: 'local-embed',
      family: 'local-family',
      displayName: 'Local Embed',
      apiKey: 'embed-secret',
    });

    expect(status).toBe(201);
    expect(body.dimensions).toBe(3);
    expect(body.baseUrl).toBe('http://127.0.0.1:8181/v1');
    expect(String(fetchMock.mock.calls[0][0])).toBe('http://127.0.0.1:8181/v1/embeddings');

    const row = getDb().prepare(`
      SELECT em.family, em.model_id, em.display_name, em.dimensions, k.base_url, k.encrypted_key, k.iv, k.auth_tag
        FROM embedding_models em
        JOIN api_keys k ON k.id = em.key_id
       WHERE em.platform = 'custom' AND em.model_id = 'local-embed'
    `).get() as any;
    expect(row.family).toBe('local-family');
    expect(row.display_name).toBe('Local Embed');
    expect(row.dimensions).toBe(3);
    expect(row.base_url).toBe('http://127.0.0.1:8181/v1');
    expect(decrypt(row.encrypted_key, row.iv, row.auth_tag)).toBe('embed-secret');
  });

  it('probes a custom embedding endpoint with a usable credential and leaves disabled siblings alone (#272)', async () => {
    const db = getDb();
    const baseUrl = 'http://127.0.0.1:8480/v1';
    const a = encrypt('revoked-key');
    const aId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Disabled sibling', ?, ?, ?, 'error', 0, ?)
    `).run(a.encrypted, a.iv, a.authTag, baseUrl).lastInsertRowid);
    const b = encrypt('working-key');
    const bId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Healthy sibling', ?, ?, ?, 'healthy', 1, ?)
    `).run(b.encrypted, b.iv, b.authTag, baseUrl).lastInsertRowid);

    const seenAuth: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      seenAuth.push(init.headers.Authorization ?? init.headers.authorization);
      return embeddingResponse(4);
    });
    globalThis.fetch = fetchMock as any;

    const { status, body } = await post(app, '/api/embeddings/custom', {
      baseUrl,
      model: 'pooled-embed',
      family: 'pooled-family',
    });

    expect(status).toBe(201);
    expect(body.dimensions).toBe(4);
    expect(body.keyId).toBe(bId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenAuth).toEqual(['Bearer working-key']);
    expect((db.prepare('SELECT key_id FROM embedding_models WHERE id = ?').get(body.modelDbId) as any).key_id).toBe(bId);
    const aRow = db.prepare('SELECT enabled, status FROM api_keys WHERE id = ?').get(aId) as any;
    expect(aRow).toEqual({ enabled: 0, status: 'error' });
    expect((db.prepare('SELECT enabled, status FROM api_keys WHERE id = ?').get(bId) as any)).toEqual({ enabled: 1, status: 'unknown' });
  });

  it('skips undecryptable sibling credentials during the embedding probe (#272)', async () => {
    const db = getDb();
    const baseUrl = 'http://127.0.0.1:8481/v1';
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Undecryptable sibling', 'not-ciphertext', ?, ?, 'unknown', 1, ?)
    `).run('0'.repeat(24), '0'.repeat(32), baseUrl);
    const b = encrypt('working-key');
    const bId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Healthy sibling', ?, ?, ?, 'unknown', 1, ?)
    `).run(b.encrypted, b.iv, b.authTag, baseUrl).lastInsertRowid);

    const seenAuth: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      seenAuth.push(init.headers.Authorization ?? init.headers.authorization);
      return embeddingResponse(5);
    });
    globalThis.fetch = fetchMock as any;

    const { status, body } = await post(app, '/api/embeddings/custom', {
      baseUrl,
      model: 'undecryptable-embed',
      family: 'undecryptable-family',
    });

    expect(status).toBe(201);
    expect(body.keyId).toBe(bId);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(seenAuth).toEqual(['Bearer working-key']);
  });

  it('falls back to the next sibling credential when the highest-priority probe fails (#272)', async () => {
    const db = getDb();
    const baseUrl = 'http://127.0.0.1:8482/v1';
    const first = encrypt('first-bad-key');
    const firstId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'First sibling', ?, ?, ?, 'healthy', 1, ?)
    `).run(first.encrypted, first.iv, first.authTag, baseUrl).lastInsertRowid);
    const second = encrypt('second-good-key');
    const secondId = Number(db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Second sibling', ?, ?, ?, 'healthy', 1, ?)
    `).run(second.encrypted, second.iv, second.authTag, baseUrl).lastInsertRowid);

    const seenAuth: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const auth = init.headers.Authorization ?? init.headers.authorization;
      seenAuth.push(auth);
      if (auth === 'Bearer first-bad-key') {
        return new Response(JSON.stringify({ error: { message: 'first key unauthorized' } }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }
      return embeddingResponse(6);
    });
    globalThis.fetch = fetchMock as any;

    const { status, body } = await post(app, '/api/embeddings/custom', {
      baseUrl,
      model: 'fallback-embed',
      family: 'fallback-family',
    });

    expect(status).toBe(201);
    expect(body.dimensions).toBe(6);
    expect(body.keyId).toBe(secondId);
    expect(body.keyId).not.toBe(firstId);
    expect(seenAuth).toEqual(['Bearer first-bad-key', 'Bearer second-good-key']);
    expect((db.prepare('SELECT key_id FROM embedding_models WHERE id = ?').get(body.modelDbId) as any).key_id).toBe(secondId);
  });

  it('reports the highest-priority candidate error when every sibling probe fails (#272)', async () => {
    const db = getDb();
    const baseUrl = 'http://127.0.0.1:8483/v1';
    const first = encrypt('first-key');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Preferred sibling', ?, ?, ?, 'healthy', 1, ?)
    `).run(first.encrypted, first.iv, first.authTag, baseUrl);
    const second = encrypt('second-key');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'Disabled sibling', ?, ?, ?, 'error', 0, ?)
    `).run(second.encrypted, second.iv, second.authTag, baseUrl);

    const seenAuth: string[] = [];
    const fetchMock = vi.fn(async (_url: any, init: any) => {
      const auth = init.headers.Authorization ?? init.headers.authorization;
      seenAuth.push(auth);
      if (auth === 'Bearer first-key') {
        return new Response(JSON.stringify({ error: { message: 'preferred key rate limited' } }), {
          status: 429,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ error: { message: 'disabled key rejected' } }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    });
    globalThis.fetch = fetchMock as any;

    const { status, body } = await post(app, '/api/embeddings/custom', {
      baseUrl,
      model: 'all-fail-embed',
      family: 'all-fail-family',
    });

    expect(status).toBe(429);
    expect(seenAuth).toEqual(['Bearer first-key', 'Bearer second-key']);
    expect(body.error.message).toContain('preferred key rate limited');
    expect(body.error.message).not.toContain('disabled key rejected');
  });

  it('reports created/alreadyRegistered accurately for existing embedding models (#275)', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(3));
    globalThis.fetch = fetchMock as any;
    const baseUrl = 'http://127.0.0.1:8482/v1';
    const body = { baseUrl, model: 'my-embedding-model', apiKey: 'embed-secret' };

    const first = await post(app, '/api/keys/custom', body);
    expect(first.status).toBe(201);
    expect(first.body.created).toBe(1);
    expect(first.body.alreadyRegistered).toBe(0);
    expect(first.body.embeddings).toEqual([{ model: 'my-embedding-model', created: true }]);

    const second = await post(app, '/api/keys/custom', body);
    expect(second.status).toBe(201);
    expect(second.body.created).toBe(0);
    expect(second.body.alreadyRegistered).toBe(1);
    expect(second.body.embeddings).toEqual([{ model: 'my-embedding-model', created: false }]);
  });

  it('sums existing chat and new embedding models in created/alreadyRegistered (#275)', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(3));
    globalThis.fetch = fetchMock as any;
    const baseUrl = 'http://127.0.0.1:8483/v1';
    const chat = await post(app, '/api/keys/custom', { baseUrl, model: 'relay-a', apiKey: 'embed-secret' });
    expect(chat.status).toBe(201);

    const mixed = await post(app, '/api/keys/custom', {
      baseUrl,
      models: ['relay-a', 'fresh-embedding-model'],
    });
    expect(mixed.status).toBe(201);
    expect(mixed.body.created).toBe(1);
    expect(mixed.body.alreadyRegistered).toBe(1);
    expect(mixed.body.embeddings).toEqual([{ model: 'fresh-embedding-model', created: true }]);
  });

  it('rejects a custom embedding provider with mismatched family dimensions', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(embeddingResponse(3))
      .mockResolvedValueOnce(embeddingResponse(2));
    globalThis.fetch = fetchMock as any;

    expect((await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8181/v1',
      model: 'local-embed-a',
      family: 'shared-family',
    })).status).toBe(201);

    const { status, body } = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8282/v1',
      model: 'local-embed-b',
      family: 'shared-family',
    });

    expect(status).toBe(400);
    expect(body.error.message).toMatch(/Use a new family name/);
  });

  it('registers custom image and audio models against one endpoint key', async () => {
    const image = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8383/v1',
      model: 'local-image',
      modality: 'image',
      apiKey: 'media-secret',
      label: 'Local media',
    });
    const audio = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8383/v1',
      model: 'local-tts',
      modality: 'audio',
    });

    expect(image.status).toBe(201);
    expect(audio.status).toBe(201);
    expect(audio.body.keyId).toBe(image.body.keyId);

    const keys = getDb().prepare("SELECT * FROM api_keys WHERE platform = 'custom' AND base_url = 'http://127.0.0.1:8383/v1'").all() as any[];
    expect(keys).toHaveLength(1);
    expect(decrypt(keys[0].encrypted_key, keys[0].iv, keys[0].auth_tag)).toBe('media-secret');

    const rows = getDb().prepare(`
      SELECT model_id, modality, key_id
        FROM media_models
       WHERE platform = 'custom'
       ORDER BY model_id
    `).all() as { model_id: string; modality: string; key_id: number }[];
    expect(rows).toEqual([
      { model_id: 'local-image', modality: 'image', key_id: image.body.keyId },
      { model_id: 'local-tts', modality: 'audio', key_id: image.body.keyId },
    ]);
  });

  it('registers a custom speech-to-text (transcription) model', async () => {
    const stt = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8787/v1',
      model: 'local-stt',
      modality: 'transcription',
      displayName: 'Local Whisper',
      apiKey: 'stt-se…cret',
      label: 'Local STT',
    });

    expect(stt.status).toBe(201);
    expect(stt.body.modality).toBe('transcription');
    expect(stt.body.displayName).toBe('Local Whisper');

    const row = getDb().prepare(`
      SELECT model_id, modality, display_name, key_id
        FROM media_models
       WHERE platform = 'custom' AND model_id = 'local-stt'
    `).get() as any;
    expect(row.modality).toBe('transcription');
    expect(row.display_name).toBe('Local Whisper');
    expect(row.key_id).toBe(stt.body.keyId);

    // It is listed under the endpoint key like any other modality.
    const keys = await get(app, '/api/keys');
    const custom = keys.body.find((k: any) => k.platform === 'custom' && k.baseUrl === 'http://127.0.0.1:8787/v1');
    expect(custom.models.map((m: any) => `${m.kind}:${m.modelId}`)).toEqual(['transcription:local-stt']);
  });

  it('lists chat, embedding, image, and audio models under their custom endpoint key', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(3));
    globalThis.fetch = fetchMock as any;

    const chat = await post(app, '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'local-chat',
      displayName: 'Local Chat',
      apiKey: 'endpoint-secret',
      label: 'Local endpoint',
    });
    expect(chat.status).toBe(201);
    expect((await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'local-embed',
      family: 'local-list-family',
      displayName: 'Local Embed',
    })).status).toBe(201);
    expect((await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'local-image',
      modality: 'image',
      displayName: 'Local Image',
    })).status).toBe(201);
    expect((await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'local-audio',
      modality: 'audio',
      displayName: 'Local Audio',
    })).status).toBe(201);

    const keys = await get(app, '/api/keys');
    expect(keys.status).toBe(200);
    const custom = keys.body.find((k: any) => k.platform === 'custom' && k.baseUrl === 'http://127.0.0.1:8585/v1');
    expect(custom.label).toBe('Local endpoint');
    expect(custom.models.map((m: any) => `${m.kind}:${m.modelId}`).sort()).toEqual([
      'audio:local-audio',
      'chat:local-chat',
      'embedding:local-embed',
      'image:local-image',
    ]);
    expect(custom.models.find((m: any) => m.kind === 'embedding').family).toBe('local-list-family');
  });

  it('deletes individual custom models and removes the endpoint key only when none remain', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(3));
    globalThis.fetch = fetchMock as any;

    expect((await post(app, '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8686/v1',
      model: 'local-chat',
      apiKey: 'endpoint-secret',
    })).status).toBe(201);
    expect((await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8686/v1',
      model: 'local-embed',
      family: 'local-delete-list-family',
    })).status).toBe(201);
    expect((await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8686/v1',
      model: 'local-image',
      modality: 'image',
    })).status).toBe(201);

    const before = await get(app, '/api/keys');
    const key = before.body.find((k: any) => k.platform === 'custom' && k.baseUrl === 'http://127.0.0.1:8686/v1');
    const chat = key.models.find((m: any) => m.kind === 'chat');
    const embedding = key.models.find((m: any) => m.kind === 'embedding');
    const image = key.models.find((m: any) => m.kind === 'image');

    expect((await del(app, `/api/models/custom/${chat.id}`)).status).toBe(200);
    const afterChatDelete = await get(app, '/api/keys');
    const stillPresent = afterChatDelete.body.find((k: any) => k.id === key.id);
    expect(stillPresent.models.map((m: any) => m.kind).sort()).toEqual(['embedding', 'image']);

    expect((await del(app, `/api/embeddings/custom/${embedding.id}`)).status).toBe(200);
    expect((await del(app, `/api/media/custom/${image.id}`)).status).toBe(200);
    const afterAllDeleted = await get(app, '/api/keys');
    expect(afterAllDeleted.body.find((k: any) => k.id === key.id)).toBeUndefined();
  });

  it('deleting a custom endpoint key removes bound embedding and media models', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(3));
    globalThis.fetch = fetchMock as any;

    const embedding = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8484/v1',
      model: 'local-embed',
      family: 'local-delete-family',
      apiKey: 'delete-secret',
    });
    expect(embedding.status).toBe(201);

    const media = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8484/v1',
      model: 'local-image',
      modality: 'image',
    });
    expect(media.status).toBe(201);
    expect(media.body.keyId).toBe(embedding.body.keyId);

    getDb().prepare("UPDATE settings SET value = 'local-delete-family' WHERE key = 'embeddings_default_family'").run();

    const removed = await del(app, `/api/keys/${embedding.body.keyId}`);
    expect(removed.status).toBe(200);

    expect((getDb().prepare("SELECT COUNT(*) AS n FROM embedding_models WHERE platform = 'custom'").get() as { n: number }).n).toBe(0);
    expect((getDb().prepare("SELECT COUNT(*) AS n FROM media_models WHERE platform = 'custom'").get() as { n: number }).n).toBe(0);
    const def = getDb().prepare("SELECT value FROM settings WHERE key = 'embeddings_default_family'").get() as { value: string };
    expect(def.value).not.toBe('local-delete-family');
  });

  it('deleting the last embedding model of a family clears the default instead of dangling (#398)', async () => {
    globalThis.fetch = vi.fn(async () => embeddingResponse(3)) as any;
    // Only our family exists: the catalog seeds have no rows here.
    getDb().prepare('DELETE FROM embedding_models').run();

    const created = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8383/v1',
      model: 'solo-embed',
      family: 'solo-family',
    });
    expect(created.status).toBe(201);
    getDb().prepare("UPDATE settings SET value = 'solo-family' WHERE key = 'embeddings_default_family'").run();

    expect((await del(app, `/api/embeddings/custom/${created.body.modelDbId}`)).status).toBe(200);

    const stored = getDb().prepare("SELECT value FROM settings WHERE key = 'embeddings_default_family'").get() as { value: string } | undefined;
    expect(stored?.value ?? 'gemini-embedding-001').toBe('gemini-embedding-001');
    const list = await get(app, '/api/embeddings');
    expect(list.status).toBe(200);
    expect(list.body.families).toEqual([]);
    expect(list.body.defaultFamily).toBe('gemini-embedding-001');
  });

  it('repairs the default embedding family when PUT disables it or selects a disabled-only family (#1238)', async () => {
    const db = getDb();
    db.prepare('DELETE FROM embedding_models').run();
    const insert = db.prepare(
      "INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled) VALUES (?, 'custom', ?, ?, 3, 1, ?)",
    );
    insert.run('fam-a', 'model-a', 'A', 1);
    insert.run('fam-b', 'model-b', 'B', 1);
    insert.run('fam-c', 'model-c', 'C', 0);
    const famA = db.prepare("SELECT id FROM embedding_models WHERE family = 'fam-a'").get() as { id: number };
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('embeddings_default_family', 'fam-a')").run();

    const disabled = await put(app, '/api/embeddings', {
      providers: [{ id: famA.id, priority: 1, enabled: false }],
    });
    expect(disabled.status).toBe(200);
    const afterDisable = db.prepare("SELECT value FROM settings WHERE key = 'embeddings_default_family'").get() as { value: string };
    expect(afterDisable.value).toBe('fam-b');

    const selectedDisabled = await put(app, '/api/embeddings', { defaultFamily: 'fam-c' });
    expect(selectedDisabled.status).toBe(200);
    const afterSelect = db.prepare("SELECT value FROM settings WHERE key = 'embeddings_default_family'").get() as { value: string };
    expect(afterSelect.value).toBe('fam-b');
  });

  it('picks an enabled family as replacement, never a disabled-only one (#398)', async () => {
    globalThis.fetch = vi.fn(async () => embeddingResponse(3)) as any;
    getDb().prepare('DELETE FROM embedding_models').run();
    const insert = getDb().prepare(
      "INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled) VALUES (?, 'custom', ?, ?, 3, 0, ?)",
    );
    insert.run('aaa-disabled', 'aaa-model', 'A', 0);
    insert.run('mmm-enabled', 'mmm-model', 'M', 1);
    const created = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8384/v1',
      model: 'zzz-custom',
      family: 'zzz-default',
    });
    expect(created.status).toBe(201);
    getDb().prepare("UPDATE settings SET value = 'zzz-default' WHERE key = 'embeddings_default_family'").run();

    expect((await del(app, `/api/embeddings/custom/${created.body.modelDbId}`)).status).toBe(200);

    const stored = getDb().prepare("SELECT value FROM settings WHERE key = 'embeddings_default_family'").get() as { value: string } | undefined;
    expect(stored?.value).toBe('mmm-enabled');
  });

  // The display name is optional on these routes too: unnamed means "call it
  // after the model id", and a later submit that leaves the field blank must
  // not reset a name that is already there (#704).
  it('leaves an embedding model unnamed as its id, and keeps a name across a blank re-submit', async () => {
    globalThis.fetch = vi.fn(async () => embeddingResponse(3)) as any;

    const unnamed = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'plain-embed',
      family: 'name-family',
    });
    expect(unnamed.status).toBe(201);
    expect(unnamed.body.displayName).toBe('plain-embed');

    const named = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'named-embed',
      family: 'name-family',
      displayName: 'My Embedder',
    });
    expect(named.body.displayName).toBe('My Embedder');

    // Re-submit with the name field left blank — e.g. to change the family.
    const again = await post(app, '/api/embeddings/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      model: 'named-embed',
      family: 'name-family',
    });
    expect(again.status).toBe(201);
    expect(again.body.displayName).toBe('My Embedder');

    const row = getDb().prepare(
      "SELECT display_name FROM embedding_models WHERE platform = 'custom' AND model_id = 'named-embed'",
    ).get() as any;
    expect(row.display_name).toBe('My Embedder');
  });

  it('does the same for image and audio models', async () => {
    const unnamed = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8686/v1',
      model: 'plain-image',
      modality: 'image',
    });
    expect(unnamed.body.displayName).toBe('plain-image');

    await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8686/v1',
      model: 'named-tts',
      modality: 'audio',
      displayName: 'My Voice',
    });
    const again = await post(app, '/api/media/custom', {
      baseUrl: 'http://127.0.0.1:8686/v1',
      model: 'named-tts',
      modality: 'audio',
    });
    expect(again.body.displayName).toBe('My Voice');

    const row = getDb().prepare(
      "SELECT display_name FROM media_models WHERE platform = 'custom' AND model_id = 'named-tts'",
    ).get() as any;
    expect(row.display_name).toBe('My Voice');
  });

  it('classifies mixed ids posted to /api/keys/custom into the right tables (#1051)', async () => {
    const fetchMock = vi.fn(async () => embeddingResponse(4));
    globalThis.fetch = fetchMock as any;

    const { status, body } = await post(app, '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8484/v1',
      apiKey: 'mix-secret',
      models: [
        'glm-chat-mini',
        'stable-diffusion-3-5-large',
        'whisper-large-v3',
        'CosyVoice2-0.5B',
        'Wan2.2-T2V-A14B',
        'nomic-embed-mini',
      ],
    });

    expect(status).toBe(201);
    // Only the chat model lands in the chat table.
    const chatIds = (getDb().prepare("SELECT model_id FROM models WHERE platform = 'custom'").all() as any[])
      .map(r => r.model_id).sort();
    expect(chatIds).toEqual(['glm-chat-mini']);
    // Media ids land in media_models with the inferred modality.
    const mediaRows = (getDb().prepare("SELECT model_id, modality FROM media_models WHERE platform = 'custom'").all() as any[])
      .map(r => `${r.modality}:${r.model_id}`).sort();
    expect(mediaRows).toEqual([
      'audio:CosyVoice2-0.5B',
      'image:stable-diffusion-3-5-large',
      'transcription:whisper-large-v3',
    ]);
    // The embedding id is probed and lands in embedding_models.
    const embedRow = getDb().prepare("SELECT dimensions FROM embedding_models WHERE platform = 'custom' AND model_id = 'nomic-embed-mini'").get() as any;
    expect(embedRow?.dimensions).toBe(4);
    // Video has no custom serving path: reported, never registered.
    expect(body.videoSkipped).toEqual(['Wan2.2-T2V-A14B']);
    expect(body.created).toBe(5);
  });

  it('an explicit capability flag keeps a media-looking id in the chat table (#1051)', async () => {
    const { status } = await post(app, '/api/keys/custom', {
      baseUrl: 'http://127.0.0.1:8585/v1',
      apiKey: 'override-secret',
      models: [{ model: 'my-sd-chat-relay', supportsTools: true }],
    });
    expect(status).toBe(201);
    const row = getDb().prepare("SELECT model_id FROM models WHERE platform = 'custom' AND model_id = 'my-sd-chat-relay'").get();
    expect(row).toBeTruthy();
    expect(getDb().prepare("SELECT 1 FROM media_models WHERE model_id = 'my-sd-chat-relay'").get()).toBeUndefined();
  });
});
