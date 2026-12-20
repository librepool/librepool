// #320: a per-key model scope (#657) must be honoured by every non-chat
// surface, not just custom endpoints: credential selection, probes,
// availability checks and dashboard key counts.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { once } from 'node:events';
import type { Express } from 'express';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runImageGeneration, runSpeech } from '../../services/media.js';
import { runSearch, searchAvailable, searchStatus } from '../../services/search.js';
import { runDecision, decisionsAvailable, listDecisionModels, DecisionError } from '../../services/decision.js';
import { selectProbeCandidates } from '../../services/model-probe.js';
import { reserveProviderCredential } from '../../services/provider-credential.js';
import { applyCatalog } from '../../services/catalog-sync.js';
import { createApp } from '../../app.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { seedSearchEngines } from '../helpers/search-engines.js';
import { seedDecisionModels } from '../helpers/decision-models.js';
import { stubPublicDns } from '../helpers/dns.js';

const realFetch = globalThis.fetch;

function addKey(
  platform: string,
  raw: string,
  scope: string[] | string | null,
  baseUrl: string | null = null,
): number {
  const { encrypted, iv, authTag } = encrypt(raw);
  const scopeJson = scope == null ? null : typeof scope === 'string' ? scope : JSON.stringify(scope);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url, model_scope_json)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1, ?, ?)
  `).run(platform, encrypted, iv, authTag, baseUrl, scopeJson);
  return Number(row.lastInsertRowid);
}

function addMedia(platform: string, modelId: string, modality: string, keyId: number | null = null): void {
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
    VALUES (?, ?, ?, ?, 1, 1, '', ?)
  `).run(platform, modelId, modelId, modality, keyId);
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const REQUEST = {
  state: 'Write a Python function that merges two sorted lists.',
  questions: {
    tier: { type: 'choice' as const, instructions: 'Which tier should answer?', criteria: { light: 'chat', code: 'coding' } },
  },
};
const ANSWERS = { tier: { type: 'choice', choice: 'code', probabilities: { light: 0.02, code: 0.98 }, confidence: 0.96 } };

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  clearAllCooldowns();
  stubPublicDns();
});

afterEach(() => {
  globalThis.fetch = realFetch;
  vi.restoreAllMocks();
  delete process.env.LIVE_SIGNAL_PROBE_DISABLED;
});

describe('credential picker scope on built-in platforms (#320)', () => {
  it('skips a scoped-out built-in key and picks a scoped-in one', () => {
    addKey('google', 'scoped-out', ['some-other-model']);
    expect(reserveProviderCredential({ platform: 'google', model_id: 'target-model' }, 0).credential).toBeNull();

    const inScope = addKey('google', 'scoped-in', ['target-model']);
    const reserved = reserveProviderCredential({ platform: 'google', model_id: 'target-model' }, 0).credential;
    expect(reserved?.id).toBe(inScope);
    expect(reserved?.key).toBe('scoped-in');
    reserved?.release();
  });
});

