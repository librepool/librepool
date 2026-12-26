// Cohere's native /v2/embed endpoint is asymmetric: `search_query` and
// `search_document` embed into different vector spaces. The adapter used to
// hardcode `search_document`, so a client that asked for the query side (the
// `input_type: 'search_query'` / `'query'` dialects clientEmbeddingInputType
// understands) silently got document-side vectors and its searches never
// matched the index built through the same gateway (#1067).
//
// These pin the mapping and the backward-compatible default: a request that
// says nothing still embeds as a document, exactly as before.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockedFunction } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { runEmbeddings, clientEmbeddingInputType } from '../../services/embeddings.js';
import { stubPublicDns } from '../helpers/dns.js';

beforeEach(() => stubPublicDns());

const realFetch = globalThis.fetch;

function addCohereKey(raw = 'cohere-test-key') {
  const { encrypted, iv, authTag } = encrypt(raw);
  getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('cohere', 'test', ?, ?, ?, 'healthy', 1)
  `).run(encrypted, iv, authTag);
  // The seeded cohere row ships disabled because its quota is shared with
  // chat; enable it in memory so the family is dispatchable.
  getDb().prepare("UPDATE embedding_models SET enabled = 1 WHERE platform = 'cohere'").run();
}

function cohereEmbeddingResponse(dims: number) {
  return new Response(JSON.stringify({
    embeddings: { float: [Array(dims).fill(0.1)] },
    meta: { billed_units: { input_tokens: 3 } },
  }), { status: 200, headers: { 'Content-Type': 'application/json' } });
}

function mockFetch(impl: typeof fetch): MockedFunction<typeof fetch> {
  const m = vi.fn(impl) as MockedFunction<typeof fetch>;
  globalThis.fetch = m as unknown as typeof fetch;
  return m;
}

function sentBody(call: unknown[]): Record<string, unknown> {
  return JSON.parse(String((call[1] as RequestInit).body));
}

describe('cohere embeddings input_type (#1067)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    addCohereKey();
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it.each(['query', 'search_query'])('maps the client hint %s to search_query', async (hint) => {
    const fetchMock = mockFetch(async () => cohereEmbeddingResponse(1536));

    // The client speaks both dialects; proxy.ts normalises whichever arrives
    // through clientEmbeddingInputType, so run the hint through the same door
    // runEmbeddings is actually handed instead of hardcoding one.
    await runEmbeddings('embed-v4.0', ['how do I reset my password?'], undefined, clientEmbeddingInputType(hint), undefined);

    expect(sentBody(fetchMock.mock.calls[0])).toMatchObject({
      model: 'embed-v4.0',
      texts: ['how do I reset my password?'],
      input_type: 'search_query',
    });
  });

  it('maps the passage hint to search_document', async () => {
    const fetchMock = mockFetch(async () => cohereEmbeddingResponse(1536));

    await runEmbeddings('embed-v4.0', ['reset instructions'], undefined, 'passage', undefined);

    expect(sentBody(fetchMock.mock.calls[0])).toMatchObject({ input_type: 'search_document' });
  });

  it('keeps search_document when the client sends no hint', async () => {
    const fetchMock = mockFetch(async () => cohereEmbeddingResponse(1536));

    await runEmbeddings('embed-v4.0', ['index this document'], undefined, undefined, undefined);

    expect(sentBody(fetchMock.mock.calls[0])).toMatchObject({ input_type: 'search_document' });
  });

  it.each([-1000, 'bogus', 1.5, 1e20])('ignores invalid billed_units.input_tokens %j and falls back to the estimate', async badTokens => {
    mockFetch(async () => new Response(JSON.stringify({
      embeddings: { float: [Array(1536).fill(0.1)] },
      meta: { billed_units: { input_tokens: badTokens } },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));

    // "hello" estimates to ceil(5 / 4) = 2 tokens.
    await expect(runEmbeddings('embed-v4.0', ['hello'])).resolves.toMatchObject({ inputTokens: 2 });
    expect(getDb().prepare(`SELECT input_tokens FROM requests
      WHERE platform = 'cohere' AND model_id = 'embed-v4.0' AND request_type = 'embedding'`)
    .all()).toEqual([{ input_tokens: 2 }]);
  });
});
