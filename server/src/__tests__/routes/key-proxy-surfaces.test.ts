// #562: a per-key proxy override (#590) must apply to every provider surface,
// not only chat/health/model-probe. These tests make the direct network path
// dead and observe the SOCKS agent port on https.request, proving each surface
// reaches its upstream through the key's proxy — and that a model's egress
// route overrides the key proxy in Fusion and custom-endpoint probe.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import https from 'https';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { encryptProxyUrl } from '../../lib/key-proxy.js';
import { applyProxyBypass, applyProxyEnabled, applyProxyMode, applyProxyUrl } from '../../lib/proxy.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';
import { setModelEgress } from '../../services/model-egress.js';
import { runEmbeddings } from '../../services/embeddings.js';
import { runRerank } from '../../services/rerank.js';
import { runSearch } from '../../services/search.js';
import { runModerations } from '../../services/moderation.js';
import { runDecision } from '../../services/decision.js';
import { runImageGeneration, runSpeech, runTranscription, runVideoGeneration } from '../../services/media.js';
import { runCustomModelSync } from '../../services/custom-model-sync.js';
import { registerCustomChatModels } from '../../services/custom-model-register.js';
import { clearAllCooldowns } from '../../services/ratelimit.js';
import { clearLastHealthyStampState } from '../../services/health.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { stubPublicDns } from '../helpers/dns.js';

// applyProxyUrl consults the OS proxy when no explicit value is set; keep that
// out of these assertions.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

const REAL_FETCH = globalThis.fetch;

const PROXY_ENV_VARS = [
  'PROXY_URL', 'PROXY_MODE', 'ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'PROXY_REQUIRED_PLATFORMS', 'LIBREPOOL_PROXY_LOCAL_DESTINATIONS', 'FETCH_RELAY_TOKEN',
];

function clearProxyEnv(): void {
  for (const name of PROXY_ENV_VARS) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
}

const proxy = (port: number) => `socks5h://127.0.0.1:${port}`;

let directCalls: string[] = [];

/** Direct fetch is dead for every non-loopback host. A surface that forgets
 *  withKeyProxy therefore fails loudly instead of silently succeeding. */
function stubDeadDirectFetch(): void {
  directCalls = [];
  const dead = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.startsWith('http://127.0.0.1')) return REAL_FETCH(target, init);
    directCalls.push(target);
    throw new Error(`direct network path attempted: ${target}`);
  });
  vi.stubGlobal('fetch', dead);
}

interface SocksCall {
  hostname: string;
  path: string;
  method: string;
  port: number | undefined;
  body: string;
}

let socksCalls: SocksCall[] = [];

interface MockReply {
  status?: number;
  headers?: Record<string, string>;
  body: unknown;
}

function jsonReply(payload: unknown): MockReply {
  return { headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) };
}

function rawReply(body: Buffer | string, contentType: string): MockReply {
  return { headers: { 'content-type': contentType }, body };
}

