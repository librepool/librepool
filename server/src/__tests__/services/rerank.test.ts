import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { runRerank, RerankError } from '../../services/rerank.js';
import { stubPublicDns } from '../helpers/dns.js';

// Mutable so the scope tests can hand the service different key rows.
let mockRows: Array<{ id: number; platform: string; base_url: string | null; encrypted_key: string; iv: string; auth_tag: string; model_scope_json?: string | null }> = [
  // cohere first in insertion order; the service must still try the
  // custom endpoint first.
  { id: 1, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
  { id: 2, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
  // a custom row without a base_url is not a candidate
  { id: 3, platform: 'custom', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
];

vi.mock('../../db/index.js', () => ({
  getDb: () => ({
    prepare: () => ({
      all: () => mockRows,
      // The monthly-budget gate (#1158) reads api_keys caps and the ledger;
      // no rows here means every key is uncapped (0 = unlimited).
      get: () => undefined,
    }),
  }),
}));
vi.mock('../../lib/crypto.js', () => ({
  decrypt: () => 'test-key',
}));

const ok = (results: unknown) => new Response(JSON.stringify({ results }), { status: 200 });

describe('runRerank', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    // Fake relay hosts must resolve for the URL guard (#1875).
    stubPublicDns();
  });

  it('walks candidates custom-first and takes the first success', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(new Response('boom', { status: 500 }))
      .mockResolvedValueOnce(ok([{ index: 1, relevance_score: 0.9 }]));
    const out = await runRerank(undefined, 'q', ['a', 'b'], 1);
    expect((fetch.mock.calls[0][0] as string)).toBe('https://relay.example/v1/rerank');
    expect(out.platform).toBe('cohere');
    expect(out.results).toEqual([{ index: 1, relevanceScore: 0.9, document: 'b' }]);
  });

  it('rejects an out-of-range index and reports chain exhaustion', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(ok([{ index: 9, relevance_score: 1 }]));
    await expect(runRerank(undefined, 'q', ['a'])).rejects.toBeInstanceOf(RerankError);
  });

  it('never picks a key scoped to a different model (#657)', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok([{ index: 0, relevance_score: 1 }]));
    mockRows = [
      // scoped to a chat model — must be skipped for the default rerank model
      { id: 4, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a', model_scope_json: '["llama-3.1-8b"]' },
      { id: 5, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    ];
    const out = await runRerank(undefined, 'q', ['a']);
    expect(out.platform).toBe('cohere');
    // Only the unscoped key may be called — one attempt, not two.
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('serves a requested model through a key scoped exactly to it', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(ok([{ index: 0, relevance_score: 1 }]));
    mockRows = [
      { id: 6, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a', model_scope_json: '["rerank-v3.5"]' },
    ];
    const out = await runRerank('rerank-v3.5', 'q', ['a']);
    expect(out.modelId).toBe('rerank-v3.5');
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('reports no capable key (503) when every key is scoped out', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    mockRows = [
      { id: 7, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a', model_scope_json: '["some-other-model"]' },
    ];
    await expect(runRerank(undefined, 'q', ['a'])).rejects.toMatchObject({ status: 503 });
    expect(fetch).not.toHaveBeenCalled();
  });
});

// #1879: custom rerank endpoints get the same request-time URL guard and
// redirect refusal as chat and embeddings, so the stored bearer key can never
// be sent to a metadata address or a redirect target.
describe('runRerank custom URL guard (#1879)', () => {
  const saved = mockRows;
  beforeEach(() => {
    vi.restoreAllMocks();
    stubPublicDns();
  });
  afterEach(() => { mockRows = saved; });

  it('never sends the key to a custom base URL on a metadata address', async () => {
    mockRows = [{ id: 8, platform: 'custom', base_url: 'http://169.254.169.254/latest', encrypted_key: 'e', iv: 'i', auth_tag: 'a' }];
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runRerank(undefined, 'q', ['a'])).rejects.toThrow(/metadata/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never sends the key to a custom host that resolves to a metadata address', async () => {
    stubPublicDns('169.254.169.254');
    mockRows = [{ id: 9, platform: 'custom', base_url: 'https://rebind.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' }];
    const fetch = vi.spyOn(global, 'fetch');
    await expect(runRerank(undefined, 'q', ['a'])).rejects.toThrow(/metadata/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a redirect from a custom rerank endpoint instead of following it', async () => {
    mockRows = [{ id: 10, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' }];
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/' } }));
    await expect(runRerank(undefined, 'q', ['a'])).rejects.toThrow(/redirect/);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect((fetch.mock.calls[0][1] as RequestInit).redirect).toBe('manual');
  });
});

// #1073: a misbehaving relay must not leak through duplicate indices, string
// (or non-finite) scores, or more hits than the caller asked for; an answer
// with no valid hit is a malformed response so the chain moves on.
describe('runRerank upstream hit validation (#1073)', () => {
  const defaultRows = [
    { id: 1, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 2, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 3, platform: 'custom', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
  ];
  beforeEach(() => { vi.restoreAllMocks(); stubPublicDns('93.184.216.34'); mockRows = defaultRows; });
  afterEach(() => { mockRows = defaultRows; });

  it('drops duplicate indices and string scores and returns at most top_n hits', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(ok([
      { index: 0, relevance_score: '0.9' },
      { index: 0, relevance_score: 0.8 },
      { index: 1, relevance_score: -5 },
    ]));

    const out = await runRerank(undefined, 'q', ['a', 'b'], 1);

    expect(out.results).toHaveLength(1);
    // The string score is rejected, so the duplicate numeric hit wins.
    expect(out.results[0]).toEqual({ index: 0, relevanceScore: 0.8, document: 'a' });
  });

  it('keeps the highest score per document when a relay repeats an index', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(ok([
      { index: 0, relevance_score: 0.1 },
      { index: 0, relevance_score: 0.7 },
    ]));

    const out = await runRerank(undefined, 'q', ['a'], 2);

    expect(out.results).toEqual([{ index: 0, relevanceScore: 0.7, document: 'a' }]);
  });

  it('sorts by relevance before truncating so the best hit survives top_n', async () => {
    // Custom endpoint is tried first; give it out-of-order hits.
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(ok([
      { index: 1, relevance_score: 0.1 },
      { index: 0, relevance_score: 0.9 },
    ]));

    const out = await runRerank(undefined, 'q', ['a', 'b'], 1);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(out.platform).toBe('custom');
    expect(out.results).toEqual([{ index: 0, relevanceScore: 0.9, document: 'a' }]);
  });

  // #1138: the hit text must be the caller's own document, whichever shape the
  // relay echoes it in — an object `{ text }`, a bare string, or nothing at all.
  it('returns the client document instead of the relay-echoed text (#1138)', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(ok([{ index: 0, relevance_score: 0.9, document: { text: 'WRONG-TEXT' } }]))
      .mockResolvedValueOnce(ok([{ index: 0, relevance_score: 0.9, document: 'WRONG-TEXT' }]))
      .mockResolvedValueOnce(ok([{ index: 0, relevance_score: 0.9 }]));

    for (let attempt = 0; attempt < 3; attempt++) {
      const out = await runRerank(undefined, 'q', ['the-real-document'], 1);
      expect(out.results).toEqual([{ index: 0, relevanceScore: 0.9, document: 'the-real-document' }]);
    }
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it('rejects non-finite scores', async () => {
    // null is not a number and 1e999 parses to Infinity, so no hit survives
    // validation and the (single-provider) chain fails with a 502.
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response('{"results":[{"index":0,"relevance_score":null},{"index":1,"relevance_score":1e999}]}', { status: 200 })
    );

    await expect(runRerank(undefined, 'q', ['a', 'b'], 2)).rejects.toMatchObject({ status: 502 });
  });

  it('falls through to the next provider when every hit is invalid', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(ok([
        { index: 0, relevance_score: 'high' },
        { index: 9, relevance_score: 1 },
      ]))
      .mockResolvedValueOnce(ok([{ index: 1, relevance_score: 0.5 }]));

    const out = await runRerank(undefined, 'q', ['a', 'b'], 1);

    expect(fetch).toHaveBeenCalledTimes(2);
    expect(out.platform).toBe('cohere');
    expect(out.results).toEqual([{ index: 1, relevanceScore: 0.5, document: 'b' }]);
  });

  it('fails the chain with 502 when no provider returns a valid hit', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(ok([{ index: 0, relevance_score: 'high' }]));

    await expect(runRerank(undefined, 'q', ['a'])).rejects.toMatchObject({ status: 502 });
  });
});

// #187: generic rerank success bodies are byte-capped so a hostile custom
// endpoint cannot stream an unbounded JSON document into memory.
describe('runRerank success body cap (#187)', () => {
  beforeEach(() => { vi.restoreAllMocks(); stubPublicDns('93.184.216.34'); });
  afterEach(() => { mockRows = [
    { id: 1, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 2, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 3, platform: 'custom', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
  ]; });

  it('stops reading an oversized success body and fails the attempt at the cap', async () => {
    let pulls = 0, cancelled = false;
    const chunk = new Uint8Array(512 * 1024).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 20) { controller.close(); return; }
        pulls += 1; controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    mockRows = [{ id: 21, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' }];
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }));

    await expect(runRerank(undefined, 'q', ['a'])).rejects.toMatchObject({ status: 502 });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(10);
  });
});

// #93: non-OK rerank error bodies are read through the same byte cap so a
// hostile relay cannot force the process to buffer an unbounded error page.
describe('runRerank error body cap (#93)', () => {
  const defaultRows = [
    { id: 1, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 2, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 3, platform: 'custom', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
  ];
  beforeEach(() => {
    vi.restoreAllMocks();
    stubPublicDns('93.184.216.34');
    mockRows = [{ id: 22, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' }];
  });
  afterEach(() => { mockRows = defaultRows; });

  it('truncates an oversized error body and cancels the stream', async () => {
    const chunk = new Uint8Array(16 * 1024).fill(69);
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 20) { controller.close(); return; }
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    vi.spyOn(global, 'fetch').mockResolvedValue(
      new Response(stream, { status: 500, headers: { 'content-type': 'text/plain' } }),
    );

    const err = await runRerank(undefined, 'q', ['a']).catch(e => e);

    expect(err).toBeInstanceOf(RerankError);
    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toMatch(/EEEE/);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(5);
  });
});

// #85: non-JSON 200 bodies from a rerank provider become a typed 502 naming the
// provider instead of surfacing the JSON parser's message.
describe('runRerank non-JSON 200 responses (#85)', () => {
  const defaultRows = [
    { id: 1, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 2, platform: 'custom', base_url: 'https://relay.example/v1', encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
    { id: 3, platform: 'custom', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' },
  ];
  beforeEach(() => {
    vi.restoreAllMocks();
    stubPublicDns('93.184.216.34');
    mockRows = [{ id: 31, platform: 'cohere', base_url: null, encrypted_key: 'e', iv: 'i', auth_tag: 'a' }];
  });
  afterEach(() => { mockRows = defaultRows; });

  it.each([
    ['HTML', '<!DOCTYPE html><html><body>gateway error</body></html>'],
    ['truncated JSON', '{"results":[{"index":0'],
  ])('classifies a non-JSON %s rerank 200 as a typed 502 naming the provider', async (_kind, body) => {
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }));

    const err = await runRerank(undefined, 'q', ['a']).catch(e => e);

    expect(err).toBeInstanceOf(RerankError);
    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toMatch(/cohere/i);
    expect(err.message).toMatch(/non-JSON/i);
    expect(err.message).not.toMatch(/Unexpected token|Unexpected end of JSON|JSON at position/);
  });
});
