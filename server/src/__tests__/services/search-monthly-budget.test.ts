import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runSearch, SearchError } from '../../services/search.js';
import { seedSearchEngines } from '../helpers/search-engines.js';
import { stubPublicDns } from '../helpers/dns.js';

beforeEach(() => stubPublicDns());
const realFetch = globalThis.fetch;

describe('search reserves its estimated tokens against the monthly cap (#497)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedSearchEngines();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('rejects a concurrent search with 429 while the first reservation is in flight', async () => {
    const { encrypted, iv, authTag } = encrypt('exa-test-key');
    const keyId = Number(getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, monthly_token_cap)
      VALUES ('exa', 'test', ?, ?, ?, 'healthy', 1, 100)
    `).run(encrypted, iv, authTag).lastInsertRowid);
    getDb().prepare('INSERT INTO key_monthly_usage (key_id, month, requests, tokens) VALUES (?, ?, 1, 30)')
      .run(keyId, new Date().toISOString().slice(0, 7));

    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const fetch = vi.spyOn(global, 'fetch').mockImplementation(async () => {
      await gate;
      return new Response(JSON.stringify({ results: [{ title: 'A', url: 'https://a', text: 'alpha' }] }), { status: 200 });
    });

    const query = 'q'.repeat(240); // estTokens = 60
    const first = runSearch(query);
    await Promise.resolve();
    const second = await runSearch(query).catch(e => e);
    expect(second).toBeInstanceOf(SearchError);
    expect(second.status).toBe(429);
    expect(fetch).toHaveBeenCalledTimes(1);
    release();
    await expect(first).resolves.toMatchObject({ provider: 'exa' });
  });
});
