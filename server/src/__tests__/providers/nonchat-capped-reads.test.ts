import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { getDb, initDb } from '../../db/index.js';
import { AclideProvider } from '../../providers/aclide.js';
import { ApinexProvider } from '../../providers/apinex.js';
import { BeatApiProvider } from '../../providers/beatapi.js';
import { CloudflareProvider } from '../../providers/cloudflare.js';
import { HFSpacesProvider } from '../../providers/hfspaces.js';
import { InferbaseProvider } from '../../providers/inferbase.js';
import { JamaiProvider } from '../../providers/jamai.js';
import { KenariProvider } from '../../providers/kenari.js';
import { ModelScopeProvider } from '../../providers/modelscope.js';
import { MoondreamProvider } from '../../providers/moondream.js';
import { NabhProvider } from '../../providers/nabh.js';
import { NineRouterProvider } from '../../providers/nine-router.js';
import { OnomeoProvider } from '../../providers/onomeo.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { PlugskyProvider } from '../../providers/plugsky.js';
import { PuterProvider } from '../../providers/puter.js';
import { Router9Provider } from '../../providers/router9.js';
import { SailProvider } from '../../providers/sail.js';
import { SimpleLLMProvider } from '../../providers/simplellm.js';
import { tanodEmbed } from '../../providers/tanod.js';
import { VarosityProvider } from '../../providers/varosity.js';
import { WatsonxProvider } from '../../providers/watsonx.js';

// #170: provider non-chat JSON reads are bounded by purpose.
const SMALL_CAP = 16 * 1024;
const ROSTER_CAP = 2 * 1024 * 1024;
const CHAT_CAP = 32 * 1024 * 1024;

/** A valid JSON document padded with trailing whitespace past `cap`, streamed
 *  in chunks so an uncapped res.json() would read to the end. */
function oversizedJsonResponse(base: unknown, cap: number, init: ResponseInit = {}): Response {
  const head = new TextEncoder().encode(JSON.stringify(base));
  const total = cap + 4096;
  let sent = 0;
  const chunkSize = 256 * 1024;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent === 0) {
        controller.enqueue(head);
        sent += head.byteLength;
        return;
      }
      if (sent >= total) {
        controller.close();
        return;
      }
      const size = Math.min(chunkSize, total - sent);
      controller.enqueue(new Uint8Array(size).fill(0x20));
      sent += size;
    },
  });
  return new Response(stream, {
    status: 200,
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider probe bodies are byte-capped (#170)', () => {
  it('APINex rejects an oversized balance as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { object: 'balance', balance_usd: 1 }, SMALL_CAP,
    ));
    await expect(new ApinexProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('Inferbase rejects oversized credits as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { balance_micros: 1 }, SMALL_CAP,
    ));
    await expect(new InferbaseProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('Varosity rejects an oversized balance response', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { ok: true, balance_cents: 1 }, SMALL_CAP,
    ));
    await expect(new VarosityProvider().validateKey('k')).rejects.toThrow(/exceeded|invalid|unknown/i);
  });

  it('Kenari rejects an oversized balance as invalid', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { object: 'account.balance', available_micro_idr: 1 }, SMALL_CAP,
    ));
    await expect(new KenariProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('SimpleLLM rejects an oversized rate-limit response as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ limit_rpm: 10 }, SMALL_CAP));
    await expect(new SimpleLLMProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('Router9 rejects an oversized auth-probe body as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { error: { code: 'model_not_found' } }, SMALL_CAP,
      { status: 404, headers: { 'x-credits-limit': '10', 'x-credits-remaining': '9' } },
    ));
    await expect(new Router9Provider().validateKey('k')).rejects.toThrow(/inconclusive/);
  });

  it('Cloudflare rejects an oversized token-verify body', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { success: true, result: { status: 'active' } }, SMALL_CAP,
    ));
    await expect(new CloudflareProvider().validateKey('acc123:tok')).rejects.toThrow(/exceeded/i);
  });

  it('Hugging Face Spaces rejects an oversized identity probe', async () => {
    const identity = {
      type: 'user', isPro: false, orgs: [],
      auth: { accessToken: { role: 'fineGrained', fineGrained: {
        canReadGatedRepos: false, global: ['inference.serverless.write'], scoped: [],
      } } },
    };
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(identity, SMALL_CAP));
    await expect(new HFSpacesProvider().validateKey('hf-token')).rejects.toThrow(/exceeded/i);
  });

  it('Puter rejects an oversized allowance probe', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { allowanceInfo: { monthUsageAllowance: 1 } }, SMALL_CAP,
    ));
    await expect(new PuterProvider().validateKey('puter-key')).rejects.toThrow(/exceeded/i);
  });

  it('watsonx IAM exchange rejects an oversized token body', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { access_token: 'token', expires_in: 3600 }, SMALL_CAP,
    ));
    await expect(new WatsonxProvider().validateKey(
      '11111111-2222-3333-4444-555555555555:ibm-key',
    )).rejects.toThrow(/returned no access token/);
  });

  it('OpenAI-compatible fetchQuota never throws on an oversized quota body', async () => {
    getDb().prepare('DELETE FROM provider_quota_state').run();
    getDb().prepare('DELETE FROM provider_quota_observations').run();
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { data: { limit: 10, limit_remaining: 5 } }, SMALL_CAP,
    ));
    const provider = new OpenAICompatProvider({
      platform: 'openrouter',
      name: 'OpenRouter',
      baseUrl: 'https://openrouter.ai/api/v1',
      quotaProbe: {
        url: 'https://openrouter.ai/api/v1/key',
        metric: 'credits',
        limitFields: ['limit'],
        remainingFields: ['limit_remaining'],
      },
    } as any);
    expect(await provider.fetchQuota('sk-test', { platform: 'openrouter', keyId: 1 })).toBe(false);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM provider_quota_state').get()).toEqual({ n: 0 });
  });

  it('NineRouter validateKeyRequiresModelList rejects an oversized /models roster', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(
      { data: [{ id: 'model-a' }] }, ROSTER_CAP,
    ));
    await expect(new NineRouterProvider().validateKey('sk_test')).rejects.toThrow(/model list/);
  });
});