function chatCompletion(hostname: string): Record<string, unknown> {
  return {
    id: 'chatcmpl-proxy-test',
    object: 'chat.completion',
    created: 0,
    model: 'relay-a',
    choices: [{ index: 0, message: { role: 'assistant', content: `answer from ${hostname}` }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
  };
}

function sseCompletion(hostname: string): string {
  const model = hostname.includes('groq') ? 'groq-model' : 'cerebras-model';
  return `data: ${JSON.stringify({
    id: 'chatcmpl-stream',
    object: 'chat.completion.chunk',
    created: 0,
    model,
    choices: [{ index: 0, delta: { content: `answer from ${hostname}` }, finish_reason: null }],
  })}\n\n`
    + `data: ${JSON.stringify({
      id: 'chatcmpl-stream',
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    })}\n\n`
    + 'data: [DONE]\n\n';
}

function replyFor(hostname: string, path: string, body: string): MockReply {
  if (path.endsWith('/embeddings')) {
    return jsonReply({ data: [{ index: 0, embedding: [0.1, 0.2] }], usage: { prompt_tokens: 3 } });
  }
  if (path.endsWith('/rerank')) return jsonReply({ results: [{ index: 0, relevance_score: 0.9 }] });
  if (path.endsWith('/search')) {
    return jsonReply({ results: [{ title: 'T', url: 'https://t', content: 'c', score: 1 }] });
  }
  if (path.endsWith('/moderations')) return jsonReply({ results: [{ flagged: false }] });
  if (path.endsWith('/decide')) {
    return jsonReply({ decision: 'code', confidence: 0.9, usage: { input_tokens: 2, output_tokens: 1 } });
  }
  if (hostname.includes('hal-x.ai')) {
    return jsonReply({
      model: 'THX-01',
      answers: { tier: { type: 'choice', choice: 'code', probabilities: { light: 0.02, code: 0.98 }, confidence: 0.96 } },
      usage: { input_tokens: 35, output_tokens: 0 },
    });
  }
  if (path.includes('/ai/run/')) {
    return jsonReply({
      success: true,
      result: {
        model: 'clairic',
        answers: { invoice_number: { type: 'text', value: 'INV-1' }, total: { type: 'number', value: 10 } },
        truncated: false,
        usage: { input_tokens: 4 },
      },
    });
  }
  if (path.endsWith('/images/generations')) return jsonReply({ data: [{ url: 'https://example.test/image.png' }] });
  if (path.endsWith('/audio/speech')) return rawReply(Buffer.from('MP3'), 'audio/mpeg');
  if (path.endsWith('/audio/transcriptions')) return jsonReply({ text: 'local text' });
  if (path.includes('/video/')) return rawReply(Buffer.from('VIDEO'), 'video/mp4');
  if (path.endsWith('/models')) return jsonReply({ object: 'list', data: [{ id: 'relay-a', owned_by: 'acme' }] });
  if (path.endsWith('/chat/completions')) {
    if (/"stream"\s*:\s*true/.test(body)) {
      return rawReply(sseCompletion(hostname), 'text/event-stream');
    }
    return jsonReply(chatCompletion(hostname));
  }
  throw new Error(`unexpected upstream request: ${hostname}${path}`);
}

/** Mock the SOCKS fallback's https.request and answer by request path/host. */
function stubProxyUpstreams(): void {
  socksCalls = [];
  vi.spyOn(https, 'request').mockImplementation(((opts: any, cb: any) => {
    const chunks: Buffer[] = [];
    const req = new EventEmitter() as any;
    req.write = (chunk: unknown) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(typeof chunk === 'string' ? chunk : String(chunk)));
    };
    req.destroy = () => {};
    req.end = () => {
      const hostname = String(opts?.hostname ?? '');
      const path = String(opts?.path ?? '');
      const body = Buffer.concat(chunks).toString();
      const agentProxy = opts?.agent?.proxy;
      socksCalls.push({
        hostname,
        path,
        method: String(opts?.method ?? 'GET'),
        port: agentProxy?.port === undefined ? undefined : Number(agentProxy.port),
        body,
      });
      const reply = replyFor(hostname, path, body);
      const res = new EventEmitter() as any;
      res.statusCode = reply.status ?? 200;
      res.statusMessage = 'OK';
      res.headers = reply.headers ?? { 'content-type': 'application/json' };
      res.destroy = () => {};
      cb(res);
      const payload = Buffer.isBuffer(reply.body)
        ? reply.body
        : Buffer.from(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
      setImmediate(() => {
        res.emit('data', payload);
        res.emit('end');
      });
    };
    return req;
  }) as any);
}

function expectAllThrough(port: number): void {
  expect(socksCalls.length).toBeGreaterThan(0);
  expect(new Set(socksCalls.map(c => c.port))).toEqual(new Set([port]));
  expect(directCalls).toEqual([]);
}

function addKey(
  platform: string,
  opts: { raw?: string; baseUrl?: string; proxyUrl?: string } = {},
): number {
  const raw = opts.raw ?? `${platform}-test-key`;
  const secret = encrypt(raw);
  const prox = encryptProxyUrl(opts.proxyUrl ?? '');
  const row = getDb().prepare(`
    INSERT INTO api_keys
      (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url,
       proxy_encrypted, proxy_iv, proxy_auth_tag)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1, ?, ?, ?, ?)
  `).run(platform, secret.encrypted, secret.iv, secret.authTag, opts.baseUrl ?? null,
    prox.encrypted, prox.iv, prox.authTag);
  return Number(row.lastInsertRowid);
}

function addEmbeddingModel(keyId: number, family: string, modelId: string, dimensions = 2): void {
  getDb().prepare(`
    INSERT INTO embedding_models (family, platform, model_id, display_name, dimensions, priority, enabled, quota_label, key_id)
    VALUES (?, 'custom', ?, ?, ?, 1, 1, '', ?)
  `).run(family, modelId, modelId, dimensions, keyId);
}

function addMediaModel(
  platform: string,
  modelId: string,
  modality: string,
  keyId: number | null = null,
  endpointScope = '',
): void {
  getDb().prepare(`
    INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, endpoint_scope)
    VALUES (?, ?, ?, ?, 1, 1, '', ?, ?)
  `).run(platform, modelId, modelId, modality, keyId, endpointScope);
}

let app: Express;
let dashToken = '';

async function post(path: string, body: unknown) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await REAL_FETCH(`http://127.0.0.1:${port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) as any };
  } finally {
    server.close();
  }
}

async function fusion(body: Record<string, unknown>) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await REAL_FETCH(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${getUnifiedApiKey()}` },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { /* streaming SSE */ }
    return { status: res.status, text, body: parsed };
  } finally {
    server.close();
  }
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  clearProxyEnv();
  vi.restoreAllMocks();
  stubPublicDns('93.184.216.34');
  applyProxyEnabled(true);
  applyProxyBypass('');
  applyProxyMode('forward');
  applyProxyUrl('');
  clearAllCooldowns();
  clearLastHealthyStampState();
  initDb(':memory:');
  app = createApp();
  dashToken = mintDashboardToken();
  stubDeadDirectFetch();
  stubProxyUpstreams();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearProxyEnv();
  applyProxyEnabled(true);
  applyProxyUrl('');
});