describe('embeddings scope (#320)', () => {
  it('does not use a built-in key scoped to another model, and uses a scoped-in key', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label)
      VALUES ('scope-embed', 'cohere', 'embed-scope-v9', 'Embed', 2, 1, 1, '')`).run();
    addKey('cohere', 'scoped-out', ['chat-only-model']);

    let fetchMock = vi.fn(async () => {
      throw new Error('must not call upstream');
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(runEmbeddings('scope-embed', ['hello'])).rejects.toMatchObject({ status: 502 });
    expect(fetchMock).not.toHaveBeenCalled();

    addKey('cohere', 'scoped-in', ['embed-scope-v9']);
    fetchMock = vi.fn(async () => json({
      embeddings: { float: [[0.1, 0.2]] },
      meta: { billed_units: { input_tokens: 2 } },
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await runEmbeddings('scope-embed', ['hello']);
    expect(out).toMatchObject({ platform: 'cohere', dimensions: 2 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get('Authorization'))
      .toBe('Bearer scoped-in');
  });
});

describe('media scope (#320)', () => {
  it('image generation skips a scoped-out built-in key and uses a scoped-in key', async () => {
    addMedia('nvidia', 'black-forest-labs/flux.1-schnell', 'image');
    addKey('nvidia', 'scoped-out', ['other-image-model']);

    let fetchMock = vi.fn(async () => {
      throw new Error('must not call upstream');
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(runImageGeneration('black-forest-labs/flux.1-schnell', { prompt: 'a cat' }))
      .rejects.toMatchObject({ status: 502 });
    expect(fetchMock).not.toHaveBeenCalled();

    addKey('nvidia', 'scoped-in', ['black-forest-labs/flux.1-schnell']);
    fetchMock = vi.fn(async () => json({ artifacts: [{ base64: 'AAAA' }] }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await runImageGeneration('black-forest-labs/flux.1-schnell', { prompt: 'a cat' });
    expect(out).toMatchObject({ platform: 'nvidia', images: [{ b64_json: 'AAAA' }] });
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get('Authorization'))
      .toBe('Bearer scoped-in');
  });

  it('speech skips a scoped-out built-in key and uses a scoped-in key', async () => {
    addMedia('speechify', 'simba-3.0', 'audio');
    addKey('speechify', 'scoped-out', ['other-speech-model']);

    let fetchMock = vi.fn(async () => {
      throw new Error('must not call upstream');
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(runSpeech('simba-3.0', { input: 'Hello', voice: 'alloy' }))
      .rejects.toMatchObject({ status: 502 });
    expect(fetchMock).not.toHaveBeenCalled();

    addKey('speechify', 'scoped-in', ['simba-3.0']);
    const audio = Buffer.from('ID3test-audio');
    fetchMock = vi.fn(async () => json({
      audio_data: audio.toString('base64'), audio_format: 'mp3', billable_characters_count: 5,
    }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await runSpeech('simba-3.0', { input: 'Hello', voice: 'alloy' });
    expect(out.audio).toEqual(audio);
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get('Authorization'))
      .toBe('Bearer scoped-in');
  });
});

describe('search scope (#320)', () => {
  beforeEach(() => {
    seedSearchEngines();
  });

  it('availability, status and search skip a scoped-out key and use a scoped-in key', async () => {
    addKey('tavily', 'scoped-out', ['other-engine']);
    const availableBefore = searchAvailable();
    const statusBefore = searchStatus();
    const tavilyBefore = statusBefore.engines.find(e => e.engine === 'tavily-search');

    const searchMock = vi.fn(async () => {
      throw new Error('must not call upstream');
    });
    globalThis.fetch = searchMock as unknown as typeof fetch;
    await expect(runSearch('q', { engine: 'tavily-search' }))
      .rejects.toMatchObject({ status: 503, code: 'no_search_keys' });
    expect(searchMock).not.toHaveBeenCalled();

    addKey('tavily', 'scoped-in', ['tavily-search']);
    expect(searchAvailable()).toBe(true);
    expect(searchStatus().engines.find(e => e.engine === 'tavily-search')?.state).toBe('ready');

    const fetchMock = vi.fn(async () => json({ results: [{ title: 'T', url: 'https://t', content: 'c' }] }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await runSearch('q', { engine: 'tavily-search' });
    expect(out).toMatchObject({ provider: 'tavily', engine: 'tavily-search' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get('Authorization'))
      .toBe('Bearer scoped-in');

    // Pin the regressions this test guards: scoped-out state must not be ready.
    expect(availableBefore).toBe(false);
    expect(tavilyBefore?.state).not.toBe('ready');
  });

  it('searchStatus reports a custom relay whose bound key is scoped out as lacking a usable key', () => {
    const keyId = addKey('custom', 'scoped-relay-key', ['other-engine'], 'https://relay.example/v1');
    getDb().prepare(`
      INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, endpoint_scope)
      VALUES ('custom', 'my-relay', 'my-relay', 'search', 0, 1, '', ?, 'https://relay.example/v1')
    `).run(keyId);
    expect(searchStatus().engines.find(e => e.engine === 'my-relay')?.state).toBe('needs_key');
    expect(searchAvailable()).toBe(false);
  });
});

describe('decision scope (#320)', () => {
  beforeEach(() => {
    seedDecisionModels();
  });

  it('built-in decision routing, availability and counts honour key scope', async () => {
    addKey('cloudflare', 'scoped-out-account:scoped-out-token', ['other-decision-model']);
    let fetchMock = vi.fn(async () => {
      throw new Error('must not call upstream');
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash' }))
      .rejects.toMatchObject({ status: 503, code: 'no_decision_keys' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(decisionsAvailable()).toBe(false);
    expect(listDecisionModels().find(m => m.modelId === '@cf/cloudflare/clef-flash'))
      .toMatchObject({ keyCount: 0, healthyKeyCount: 0 });

    addKey('cloudflare', 'acct:tok', ['@cf/cloudflare/clef-flash']);
    fetchMock = vi.fn(async () => json({ success: true, result: { answers: ANSWERS, usage: { input_tokens: 10 } } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash' });
    expect(out).toMatchObject({ model: '@cf/cloudflare/clef-flash', provider: 'cloudflare' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(decisionsAvailable()).toBe(true);
    expect(listDecisionModels().find(m => m.modelId === '@cf/cloudflare/clef-flash'))
      .toMatchObject({ keyCount: 1, healthyKeyCount: 1 });
  });

  it('a custom decision endpoint skips a key scoped to another model and uses the in-scope sibling', async () => {
    // A public documentation IP the URL guard accepts as a custom endpoint.
    stubPublicDns('93.184.216.34');
    const baseUrl = 'https://decide.example.com/v1';
    const outOfScope = addKey('custom', 'scoped-out-custom', ['some-chat-model'], baseUrl);
    addMedia('custom', 'my-decider', 'decision', outOfScope);

    let fetchMock = vi.fn(async () => {
      throw new Error('must not call upstream');
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    await expect(runDecision(REQUEST, { model: 'my-decider' })).rejects.toBeInstanceOf(DecisionError);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(decisionsAvailable()).toBe(false);

    addKey('custom', 'scoped-in-custom', ['my-decider'], baseUrl);
    fetchMock = vi.fn(async () => json({ decision: 'code', confidence: 0.9, reasoning: 'stack trace' }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;
    const out = await runDecision(REQUEST, { model: 'my-decider' });
    expect(out).toMatchObject({ provider: 'custom', model: 'my-decider' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(new Headers((fetchMock.mock.calls[0][1] as RequestInit).headers).get('Authorization'))
      .toBe('Bearer scoped-in-custom');
  });
});

describe('scheduled model probe scope (#320)', () => {
  function addModelRow(platform: string, modelId: string): void {
    getDb().prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, endpoint_scope, enabled)
      VALUES (?, ?, ?, 0, 0, '', 1)
    `).run(platform, modelId, modelId);
  }

  it('never selects a key scoped to another model, in both selection modes', () => {
    const keyId = addKey('probe-scope', 'probe-key', ['allowed-model']);
    addModelRow('probe-scope', 'allowed-model');
    addModelRow('probe-scope', 'skipped-model');
    // A corrupt scope degrades to unscoped, matching parseModelScope.
    addKey('probe-corrupt', 'corrupt-key', 'not-json');
    addModelRow('probe-corrupt', 'corrupt-model');

    for (const disabled of [false, true]) {
      if (disabled) process.env.LIVE_SIGNAL_PROBE_DISABLED = '1';
      else delete process.env.LIVE_SIGNAL_PROBE_DISABLED;
      const rows = selectProbeCandidates(getDb(), 20, Date.now(), { maxPerProvider: 20 });
      const models = rows.map(r => `${r.platform}:${r.modelId}`);
      expect(models).toContain('probe-scope:allowed-model');
      expect(models).toContain('probe-corrupt:corrupt-model');
      expect(models).not.toContain('probe-scope:skipped-model');
      expect(rows.find(r => r.platform === 'probe-scope')?.keyId).toBe(keyId);
    }
  });
});