describe('provider model/roster reads are byte-capped (#170)', () => {
  it('BeatAPI rejects an oversized model list as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP));
    await expect(new BeatApiProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('Plugsky rejects an oversized usage body as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ model: 'm' }] }, ROSTER_CAP));
    await expect(new PlugskyProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('nabh rejects an oversized model catalog as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP));
    await expect(new NabhProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('onomeo rejects an oversized model list as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP));
    await expect(new OnomeoProvider().validateKey('k')).rejects.toMatchObject({ status: 502 });
  });

  it('ACLIDE rejects an oversized roster as invalid', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP));
    await expect(new AclideProvider().validateKey('k')).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/invalid model roster/) });
  });

  it('Moondream rejects an oversized roster as invalid', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP));
    await expect(new MoondreamProvider().validateKey('k')).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/invalid model roster/) });
  });

  it('JamAI rejects an oversized roster as invalid', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP));
    await expect(new JamaiProvider().validateKey('proj_abc:jamai_pat_def')).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/invalid model roster/) });
  });

  it('ModelScope rejects an oversized roster before probing chat', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockImplementation(async (url) => {
      if (String(url).endsWith('/models')) {
        return oversizedJsonResponse({ data: [{ id: 'm' }] }, ROSTER_CAP);
      }
      return Response.json({
        id: 'chatcmpl-1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'p' }, finish_reason: 'length' }],
      });
    });
    await expect(new ModelScopeProvider().validateKey(`ms-capped-${Date.now()}-${Math.random()}`))
      .rejects.toThrow(/no models/);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('Tanod and Sail response reads are byte-capped (#170)', () => {
  it('Tanod embedding rejects an oversized response', async () => {
    const embedding = Array.from({ length: 384 }, (_, i) => Number(i === 0));
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse({
      model: { source: 'intfloat/multilingual-e5-small' },
      dimensions: 384,
      data: [{ index: 0, embedding }],
      usage: { tokens: 1 },
    }, ROSTER_CAP));
    await expect(tanodEmbed('multilingual', ['hello'], 384)).rejects.toMatchObject({ status: 502, message: expect.stringMatching(/oversized/) });
  });

  it('Sail parseResponse treats an oversized response as malformed', async () => {
    const body = {
      id: 'resp_done', model: 'zai-org/GLM-5.2-FP8', created_at: 1, status: 'completed',
      output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OK' }] }],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
    vi.spyOn(global, 'fetch').mockResolvedValue(oversizedJsonResponse(body, CHAT_CAP));
    await expect(new SailProvider({ pollIntervalMs: 0, timeoutMs: 5_000 }).chatCompletion(
      'sail-key', [{ role: 'user', content: 'Reply OK' }], 'zai-org/GLM-5.2-FP8',
    )).rejects.toThrow(/no response id/);
  });
});

// Keep the unused import honest without introducing a real network delay.
void sleep;