describe('per-key proxy on non-chat surfaces (#562)', () => {
  it('embeddings service and custom embedding probes use the key proxy', async () => {
    const base = 'https://embed-relay.example/v1';
    const keyId = addKey('custom', { raw: 'embed-key', baseUrl: base, proxyUrl: proxy(7101) });
    addEmbeddingModel(keyId, 'proxy-embed', 'proxy-embed');

    const result = await runEmbeddings('proxy-embed', ['hello']);
    expect(result.dimensions).toBe(2);
    expect(socksCalls.some(c => c.path.endsWith('/embeddings'))).toBe(true);
    expectAllThrough(7101);

    // A submitted credential against an existing endpoint still probes
    // through the endpoint key's stored proxy.
    socksCalls.length = 0;
    const provided = await post('/api/embeddings/custom', {
      baseUrl: base, model: 'probe-provided', family: 'probe-provided', apiKey: 'provided-secret',
    });
    expect(provided.status).toBe(201);
    expect(provided.body.dimensions).toBe(2);
    expectAllThrough(7101);

    // Without a submitted key the stored sibling itself is probed.
    socksCalls.length = 0;
    const stored = await post('/api/embeddings/custom', {
      baseUrl: base, model: 'probe-stored', family: 'probe-stored',
    });
    expect(stored.status).toBe(201);
    expect(stored.body.dimensions).toBe(2);
    expectAllThrough(7101);
  });

  it('rerank calls use the key proxy', async () => {
    addKey('custom', {
      raw: 'rerank-key',
      baseUrl: 'https://rerank-relay.example/v1',
      proxyUrl: proxy(7102),
    });
    const out = await runRerank(undefined, 'q', ['a', 'b'], 1);
    expect(out.platform).toBe('custom');
    expect(socksCalls.some(c => c.path.endsWith('/rerank'))).toBe(true);
    expectAllThrough(7102);
  });

  it('search adapters use the key proxy', async () => {
    const base = 'https://search-relay.example/v1';
    const keyId = addKey('custom', { raw: 'search-key', baseUrl: base, proxyUrl: proxy(7103) });
    addMediaModel('custom', 'proxy-search', 'search', keyId, endpointScopeForBaseUrl(base));
    const out = await runSearch('q', { engine: 'proxy-search' });
    expect(out.provider).toBe('custom');
    expect(socksCalls.some(c => c.path.endsWith('/search'))).toBe(true);
    expectAllThrough(7103);
  });

  it('moderation calls use the key proxy', async () => {
    addKey('openai', { raw: 'moderation-key', proxyUrl: proxy(7104) });
    const out = await runModerations(undefined, ['hello']);
    expect(out.provider).toBe('openai');
    expect(socksCalls.some(c => c.path.endsWith('/v1/moderations'))).toBe(true);
    expectAllThrough(7104);
  });

  it('decision adapters and Clairic extraction use the key proxy', async () => {
    addMediaModel('halx', 'THX-01', 'decision');
    addKey('halx', { raw: 'no-key', proxyUrl: proxy(7105) });
    const out = await runDecision({
      state: 'Pick a tier',
      questions: { tier: { type: 'choice', instructions: 'Which tier?', criteria: { code: 'coding' } } },
    }, { model: 'THX-01' });
    expect(out.provider).toBe('halx');
    expect(socksCalls.some(c => c.path.endsWith('/v1/systemone'))).toBe(true);
    expectAllThrough(7105);

    socksCalls.length = 0;
    addMediaModel('cloudflare', '@cf/cloudflare/clairic', 'decision');
    addKey('cloudflare', { raw: 'acct:tok', proxyUrl: proxy(7106) });
    const extracted = await runDecision({
      state: 'Invoice INV-1 total 10',
      fields: { invoice_number: { type: 'text' }, total: { type: 'number' } },
    }, { model: '@cf/cloudflare/clairic' });
    expect(extracted.model).toBe('@cf/cloudflare/clairic');
    expect(socksCalls.some(c => c.path.includes('/ai/run/'))).toBe(true);
    expectAllThrough(7106);
  });

  it('media image, speech, transcription and video calls use the key proxy', async () => {
    const imageBase = 'https://image-relay.example/v1';
    const imageKey = addKey('custom', { raw: 'image-key', baseUrl: imageBase, proxyUrl: proxy(7111) });
    addMediaModel('custom', 'proxy-image', 'image', imageKey, endpointScopeForBaseUrl(imageBase));
    const image = await runImageGeneration('proxy-image', { prompt: 'a cat' });
    expect(image.platform).toBe('custom');
    expect(socksCalls.some(c => c.path.endsWith('/images/generations'))).toBe(true);
    expectAllThrough(7111);

    socksCalls.length = 0;
    const speechBase = 'https://speech-relay.example/v1';
    const speechKey = addKey('custom', { raw: 'speech-key', baseUrl: speechBase, proxyUrl: proxy(7112) });
    addMediaModel('custom', 'proxy-speech', 'audio', speechKey, endpointScopeForBaseUrl(speechBase));
    const speech = await runSpeech('proxy-speech', { input: 'hello' });
    expect(speech.platform).toBe('custom');
    expect(speech.audio.toString()).toBe('MP3');
    expect(socksCalls.some(c => c.path.endsWith('/audio/speech'))).toBe(true);
    expectAllThrough(7112);

    socksCalls.length = 0;
    const sttBase = 'https://stt-relay.example/v1';
    const sttKey = addKey('custom', { raw: 'stt-key', baseUrl: sttBase, proxyUrl: proxy(7113) });
    addMediaModel('custom', 'proxy-stt', 'transcription', sttKey, endpointScopeForBaseUrl(sttBase));
    const transcript = await runTranscription('proxy-stt', {
      file: Buffer.from('audio'), filename: 'clip.wav', mimeType: 'audio/wav', responseFormat: 'json',
    } as any);
    expect(transcript.platform).toBe('custom');
    expect(transcript.text).toBe('local text');
    expect(socksCalls.some(c => c.path.endsWith('/audio/transcriptions'))).toBe(true);
    expectAllThrough(7113);

    socksCalls.length = 0;
    addKey('pollinations', { raw: 'sk_video_key', proxyUrl: proxy(7114) });
    addMediaModel('pollinations', 'nova-reel', 'video');
    const video = await runVideoGeneration('nova-reel', { prompt: 'a cat' });
    expect(video.platform).toBe('pollinations');
    expect(video.video.toString()).toBe('VIDEO');
    expect(socksCalls.some(c => c.path.includes('/video/'))).toBe(true);
    expectAllThrough(7114);
  });

  it('custom discovery, scheduled sync, and probe use the key proxy; probe egress overrides it', async () => {
    const discoverBase = 'https://discover-relay.example/v1';
    const discoverKey = addKey('custom', { raw: 'discover-key', baseUrl: discoverBase, proxyUrl: proxy(7121) });
    const discovered = await post('/api/keys/custom/discover-models', { keyId: discoverKey });
    expect(discovered.status).toBe(200);
    expect(discovered.body.models.map((m: any) => m.id)).toContain('relay-a');
    expect(socksCalls.some(c => c.path.endsWith('/models'))).toBe(true);
    expectAllThrough(7121);

    socksCalls.length = 0;
    const syncBase = 'https://sync-relay.example/v1';
    addKey('custom', { raw: 'sync-key', baseUrl: syncBase, proxyUrl: proxy(7122) });
    const synced = await runCustomModelSync(getDb());
    expect(synced.endpoints).toBeGreaterThanOrEqual(1);
    expect(socksCalls.length).toBeGreaterThan(0);
    expect(socksCalls.every(c => c.path.endsWith('/models'))).toBe(true);
    expect(socksCalls.find(c => c.hostname === 'sync-relay.example')?.port).toBe(7122);
    expect(directCalls).toEqual([]);

    socksCalls.length = 0;
    const probeBase = 'https://probe-relay.example/v1';
    const probeKey = addKey('custom', { raw: 'probe-key', baseUrl: probeBase, proxyUrl: proxy(7123) });
    const registered = registerCustomChatModels(getDb(), probeBase, probeKey, [
      { modelId: 'relay-a', displayName: null },
    ]);
    const probeModelDbId = registered[0]!.modelDbId;

    const probed = await post('/api/keys/custom/probe', { keyId: probeKey });
    expect(probed.status).toBe(200);
    expect(probed.body.modelId).toBe('relay-a');
    expect(socksCalls.some(c => c.path.endsWith('/chat/completions'))).toBe(true);
    expectAllThrough(7123);

    // A model pinned to a proxy/VPN route probes through that route, not the
    // key proxy.
    socksCalls.length = 0;
    setModelEgress(getDb(), probeModelDbId, { mode: 'proxy', proxyUrl: proxy(7124) });
    const routed = await post('/api/keys/custom/probe', { keyId: probeKey });
    expect(routed.status).toBe(200);
    expect(socksCalls.some(c => c.path.endsWith('/chat/completions'))).toBe(true);
    expect(socksCalls.some(c => c.port === 7123)).toBe(false);
    expectAllThrough(7124);
  });
});

