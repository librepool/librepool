// #658: /v1/embeddings and Ollama /api/embed accepted an empty input array
// and empty strings. The empty batch reached the provider as `input: []`,
// logged a success row (then threw at `out.vectors[0].length`, double-logging
// the request) and answered 502 "All providers failed" instead of our own 400.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { stubPublicDns } from '../helpers/dns.js';

beforeEach(() => stubPublicDns());

const realFetch = globalThis.fetch;

let server: Server;
let baseUrl: string;
let token: string;
let fetchMock: ReturnType<typeof vi.fn>;

function seedCustomFamily(): void {
  const secret = encrypt('custom-test-key');
  const keyId = Number(getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, enabled, status, base_url)
    VALUES ('custom', 'test', ?, ?, ?, 1, 'healthy', 'http://embed.test/v1')
  `).run(secret.encrypted, secret.iv, secret.authTag).lastInsertRowid);
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES ('test-embed', 'custom', 'test-embed', 'Test Embed', 2, 1, 1, '', ?)
  `).run(keyId);
}

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns();
  token = getUnifiedApiKey();
  seedCustomFamily();
  server = createApp().listen(0, '127.0.0.1');
  await once(server, 'listening');
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  fetchMock = vi.fn(async () => new Response(JSON.stringify({
    data: [{ index: 0, embedding: [0.1, 0.2] }],
    usage: { prompt_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
});

async function embed(body: Record<string, unknown>) {
  return realFetch(`${baseUrl}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'test-embed', ...body }),
  });
}

function requestRows() {
  return getDb().prepare('SELECT status FROM requests ORDER BY id').all() as { status: string }[];
}

describe('empty embeddings input (#658)', () => {
  it.each([
    ['empty array', []],
    ['array with an empty string', ['']],
    ['empty string', ''],
    ['whitespace-only string', '   '],
  ])('rejects %s with 400, no upstream call and no request rows', async (_label, input) => {
    const res = await embed({ input });
    expect(res.status).toBe(400);
    const body = await res.json() as { error: { type: string; message: string } };
    expect(body.error.type).toBe('invalid_request_error');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestRows()).toEqual([]);
  });

  it('still serves a valid input and logs exactly one success row', async () => {
    const res = await embed({ input: ['hello'] });
    expect(res.status).toBe(200);
    const body = await res.json() as { data: { embedding: number[] }[] };
    expect(body.data).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(requestRows()).toEqual([{ status: 'success' }]);
  });

  it('rejects an empty Ollama /api/embed input with 400 and no upstream call', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const res = await realFetch(`${baseUrl}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test-embed', input: [] }),
    });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestRows()).toEqual([]);
  });

  it('rejects an empty legacy /api/embeddings prompt with 400 and no upstream call', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const res = await realFetch(`${baseUrl}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'test-embed', prompt: '' }),
    });
    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(requestRows()).toEqual([]);
  });
});
