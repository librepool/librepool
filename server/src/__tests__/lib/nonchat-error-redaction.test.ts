import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runSearch } from '../../services/search.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runRerank } from '../../services/rerank.js';
import { runImageGeneration } from '../../services/media.js';
import { runModerations } from '../../services/moderation.js';
import { seedSearchEngines } from '../helpers/search-engines.js';
import { stubPublicDns } from '../helpers/dns.js';

// #425: the chat surfaces pass provider error text through
// sanitizeProviderErrorMessage before it reaches `requests.error`, but the
// search / embeddings / rerank loggers stored `upstream <status>: <body>`
// verbatim — so a relay that echoes its own Authorization header or a URL with
// a credential in the query persisted the secret for the 90-day analytics
// window and rendered it in the dashboard.

// Assembled at runtime: a literal vendor-shaped key in a source file is
// indistinguishable from a real leak to push protection (see log-redaction).
const ECHOED_KEY = `sk-or-v1-${'0123456789abcdef'.repeat(4)}`;
const SECRET_URL = 'https://relay.example/v1?token=super-secret-token';

const realFetch = globalThis.fetch;

function addKey(platform: string, baseUrl: string | null = null): number {
  const { encrypted, iv, authTag } = encrypt(`${platform}-test-key`);
  const row = baseUrl
    ? getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
        VALUES (?, 'test', ?, ?, ?, 'healthy', 1, ?)
      `).run(platform, encrypted, iv, authTag, baseUrl)
    : getDb().prepare(`
        INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
        VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
      `).run(platform, encrypted, iv, authTag);
  return Number(row.lastInsertRowid);
}

/** A 401 body that echoes the credential and a URL carrying a query token. */
const echoingError = () => new Response(
  JSON.stringify({ error: `Invalid token: Bearer ${ECHOED_KEY} for ${SECRET_URL}` }),
  { status: 401 },
);

function errorRows(requestType: string): Array<{ error: string }> {
  return getDb().prepare(
    'SELECT error FROM requests WHERE request_type = ? AND status = \'error\'',
  ).all(requestType) as Array<{ error: string }>;
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  stubPublicDns();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
});

describe('non-chat error rows are redacted (#425)', () => {
  it('search stores neither an echoed bearer token nor a URL credential', async () => {
    seedSearchEngines();
    addKey('exa');
    globalThis.fetch = vi.fn(async () => echoingError()) as unknown as typeof fetch;

    const err = await runSearch('q').catch(e => e) as Error;
    expect(err.message).not.toContain(ECHOED_KEY);
    expect(err.message).not.toContain('super-secret-token');

    const rows = errorRows('search');
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toContain('401');
    expect(rows[0].error).not.toContain(ECHOED_KEY);
    expect(rows[0].error).not.toContain('super-secret-token');
  });

  it('embeddings store neither an echoed bearer token nor a URL credential', async () => {
    const keyId = addKey('custom', 'https://relay.example/v1');
    const db = getDb();
    db.prepare(`INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
      VALUES ('redaction-test', 'custom', 'embed-small', 'Embed Small', 8, 1, 1, '', ?)`).run(keyId);
    globalThis.fetch = vi.fn(async () => echoingError()) as unknown as typeof fetch;

    const err = await runEmbeddings('redaction-test', ['hello']).catch(e => e) as Error;
    expect(err.message).not.toContain(ECHOED_KEY);
    expect(err.message).not.toContain('super-secret-token');

    const rows = errorRows('embedding');
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toContain('401');
    expect(rows[0].error).not.toContain(ECHOED_KEY);
    expect(rows[0].error).not.toContain('super-secret-token');
  });

  it('rerank stores neither an echoed bearer token nor a URL credential', async () => {
    addKey('cohere');
    globalThis.fetch = vi.fn(async () => echoingError()) as unknown as typeof fetch;

    const err = await runRerank(undefined, 'q', ['a'], 1).catch(e => e) as Error;
    expect(err.message).not.toContain(ECHOED_KEY);
    expect(err.message).not.toContain('super-secret-token');

    const rows = errorRows('rerank');
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toContain('401');
    expect(rows[0].error).not.toContain(ECHOED_KEY);
    expect(rows[0].error).not.toContain('super-secret-token');
  });

  it('media errors and rows omit an echoed bearer token and URL credential (#459)', async () => {
    const keyId = addKey('custom', 'https://relay.example/v1');
    getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
      VALUES ('custom', 'redaction-image', 'Redaction Image', 'image', 1, 1, '', ?)`).run(keyId);
    globalThis.fetch = vi.fn(async () => echoingError()) as unknown as typeof fetch;

    const err = await runImageGeneration('redaction-image', { prompt: 'x' }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain(ECHOED_KEY);
    expect(err.message).not.toContain('super-secret-token');

    const rows = errorRows('image');
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toContain('401');
    expect(rows[0].error).not.toContain(ECHOED_KEY);
    expect(rows[0].error).not.toContain('super-secret-token');
  });

  it('moderation errors and rows omit an echoed bearer token and URL credential (#459)', async () => {
    addKey('openai');
    globalThis.fetch = vi.fn(async () => echoingError()) as unknown as typeof fetch;

    const err = await runModerations(undefined, ['hello']).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err.message).not.toContain(ECHOED_KEY);
    expect(err.message).not.toContain('super-secret-token');

    const rows = errorRows('moderation');
    expect(rows).toHaveLength(1);
    expect(rows[0].error).toContain('401');
    expect(rows[0].error).not.toContain(ECHOED_KEY);
    expect(rows[0].error).not.toContain('super-secret-token');
  });
});