describe('specialist text scope (#320)', () => {
  it('translation skips a scoped-out key and uses a scoped-in key', async () => {
    const cat = { version: '2099.01.01', generatedAt: new Date().toISOString(), tier: 'live' as const, models: [], quirks: [] };
    applyCatalog(getDb(), {
      ...cat,
      specialistTextModels: [{
        platform: 'blaze', modelId: 'free/hunyuan-mt-7b', task: 'translation', displayName: 'Hunyuan', enabled: true,
      }],
    });
    addKey('blaze', 'scoped-out', ['other-model']);

    const app: Express = createApp();
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1/text/`;
    const token = getUnifiedApiKey();
    const callHttp = (path: string, body: unknown) => realFetch(`${root}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const translateBody = {
      model: 'free/hunyuan-mt-7b', input: 'Hello', source_language: 'en', target_language: 'fr',
    };
    try {
      let upstream = vi.fn(async () => { throw new Error('must not call upstream'); });
      globalThis.fetch = upstream as unknown as typeof fetch;
      expect((await callHttp('translate', translateBody)).status).toBe(503);
      expect(upstream).not.toHaveBeenCalled();

      addKey('blaze', 'scoped-in', ['free/hunyuan-mt-7b']);
      upstream = vi.fn(async () => json({ model: 'free/hunyuan-mt-7b', choices: [{ message: { content: 'Bonjour' } }] }));
      globalThis.fetch = upstream as unknown as typeof fetch;
      const ok = await callHttp('translate', translateBody);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ output: 'Bonjour' });
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(new Headers((upstream.mock.calls[0][1] as RequestInit).headers).get('Authorization'))
        .toBe('Bearer scoped-in');
    } finally {
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe('dashboard key counts honour key scope (#320)', () => {
  async function getJson(app: Express, path: string, dashToken: string) {
    const server = app.listen(0, '127.0.0.1');
    if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const res = await realFetch(`http://127.0.0.1:${port}${path}`, {
      headers: { Authorization: `Bearer ${dashToken}` },
    });
    const body = await res.json().catch(() => null);
    server.close();
    return { status: res.status, body };
  }

  it('GET /api/embeddings counts only keys whose scope allows each model', async () => {
    const db = getDb();
    db.prepare(`INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label)
      VALUES ('scope-count', 'openai', 'text-embedding-3-small', 'Embed', 2, 1, 1, '')`).run();
    addKey('openai', 'scoped-out', ['other-model']);
    const inScope = addKey('openai', 'scoped-in', ['text-embedding-3-small']);
    const customOut = addKey('custom', 'custom-out', ['other-model'], 'https://embed.example/v1');
    db.prepare(`INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
      VALUES ('custom-scope', 'custom', 'custom-embed', 'Custom', 2, 1, 1, '', ?)`).run(customOut);
    void inScope;

    const app = createApp();
    const token = mintDashboardToken();
    const { status, body } = await getJson(app, '/api/embeddings', token);
    expect(status).toBe(200);
    const families = body.families as Array<{ family: string; providers: Array<{ modelId: string; keyCount: number }> }>;
    const row = families.flatMap(f => f.providers).find(p => p.modelId === 'text-embedding-3-small');
    expect(row?.keyCount).toBe(1);
    const customRow = families.flatMap(f => f.providers).find(p => p.modelId === 'custom-embed');
    expect(customRow?.keyCount).toBe(0);
  });

  it('GET /api/media counts only keys whose scope allows each model', async () => {
    addMedia('nvidia', 'black-forest-labs/flux.1-schnell', 'image');
    addKey('nvidia', 'scoped-out', ['other-model']);
    addKey('nvidia', 'scoped-in', ['black-forest-labs/flux.1-schnell']);

    const app = createApp();
    const token = mintDashboardToken();
    const { status, body } = await getJson(app, '/api/media', token);
    expect(status).toBe(200);
    const row = (body.models as Array<{ modelId: string; keyCount: number }>)
      .find(m => m.modelId === 'black-forest-labs/flux.1-schnell');
    expect(row?.keyCount).toBe(1);
  });
});
