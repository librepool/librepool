// #1103: an OpenAI-shaped embeddings response whose `index` fields are not a
// permutation of 0..n-1 (duplicates, gaps) used to pass the count/width checks
// and come back to the caller positionally sorted: input 0 silently received
// input 1's vector. Every platform must reject that with a 502 so the chain
// fails over, while responses that omit `index` keep the positional behaviour.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { once } from 'node:events';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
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

function upstream(data: unknown) {
  return vi.fn(async () => new Response(JSON.stringify({
    data,
    usage: { prompt_tokens: 1 },
  }), { status: 200, headers: { 'content-type': 'application/json' } })) as unknown as typeof fetch;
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
  fetchMock = vi.fn();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  await new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve())));
});

async function embed(input: string[]) {
  const res = await realFetch(`${baseUrl}/v1/embeddings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'test-embed', input }),
  });
  return { status: res.status, body: await res.json() as { data?: { embedding: number[] }[]; error?: { message: string } } };
}

function requestRows() {
  return getDb().prepare('SELECT status FROM requests ORDER BY id').all() as { status: string }[];
}

describe('embeddings index alignment (#1103)', () => {
  it('rejects duplicate indices with a 502 and logs no success row', async () => {
    globalThis.fetch = upstream([
      { index: 1, embedding: [9, 9] },
      { index: 1, embedding: [1, 1] },
    ]);

    const res = await embed(['a', 'b']);
    expect(res.status).toBe(502);
    expect(res.body.error?.message).toMatch(/mismatched or malformed embeddings/);
    expect(requestRows()).toEqual([{ status: 'error' }]);
  });

  it('rejects gapped indices with a 502', async () => {
    globalThis.fetch = upstream([
      { index: 0, embedding: [1, 1] },
      { index: 2, embedding: [9, 9] },
    ]);

    expect((await embed(['a', 'b'])).status).toBe(502);
    expect(requestRows()).toEqual([{ status: 'error' }]);
  });

  it('rejects a mixed present/missing index response with a 502', async () => {
    globalThis.fetch = upstream([
      { index: 0, embedding: [1, 1] },
      { embedding: [9, 9] },
    ]);

    expect((await embed(['a', 'b'])).status).toBe(502);
    expect(requestRows()).toEqual([{ status: 'error' }]);
  });

  it('rejects non-integer indices with a 502', async () => {
    globalThis.fetch = upstream([
      { index: 0, embedding: [1, 1] },
      { index: 0.5, embedding: [9, 9] },
    ]);

    expect((await embed(['a', 'b'])).status).toBe(502);
  });

  it('orders vectors by index for a valid out-of-order response', async () => {
    globalThis.fetch = upstream([
      { index: 1, embedding: [2, 2] },
      { index: 0, embedding: [1, 1] },
    ]);

    const res = await embed(['a', 'b']);
    expect(res.status).toBe(200);
    expect(res.body.data?.map(d => d.embedding)).toEqual([[1, 1], [2, 2]]);
    expect(requestRows()).toEqual([{ status: 'success' }]);
  });

  it('keeps positional behaviour when no item carries an index', async () => {
    globalThis.fetch = upstream([
      { embedding: [1, 1] },
      { embedding: [2, 2] },
    ]);

    const res = await embed(['a', 'b']);
    expect(res.status).toBe(200);
    expect(res.body.data?.map(d => d.embedding)).toEqual([[1, 1], [2, 2]]);
    expect(requestRows()).toEqual([{ status: 'success' }]);
  });
});
