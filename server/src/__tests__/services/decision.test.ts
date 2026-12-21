import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { clearAllCooldowns, isOnCooldown } from '../../services/ratelimit.js';
import {
  runDecision,
  DecisionError,
  listDecisionModels,
  setDecisionModelEnabled,
  decisionsAvailable,
  DECISION_PLATFORMS, CATALOG_DECISION_PLATFORMS,
} from '../../services/decision.js';
import { listAllMediaModels } from '../../services/media.js';
import { seedDecisionModels } from '../helpers/decision-models.js';
import { megaRankId } from '../../providers/daily-gateways.js';

const realFetch = globalThis.fetch;

function addKey(platform: string, raw = `${platform}-test-key`): number {
  const { encrypted, iv, authTag } = encrypt(raw);
  const row = getDb().prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES (?, 'test', ?, ?, ?, 'healthy', 1)
  `).run(platform, encrypted, iv, authTag);
  return Number(row.lastInsertRowid);
}

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}

type Call = [string, RequestInit];
function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fn = vi.fn((url: string, init: RequestInit) => Promise.resolve(handler(String(url), init)));
  globalThis.fetch = fn as unknown as typeof fetch;
  return fn;
}
const calls = (fn: ReturnType<typeof mockFetch>) => fn.mock.calls as unknown as Call[];
const bodyOf = (call: Call) => JSON.parse(call[1].body as string);

const REQUEST = {
  state: 'Write a Python function that merges two sorted lists.',
  questions: {
    tier: { type: 'choice' as const, instructions: 'Which tier should answer?', criteria: { light: 'chat', code: 'coding' } },
  },
};

const MEGA_REQUEST = {
  state: 'Invoice INV-2291: four units at $250.',
  questions: {
    relevance: { type: 'choice', instructions: 'Which invoice matches?', criteria: { relevant: 'the matching invoice' } },
  },
};

const ANSWERS = { tier: { type: 'choice', choice: 'code', probabilities: { light: 0.02, code: 0.98 }, confidence: 0.96 } };

function logRows() {
  return getDb().prepare('SELECT model_id, platform, status, question_count, input_tokens FROM decision_requests ORDER BY id').all() as
    Array<{ model_id: string; platform: string; status: string; question_count: number; input_tokens: number }>;
}

describe('decision service', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedDecisionModels();
    clearAllCooldowns(Number.MAX_SAFE_INTEGER);
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    vi.restoreAllMocks();
  });

  it('has adapters for the supported decision platforms', () => {
    expect([...DECISION_PLATFORMS].sort()).toEqual(['aisense', 'apinex', 'beatapi', 'blockrun', 'classifierdev', 'cloudflare', 'custom', 'google', 'halx', 'kilo', 'meganova', 'munito', 'nutrient', 'nyckel', 'openrouter', 'silvr', 'tanod']);
    // Custom endpoints are user-registered (#1777): the catalog never adds or prunes them.
    expect([...CATALOG_DECISION_PLATFORMS].sort()).toEqual(['aisense', 'apinex', 'beatapi', 'blockrun', 'classifierdev', 'cloudflare', 'google', 'halx', 'kilo', 'meganova', 'munito', 'nutrient', 'nyckel', 'openrouter', 'silvr', 'tanod']);
  });

  function seed(platform: string, model: string) {
    getDb().prepare("INSERT INTO media_models (platform,model_id,display_name,modality,priority,enabled,quota_label) VALUES (?,?,?,'decision',20,1,'free')").run(platform, model, model);
  }

  it.each(['openrouter','kilo'])('validates a free tool selection on %s and never runs the tool', async platform => {
    const model='scaledown/toolcall:free';
    seed(platform,model); addKey(platform);
    const response=(name:string,cost:number)=>json({model,usage:{cost},choices:[{message:{tool_calls:[{type:'function',function:{name,arguments:'{}'}}]}}]});
    const fn=mockFetch(()=>response('option_1',0));
    const result=await runDecision(REQUEST,{model});
    expect(result.answers.tier).toEqual({type:'choice',choice:'code'});
    const call=calls(fn)[0];
    expect(bodyOf(call).tool_choice).toBe('required');
    expect(new Headers(call[1].headers).has('Authorization')).toBe(platform==='openrouter');
    if(platform==='openrouter')expect(bodyOf(call).provider.max_price).toEqual({prompt:0,completion:0});
    for (const [name,cost] of [['unknown',0],['option_1',1]] as const) {
      mockFetch(()=>response(name,cost));
      await expect(runDecision(REQUEST,{model})).rejects.toThrow();
    }
  });

  it('surfaces Tanod non-JSON 200 responses as a typed 502 naming Tanod', async () => {
    seed('tanod', 'nli-deberta-v3-xsmall'); addKey('tanod', 'no-key');
    mockFetch(() => new Response('<html>gateway error page</html>', { status: 200 }));
    const err = await runDecision(REQUEST, { model: 'nli-deberta-v3-xsmall' }).catch(e => e);
    expect(err).toBeInstanceOf(DecisionError);
    expect(err).toMatchObject({ status: 502 });
    expect(err.message).toContain('Tanod returned a non-JSON response');
    expect(err.message).not.toMatch(/Unexpected token/);
  });

  it('maps HAL-X questions and never transmits a saved credential', async () => {
    seed('halx', 'THX-01'); addKey('halx', 'no-key');
    const fn = mockFetch(() => json({ model: 'THX-01', answers: ANSWERS, usage: { input_tokens: 35, output_tokens: 0 } }));
    expect((await runDecision(REQUEST, { model: 'THX-01' })).provider).toBe('halx');
    expect(calls(fn)[0][0]).toBe('https://api.hal-x.ai/v1/systemone');
    expect(calls(fn)[0][1].headers).toEqual({ 'Content-Type': 'application/json' });
    expect(calls(fn)[0][1].redirect).toBe('error');
    expect(bodyOf(calls(fn)[0]).questions.tier).toEqual({ type: 'choice', question: REQUEST.questions.tier.instructions, criteria: REQUEST.questions.tier.criteria });
    expect(decisionsAvailable()).toBe(true);
  });

  it.each(['clef', 'nimble', 'tev1'])('selects AI SENSE %s rather than its default rules engine', async model => {
    seed('aisense', model); addKey('aisense', 'no-key');
    const fn = mockFetch(() => json({ model, model_version: model + ':latest', answers: ANSWERS, usage: { input_tokens: 42 } }));
    const result = await runDecision(REQUEST, { model });
    expect(result.modelVersion).toBe(model + ':latest');
    expect(result.answers).toEqual(ANSWERS);
    expect(calls(fn)[0][0]).toBe('https://aisenseapi.com/services/v1/decide');
    expect(bodyOf(calls(fn)[0])).toEqual({ model, state: { message: REQUEST.state }, questions: REQUEST.questions });
    expect(calls(fn)[0][1].headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('uses anonymous classifier.dev with training disabled and checks the resolved Jev identity', async () => {
    seed('classifierdev', 'jev-latest'); addKey('classifierdev', 'do-not-forward');
    const fn = mockFetch(() => json({ model: 'jev-1.13.0', answers: ANSWERS, usage: { input_tokens: 42 } }));
    const result = await runDecision(REQUEST, { model: 'jev-latest' });
    expect(result).toMatchObject({ modelVersion: 'jev-1.13.0', provider: 'classifierdev', answers: ANSWERS });
    const [url, init] = calls(fn)[0];
    expect(url).toBe('https://classifier.dev/v1/systemone');
    expect(init.headers).toEqual({ 'Content-Type': 'application/json', 'X-Classifier-Share-Data': 'false' });
    expect(init.redirect).toBe('error');
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'jev-latest', state: REQUEST.state, questions: REQUEST.questions, share_data: false });
  });

  it.each([
    { model: 'jev-omni', answers: ANSWERS },
    { model: 'jev-1.13.0', answers: {} },
  ])('rejects substituted or incomplete classifier.dev responses', async response => {
    seed('classifierdev', 'jev-latest'); addKey('classifierdev', 'no-key');
    mockFetch(() => json(response));
    await expect(runDecision(REQUEST, { model: 'jev-latest' })).rejects.toMatchObject({ status: 502 });
  });

  it('caps an oversized decision success body before parsing it (#338)', async () => {
    seed('halx', 'THX-01'); addKey('halx', 'no-key');
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(512 * 1024).fill(97);
    const stream = new ReadableStream<Uint8Array>({
      pull(c) { pulls++; c.enqueue(chunk); if (pulls >= 12) c.close(); },
      cancel() { cancelled = true; },
    });
    mockFetch(() => new Response(stream));
    await expect(runDecision(REQUEST, { model: 'THX-01' })).rejects.toMatchObject({ status: 502 });
    expect(pulls).toBeLessThan(12);
    expect(cancelled).toBe(true);
  });

  it('rejects substituted and missing keyless decision answers', async () => {
    seed('halx', 'THX-01'); addKey('halx', 'no-key');
    for (const response of [{ model: 'other', answers: ANSWERS }, { model: 'THX-01', answers: {} }, { model: 'THX-01', answers: { tier: { type: 'choice', choice: 'wrong' } } }]) {
      mockFetch(() => json(response));
      await expect(runDecision(REQUEST, { model: 'THX-01' })).rejects.toMatchObject({ status: 502 });
    }
  });

  // #480: the MegaNova rerank body joined instructions and state with a literal
  // backslash-n instead of a newline, so the model saw an escaped token glued
  // between the two instead of a line break.
  it('joins MegaNova rerank query parts with a real newline', async () => {
    seed('meganova', megaRankId); addKey('meganova', 'mega-test-key');
    const fn = mockFetch(() => json({ results: [{ index: 0, relevance_score: 0.9 }] }));
    expect(await runDecision(MEGA_REQUEST, { model: megaRankId })).toMatchObject({
      answers: { relevance: { type: 'choice', choice: 'relevant' } },
    });
    const body = bodyOf(calls(fn)[0]) as { query: string };
    expect(body.query).toBe('Which invoice matches?\nInvoice INV-2291: four units at $250.');
    expect(body.query).not.toContain('\\n');
  });

  it('keeps keyless-provider rate limits in the normal cooldown chain', async () => {
    seed('aisense', 'clef'); const key = addKey('aisense', 'no-key');
    mockFetch(() => json({ error: 'daily quota' }, 429, { 'retry-after': '3600' }));
    await expect(runDecision(REQUEST, { model: 'clef' })).rejects.toMatchObject({ status: 429, retryAfterMs: 3600000 });
    expect(isOnCooldown('aisense', 'clef', key)).toBe(true);
  });

  it('sends Clairic fields, preserves nullable values and excludes it from choice auto-routing', async () => {
    seed('cloudflare', '@cf/cloudflare/clairic'); addKey('cloudflare', 'acct:tok');
    const request = { state: 'Invoice INV-2291: four units at $250 plus $80 shipping.', fields: { invoice_number: { type: 'text' as const }, total: { type: 'number' as const, decimals: 2, unit: 'USD' } } };
    const answers = { invoice_number: { type: 'text', value: null, p_null: 1 }, total: { type: 'number', value: 1080 } };
    const fn = mockFetch(() => json({ success: true, result: { model: 'clairic', answers, truncated: false, usage: { input_tokens: 288 } } }));
    expect(await runDecision(request)).toMatchObject({ model: '@cf/cloudflare/clairic', answers, truncated: false, usage: { input_tokens: 288, output_tokens: 0 } });
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'clairic', ...request });
    await expect(runDecision(REQUEST, { model: '@cf/cloudflare/clairic' })).rejects.toMatchObject({ status: 400 });
    await expect(runDecision(request, { model: '@cf/cloudflare/clef-flash' })).rejects.toMatchObject({ status: 400 });
    getDb().prepare("UPDATE media_models SET enabled=0 WHERE model_id != '@cf/cloudflare/clairic'").run();
    expect(decisionsAvailable()).toBe(false);
    await expect(runDecision(REQUEST)).rejects.toMatchObject({ status: 503 });
    expect(calls(fn)).toHaveLength(1);
  });

  it('reports extraction cooldown rather than claiming no key is installed', async () => {
    seed('cloudflare', '@cf/cloudflare/clairic'); addKey('cloudflare', 'acct:tok');
    const request = { state: 'Invoice $20', fields: { total: { type: 'number' as const } } };
    mockFetch(() => json({ error: 'quota exceeded' }, 429, { 'retry-after': '60' }));
    await expect(runDecision(request)).rejects.toMatchObject({ status: 429 });
    await expect(runDecision(request)).rejects.toMatchObject({ status: 429, code: 'decision_keys_cooling_down' });
  });

  it('calls Cloudflare ai/run with the account from the key and the short model selector', async () => {
    addKey('cloudflare', 'acct123:cf-token');
    const fn = mockFetch(() => json({ success: true, result: { model: 'clef-flash', answers: ANSWERS, usage: { input_tokens: 219, output_tokens: 0 } } }));
    const out = await runDecision(REQUEST, { clientAgent: null });
    expect(out).toEqual({ model: '@cf/cloudflare/clef-flash', provider: 'cloudflare', answers: ANSWERS, usage: { input_tokens: 219, output_tokens: 0 } });
    const [url, init] = calls(fn)[0];
    expect(url).toBe('https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/@cf/cloudflare/clef-flash');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer cf-token');
    expect(bodyOf(calls(fn)[0])).toEqual({ model: 'clef-flash', state: REQUEST.state, questions: REQUEST.questions });
    expect(logRows()).toEqual([{ model_id: '@cf/cloudflare/clef-flash', platform: 'cloudflare', status: 'ok', question_count: 1, input_tokens: 219 }]);
  });

  it('calls OpenRouter alpha decisions with the full model id', async () => {
    addKey('openrouter', 'sk-or-test');
    const fn = mockFetch(() => json({ model: 'inception/mercury-decide-20260930', answers: ANSWERS, usage: { input_tokens: 156, output_tokens: 1, cost: 0 } }));
    const out = await runDecision(REQUEST, { model: 'inception/mercury-decide:free', clientAgent: null });
    expect(out.provider).toBe('openrouter');
    expect(out.answers).toEqual(ANSWERS);
    expect(calls(fn)[0][0]).toBe('https://openrouter.ai/api/alpha/decisions');
    expect(bodyOf(calls(fn)[0]).model).toBe('inception/mercury-decide:free');
  });

  it("'auto' falls over to the next model when the first one's key is rate limited", async () => {
    const cfKey = addKey('cloudflare', 'acct:tok');
    addKey('openrouter', 'sk-or');
    const fn = mockFetch(url => url.includes('cloudflare')
      ? json({ errors: [{ message: 'rate limited' }] }, 429, { 'retry-after': '30' })
      : json({ answers: ANSWERS, usage: { input_tokens: 150, output_tokens: 1 } }));
    const out = await runDecision(REQUEST, { model: 'auto', clientAgent: null });
    expect(out.provider).toBe('openrouter');
    expect(calls(fn)).toHaveLength(2);
    expect(isOnCooldown('cloudflare', '@cf/cloudflare/clef-flash', cfKey)).toBe(true);
    expect(logRows().map(r => r.status)).toEqual(['error', 'ok']);
  });

  it('honours a back-off stated in the error body when there is no header', async () => {
    addKey('cloudflare', 'acct:tok');
    // A Gemini-shaped RetryInfo in the body with no Retry-After header: the
    // chat path (buildUpstreamError) already reads it; the decision chain must too.
    mockFetch(() => json({ error: { message: 'busy', retry_delay: '45s' } }, 429));
    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);
    expect(err).toBeInstanceOf(DecisionError);
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(45_000);
  });

  it('caps an oversized error body while keeping a stated back-off from its prefix (#93)', async () => {
    addKey('cloudflare', 'acct:tok');
    const prefix = new TextEncoder().encode('{"error":{"message":"busy","retry_delay":"45s"}}');
    let pulls = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(prefix);
        else if (pulls > 20) controller.close();
        else controller.enqueue(new Uint8Array(8192).fill(32));
      },
      cancel() { cancelled = true; },
    });
    mockFetch(() => new Response(stream, { status: 429 }));

    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);

    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(45_000);
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(5);
  });

  it('prefers a header Retry-After over a body hint', async () => {
    addKey('cloudflare', 'acct:tok');
    mockFetch(() => json({ error: { message: 'busy', retry_delay: '45s' } }, 429, { 'retry-after': '12' }));
    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);
    expect(err.retryAfterMs).toBe(12_000);
  });

  it('skips models whose platform has no key', async () => {
    addKey('openrouter');
    const fn = mockFetch(() => json({ answers: ANSWERS, usage: {} }));
    const out = await runDecision(REQUEST, { clientAgent: null });
    expect(out.provider).toBe('openrouter');
    expect(calls(fn)).toHaveLength(1);
  });

  it('says how to fix it when no platform key exists', async () => {
    await expect(runDecision(REQUEST, { clientAgent: null })).rejects.toMatchObject({ status: 503, code: 'no_decision_keys' });
    expect(decisionsAvailable()).toBe(false);
  });

  it('rejects an unknown or turned-off model with a 400', async () => {
    addKey('openrouter');
    await expect(runDecision(REQUEST, { model: 'nope', clientAgent: null })).rejects.toMatchObject({ status: 400 });
    const id = listDecisionModels().find(m => m.platform === 'openrouter')!.id;
    expect(setDecisionModelEnabled(id, false)).toBe(true);
    await expect(runDecision(REQUEST, { model: 'inception/mercury-decide:free', clientAgent: null }))
      .rejects.toThrow(/turned off/);
  });

  it('does not pass an upstream 401 through as the caller\'s fault', async () => {
    addKey('cloudflare', 'acct:bad');
    mockFetch(() => json({ errors: [{ message: 'bad token' }] }, 401));
    const err = await runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null }).catch(e => e);
    expect(err).toBeInstanceOf(DecisionError);
    expect(err.status).toBe(502);
  });

  it('treats a Cloudflare success:false body as a failure', async () => {
    addKey('cloudflare', 'acct:tok');
    mockFetch(() => json({ success: false, errors: [{ message: 'model error' }] }));
    await expect(runDecision(REQUEST, { model: '@cf/cloudflare/clef-flash', clientAgent: null })).rejects.toMatchObject({ status: 502 });
  });

  it('lists models with key counts and monthly usage', async () => {
    addKey('cloudflare', 'acct:tok');
    mockFetch(() => json({ success: true, result: { answers: ANSWERS, usage: { input_tokens: 10 } } }));
    await runDecision(REQUEST, { clientAgent: null });
    const [cf, or] = listDecisionModels();
    expect(cf).toMatchObject({ modelId: '@cf/cloudflare/clef-flash', enabled: true, keyCount: 1, healthyKeyCount: 1, decisionsThisMonth: 1, contextWindow: 24576 });
    expect(or).toMatchObject({ modelId: 'inception/mercury-decide:free', keyCount: 0, decisionsThisMonth: 0 });
  });

  it('counts only the credentials for each custom decision model endpoint', () => {
    const first = addKey('custom', 'first-test-key');
    const sibling = addKey('custom', 'sibling-test-key');
    const second = addKey('custom', 'second-test-key');
    addKey('cloudflare', 'acct:fixture');
    const db = getDb();
    db.prepare("UPDATE api_keys SET base_url = ? WHERE id IN (?, ?)").run('https://first.invalid/v1', first, sibling);
    db.prepare("UPDATE api_keys SET base_url = ?, enabled = 0 WHERE id = ?").run('https://second.invalid/v1', second);
    const insert = db.prepare(`
      INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
      VALUES ('custom', ?, ?, 'decision', 20, 1, '', ?)
    `);
    insert.run('first-model', 'First', first);
    insert.run('second-model', 'Second', second);
    insert.run('unbound-model', 'Unbound', null);

    const rows = listDecisionModels();
    expect(rows.find(m => m.modelId === 'first-model')).toMatchObject({ keyCount: 2, healthyKeyCount: 2 });
    expect(rows.find(m => m.modelId === 'second-model')).toMatchObject({ keyCount: 1, healthyKeyCount: 0 });
    expect(rows.find(m => m.modelId === 'unbound-model')).toMatchObject({ keyCount: 0, healthyKeyCount: 0 });
    expect(rows.find(m => m.platform === 'cloudflare')).toMatchObject({ keyCount: 1, healthyKeyCount: 1 });
  });

  it('keeps monthly usage separate for custom decision endpoints sharing a model id (#326)', () => {
    const first = addKey('custom', 'first-test-key');
    const second = addKey('custom', 'second-test-key');
    const db = getDb();
    db.prepare('UPDATE api_keys SET base_url = ? WHERE id = ?').run('https://first.invalid/v1', first);
    db.prepare('UPDATE api_keys SET base_url = ? WHERE id = ?').run('https://second.invalid/v1', second);
    const insertModel = db.prepare(`
      INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id, endpoint_scope)
      VALUES ('custom', 'shared-model', ?, 'decision', 20, 1, '', ?, ?)
    `);
    insertModel.run('First', first, 'https://first.invalid/v1');
    insertModel.run('Second', second, 'https://second.invalid/v1');
    const insertRequest = db.prepare(`
      INSERT INTO decision_requests (model_id, platform, key_id, status)
      VALUES ('shared-model', 'custom', ?, 'ok')
    `);
    insertRequest.run(first);
    insertRequest.run(second);

    const rows = listDecisionModels().filter(m => m.modelId === 'shared-model');
    expect(rows).toHaveLength(2);
    expect(rows.map(m => [m.endpointScope, m.decisionsThisMonth]).sort()).toEqual([
      ['https://first.invalid/v1', 1],
      ['https://second.invalid/v1', 1],
    ]);
  });

  it('keeps built-in decision monthly usage keyed by model even when the key has a base URL (#326)', () => {
    const keyId = addKey('cloudflare', 'acct:tok');
    const db = getDb();
    db.prepare('UPDATE api_keys SET base_url = ? WHERE id = ?').run('https://relay.example/v1', keyId);
    db.prepare(`
      INSERT INTO decision_requests (model_id, platform, key_id, status)
      VALUES ('@cf/cloudflare/clef-flash', 'cloudflare', ?, 'ok')
    `).run(keyId);
    const cf = listDecisionModels().find(m => m.platform === 'cloudflare');
    expect(cf).toMatchObject({ decisionsThisMonth: 1, endpointScope: '' });
  });

  it('keeps decision models off the image/audio media list', () => {
    expect(listAllMediaModels().some(m => m.modality === 'decision')).toBe(false);
  });

  it('only toggles decision rows', () => {
    getDb().prepare(`INSERT INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label)
                     VALUES ('cloudflare', 'img', 'Img', 'image', 0, 1, '')`).run();
    const imageId = (getDb().prepare("SELECT id FROM media_models WHERE model_id = 'img'").get() as { id: number }).id;
    expect(setDecisionModelEnabled(imageId, false)).toBe(false);
  });
});