describe('per-key proxy on Fusion panel and judge (#562)', () => {
  function seedFusionKeys(groqPort: number, cerebrasPort: number): { groq: string; cerebras: string; groqId: number; cerebrasId: number } {
    const db = getDb();
    db.prepare('DELETE FROM api_keys').run();
    addKey('groq', { raw: 'gsk_proxy', proxyUrl: proxy(groqPort) });
    addKey('cerebras', { raw: 'csk_proxy', proxyUrl: proxy(cerebrasPort) });
    const pick = (platform: string) =>
      db.prepare("SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank LIMIT 1")
        .get(platform) as { id: number; model_id: string };
    const groq = pick('groq');
    const cerebras = pick('cerebras');
    return { groq: groq.model_id, cerebras: cerebras.model_id, groqId: groq.id, cerebrasId: cerebras.id };
  }

  it('panel and streaming judge calls use each model key proxy, not the global proxy', async () => {
    applyProxyUrl(proxy(7900));
    const { groq, cerebras } = seedFusionKeys(7201, 7202);

    const res = await fusion({
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      stream: true,
      fusion: { models: [groq, cerebras], strategy: 'synthesize', judge: groq },
    });
    expect(res.status).toBe(200);
    expect(directCalls).toEqual([]);

    const groqCalls = socksCalls.filter(c => c.hostname.includes('groq'));
    const cerebrasCalls = socksCalls.filter(c => c.hostname.includes('cerebras'));
    expect(socksCalls.some(c => c.port === 7900)).toBe(false);
    expect(groqCalls.length).toBeGreaterThanOrEqual(2); // panel slot + streaming judge
    expect(cerebrasCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of groqCalls) expect(call.port).toBe(7201);
    for (const call of cerebrasCalls) expect(call.port).toBe(7202);
  });

  it('a model egress route overrides the key proxy in buffered Fusion panel and judge', async () => {
    applyProxyUrl(proxy(7900));
    const { groq, cerebras, groqId } = seedFusionKeys(7203, 7204);
    setModelEgress(getDb(), groqId, { mode: 'proxy', proxyUrl: proxy(7300) });

    const res = await fusion({
      model: 'fusion',
      messages: [{ role: 'user', content: 'q' }],
      fusion: { models: [groq, cerebras], strategy: 'synthesize', judge: groq },
    });
    expect(res.status).toBe(200);
    expect(directCalls).toEqual([]);

    const groqCalls = socksCalls.filter(c => c.hostname.includes('groq'));
    const cerebrasCalls = socksCalls.filter(c => c.hostname.includes('cerebras'));
    expect(groqCalls.length).toBeGreaterThanOrEqual(2); // panel + buffered judge
    for (const call of groqCalls) expect(call.port).toBe(7300);
    expect(cerebrasCalls.length).toBeGreaterThanOrEqual(1);
    for (const call of cerebrasCalls) expect(call.port).toBe(7204);
    expect(socksCalls.some(c => c.port === 7900)).toBe(false);
  });
});
