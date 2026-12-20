// #653: the fusion panel and judge ignored a model's own network route
// (#1947). Fusion now runs each provider call inside withModelEgress, so a
// direct model bypasses the global proxy and a proxy model uses its route even
// with the global switch off — in both buffered and streamed judge mode.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';
import https from 'https';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { applyProxyEnabled, applyProxyUrl, applyProxyMode, applyProxyBypass } from '../../lib/proxy.js';
import { setModelEgress } from '../../services/model-egress.js';

// applyProxyUrl consults the OS proxy (scutil/reg/gsettings) when no explicit
// value is set; keep that out of these assertions.
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

const PROXY_ENV_VARS = [
  'PROXY_URL', 'PROXY_MODE', 'ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'PROXY_REQUIRED_PLATFORMS', 'LIBREPOOL_PROXY_LOCAL_DESTINATIONS',
];

function clearProxyEnv(): void {
  for (const name of PROXY_ENV_VARS) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
}

const PROXY_URL = 'socks5h://fusion-egress-proxy.test:9050';

let app: Express;
let groqModel = '';
let cerebrasModel = '';
let groqModelDbId = 0;
let cerebrasModelDbId = 0;
const realFetch = globalThis.fetch;

const sse = (content: string) =>
  `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content }, finish_reason: null }] })}\n\n`
  + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`
  + 'data: [DONE]\n\n';

interface CallRecord {
  url: string;
  dispatcher: unknown;
}

function mockUpstreams(forceStream?: boolean): CallRecord[] {
  const records: CallRecord[] = [];
  const mockedFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url);
    if (target.includes('127.0.0.1')) return realFetch(target as any, init);
    records.push({ url: target, dispatcher: (init as any)?.dispatcher });
    const content = target.includes('api.groq.com') ? 'panel groq' : 'panel cerebras';
    let stream = forceStream === true;
    if (forceStream === undefined) {
      try { stream = JSON.parse(String(init?.body))?.stream === true; } catch { /* default JSON */ }
    }
    return new Response(stream ? sse(content) : JSON.stringify({
      id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
    }), { status: 200, headers: stream ? { 'Content-Type': 'text/event-stream' } : { 'Content-Type': 'application/json' } });
  });
  vi.stubGlobal('fetch', mockedFetch);
  mockSocksRequest();
  return records;
}

interface SocksCall {
  path: string;
  proxy: string;
}

const socksCalls: SocksCall[] = [];

/** Mock https.request so the SOCKS-proxy path answers like a provider. */
function mockSocksRequest(): void {
  socksCalls.length = 0;
  vi.spyOn(https, 'request').mockImplementation((opts: any, cb: any) => {
    const agent = opts?.agent;
    const proxy = agent?.proxy ? `${agent.proxy.host}:${agent.proxy.port}` : 'direct';
    socksCalls.push({ path: String(opts?.path ?? ''), proxy });
    const req = new EventEmitter() as any;
    req.write = () => {};
    req.destroy = () => {};
    req.end = () => {
      const res = new EventEmitter() as any;
      res.statusCode = 200;
      res.statusMessage = 'OK';
      res.headers = { 'content-type': 'application/json' };
      res.destroy = () => {};
      cb(res);
      const body = JSON.stringify({
        id: 'chatcmpl-x', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'proxied panel' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 7, total_tokens: 12 },
      });
      setImmediate(() => {
        res.emit('data', Buffer.from(body));
        res.emit('end');
      });
    };
    return req;
  });
}

beforeEach(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  clearProxyEnv();
  applyProxyEnabled(true);
  applyProxyBypass('');
  applyProxyMode('forward');
  applyProxyUrl(PROXY_URL);
  if (!app) {
    initDb(':memory:');
    app = createApp();
  }
  const db = getDb();
  db.prepare('DELETE FROM api_keys').run();
  db.prepare('DELETE FROM requests').run();
  db.prepare('DELETE FROM model_egress').run();
  db.prepare("DELETE FROM settings WHERE key = 'fusion_config'").run();
  const secret = (raw: string) => encrypt(raw);
  for (const [platform, raw] of [['groq', 'gsk_egress'], ['cerebras', 'csk_egress']] as const) {
    const s = secret(raw);
    db.prepare(`INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES (?, 'egress-test', ?, ?, ?, 'healthy', 1)`).run(platform, s.encrypted, s.iv, s.authTag);
  }
  const pick = (platform: string) => {
    const m = db.prepare(
      "SELECT id, model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank LIMIT 1",
    ).get(platform) as { id: number; model_id: string };
    return m;
  };
  const groq = pick('groq');
  const cerebras = pick('cerebras');
  groqModel = groq.model_id;
  cerebrasModel = cerebras.model_id;
  groqModelDbId = groq.id;
  cerebrasModelDbId = cerebras.id;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  clearProxyEnv();
  applyProxyEnabled(true);
  applyProxyUrl('');
});

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

async function fusion(body: Record<string, unknown>, extraHeaders: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders(), ...extraHeaders },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => null) };
  } finally {
    server.close();
  }
}

function fusionBody() {
  return {
    model: 'fusion',
    messages: [{ role: 'user', content: 'q' }],
    fusion: { models: [groqModel, cerebrasModel] },
  };
}

describe('fusion honors a model network route (#653)', () => {
  it('a direct-routed panel model bypasses the global proxy while others proxy', async () => {
    setModelEgress(getDb(), groqModelDbId, { mode: 'direct', proxyUrl: '' });
    const records = mockUpstreams();

    const { status } = await fusion(fusionBody());
    expect(status).toBe(200);

    const groqCalls = records.filter(r => r.url.includes('api.groq.com'));
    const cerebrasCalls = socksCalls.filter(c => c.path.includes('/v1/chat/completions'));
    // A direct route never proxies: it rides plain fetch with no dispatcher.
    expect(groqCalls.length).toBeGreaterThan(0);
    for (const call of groqCalls) expect(call.dispatcher).toBeUndefined();
    // The unrouted sibling goes through the configured global proxy.
    expect(cerebrasCalls.length).toBeGreaterThan(0);
    for (const call of cerebrasCalls) expect(call.proxy).toBe('fusion-egress-proxy.test:9050');
  });

  it('a proxy-routed model uses its route even with the global switch off', async () => {
    applyProxyEnabled(false);
    setModelEgress(getDb(), cerebrasModelDbId, { mode: 'proxy', proxyUrl: 'socks5h://model-route.test:7890' });
    const records = mockUpstreams();

    const { status } = await fusion(fusionBody());
    expect(status).toBe(200);

    const cerebrasProxied = socksCalls.filter(c => c.path.includes('/v1/chat/completions'));
    // The model route proxies through ITS address even though the global
    // switch is off.
    expect(cerebrasProxied.length).toBeGreaterThan(0);
    for (const call of cerebrasProxied) expect(call.proxy).toBe('model-route.test:7890');
    // The unrouted sibling with the global switch off goes direct.
    expect(records.filter(r => r.url.includes('api.groq.com')).length).toBeGreaterThan(0);
  });

  it('a fully direct-routed panel and buffered judge bypass the global proxy', async () => {
    setModelEgress(getDb(), groqModelDbId, { mode: 'direct', proxyUrl: '' });
    setModelEgress(getDb(), cerebrasModelDbId, { mode: 'direct', proxyUrl: '' });
    const records = mockUpstreams(false);

    const { status } = await fusion({
      ...fusionBody(),
      fusion: { models: [groqModel, cerebrasModel], strategy: 'synthesize', judge: groqModel },
    });
    expect(status).toBe(200);

    // Panel + judge all took the direct path, never the configured proxy.
    expect(records.filter(r => r.url.includes('api.groq.com') || r.url.includes('api.cerebras.ai')).length).toBeGreaterThan(1);
    expect(socksCalls).toHaveLength(0);
  });
});
