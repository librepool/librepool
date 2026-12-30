import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { stubPublicDns } from '../helpers/dns.js';

function addKey(platform: string, raw: string) {
  const secret = encrypt(raw);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag);
}

describe('fixed-width embedding providers reject dimensions overrides before dispatch', () => {
  beforeEach(() => {
    stubPublicDns();
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    getDb().close();
  });

  it('rejects a Cohere dimension override without spending a call', async () => {
    addKey('cohere', 'cohere-test-key');
    getDb().prepare("UPDATE embedding_models SET enabled = 1 WHERE platform = 'cohere'").run();
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unexpected dispatch', { status: 500 }));

    await expect(runEmbeddings('embed-v4.0', ['hello'], 256))
      .rejects.toThrow(/Cohere does not support an embedding dimension override/);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a Hugging Face dimension override without spending a call', async () => {
    addKey('huggingface', 'hf-test-key');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unexpected dispatch', { status: 500 }));

    await expect(runEmbeddings('bge-m3', ['hello'], 256))
      .rejects.toThrow(/Hugging Face does not support an embedding dimension override/);

    expect(fetch).not.toHaveBeenCalled();
  });

  it('rejects a regular Cloudflare dimension override without spending a call', async () => {
    addKey('cloudflare', 'acct-123:cf-test-token');
    const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('unexpected dispatch', { status: 500 }));

    await expect(runEmbeddings('bge-m3', ['hello'], 256))
      .rejects.toThrow(/Cloudflare does not support an embedding dimension override/);

    expect(fetch).not.toHaveBeenCalled();
  });
});
