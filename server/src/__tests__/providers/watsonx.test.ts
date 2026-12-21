import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk } from '@librepool/shared/types.js';
import { WatsonxProvider, watsonxCredentials, WATSONX_IAM_URL } from '../../providers/watsonx.js';
import { initDb, getDb } from '../../db/index.js';
import { getProvider } from '../../providers/index.js';
import { AUTH_JSON_PROVIDER_MAP, detectPlatform, parseKeysFromFile } from '../../lib/key-parser.js';
import { BUILTIN_DISCOVERY_PLATFORMS } from '../../services/builtin-model-discovery.js';
import { isAutoDiscoveryEligible } from '../../services/builtin-model-discovery.js';
import { isRetryableError } from '../../lib/error-classify.js';

const projectId = '11111111-2222-3333-4444-555555555555';
const apiKey = 'ibm-api-key-test-not-a-real-key';
const credential = `${projectId}:${apiKey}`;
const model = 'meta-llama/llama-3-1-8b-instruct';
const chatUrl = 'https://us-south.ml.cloud.ibm.com/ml/v1/text/chat?version=2024-10-07';
const streamUrl = 'https://us-south.ml.cloud.ibm.com/ml/v1/text/chat_stream?version=2024-10-07';

const json = (body: unknown, status = 200, headers = {}) => new Response(JSON.stringify(body), { status, headers });
const iam = (token = 'iam-token-1') => json({ access_token: token, token_type: 'Bearer', expires_in: 3600 });
const completionBody = (returnedModel: unknown = model, content: unknown = 'OK') => ({
  id: 'watsonx-test', model_id: returnedModel, model: returnedModel, created: 1,
  choices: [{ index: 0, message: { role: 'assistant', content, reasoning_content: 'thinking' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
});
const completion = (returnedModel?: unknown, content?: unknown) => json(completionBody(returnedModel, content));
const sseFrame = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: 'watsonx-test', object: 'chat.completion.chunk', created: 1, model_id: model,
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const stream = (...events: unknown[]) => new Response(
  events.map(x => `data: ${JSON.stringify(x)}\n\n`).join('') + 'data: [DONE]\n\n',
  { headers: { 'Content-Type': 'text/event-stream' } },
);

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  delete process.env.WATSONX_URL;
  initDb(':memory:');
});
afterEach(() => { vi.restoreAllMocks(); delete process.env.WATSONX_URL; getDb().close(); });

describe('IBM watsonx.ai provider', () => {
  it('registers, imports keys and leaves model discovery to the signed catalog', () => {
    expect(getProvider('watsonx')).toBeInstanceOf(WatsonxProvider);
    expect(getDb().prepare("SELECT COUNT(*) n FROM models WHERE platform='watsonx'").get()).toEqual({ n: 0 });
    expect(isAutoDiscoveryEligible(getDb(), 'watsonx')).toBe(false);
    expect(BUILTIN_DISCOVERY_PLATFORMS).not.toContain('watsonx');
    expect(detectPlatform('WATSONX_')).toBe('watsonx');
    expect(AUTH_JSON_PROVIDER_MAP.watsonx).toBe('watsonx');
    const parsed = parseKeysFromFile(`WATSONX_PROJECT_ID=${projectId}\nWATSONX_APIKEY=${apiKey}`, 'keys.env');
    expect(parsed.keys[0].platform).toBe('watsonx');
    expect(parsed.keys[0].rawKey).toBe(`WATSONX_APIKEY=${credential}`);
    // Region/auth metadata is never imported as a credential.
    expect(parseKeysFromFile('WATSONX_URL=https://eu-de.ml.cloud.ibm.com', 'keys.env').keys).toHaveLength(0);
    expect(parseKeysFromFile(`WATSONX_PROJECT_ID=${projectId}`, 'keys.env').keys).toHaveLength(0);
  });

  it('parses the project_id:api_key composite credential', () => {
    expect(watsonxCredentials(credential)).toEqual({ projectId, apiKey });
    expect(() => watsonxCredentials('no-colon')).toThrow(/project_id:api_key/);
    expect(() => watsonxCredentials(`${projectId}:`)).toThrow(/project_id:api_key/);
    expect(() => watsonxCredentials(`:${apiKey}`)).toThrow(/project_id:api_key/);
  });

  it('rejects a malformed credential before any fetch', async () => {
    const fetch = vi.spyOn(global, 'fetch');
    await expect(new WatsonxProvider().chatCompletion('no-colon', [], model)).rejects.toMatchObject({ status: 401 });
    await expect(new WatsonxProvider().validateKey('no-colon')).resolves.toMatchObject({ valid: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('validates the API key with one IAM exchange and no chat call', async () => {
    const fetch = vi.spyOn(global, 'fetch').mockResolvedValueOnce(iam());
    await expect(new WatsonxProvider().validateKey(credential)).resolves.toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch.mock.calls[0][0]).toBe(WATSONX_IAM_URL);
    expect(fetch.mock.calls[0][1]?.method).toBe('POST');
    expect(new Headers(fetch.mock.calls[0][1]?.headers).get('content-type')).toContain('application/x-www-form-urlencoded');
    const body = String(fetch.mock.calls[0][1]?.body);
    expect(body).toContain('grant_type=urn%3Aibm%3Aparams%3Aoauth%3Agrant-type%3Aapikey');
    expect(body).toContain(`apikey=${encodeURIComponent(apiKey)}`);
  });

  it('reports a rejected API key as invalid and other IAM failures as inconclusive', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(json({ error: 'invalid apikey' }, 400));
    await expect(new WatsonxProvider().validateKey(credential)).resolves.toMatchObject({ valid: false });
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(json({ error: 'boom' }, 500));
    await expect(new WatsonxProvider().validateKey(credential)).rejects.toMatchObject({ status: 500 });
  });

  it('exchanges the IAM token once and reuses it across calls', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(completion())
      .mockResolvedValueOnce(completion());
    const p = new WatsonxProvider();
    await p.chatCompletion(credential, [], model);
    await p.chatCompletion(credential, [], model);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(fetch.mock.calls[0][0]).toBe(WATSONX_IAM_URL);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer iam-token-1');
    expect(new Headers(fetch.mock.calls[2][1]?.headers).get('authorization')).toBe('Bearer iam-token-1');
  });

  it('preserves auth, native request shape, usage and routing attribution', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(completion());
    const response = await getProvider('watsonx')!.chatCompletion(credential,
      [{ role: 'user', content: 'OK' }], model, { max_tokens: 128, temperature: 0.2 });
    expect(fetch.mock.calls[1][0]).toBe(chatUrl);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer iam-token-1');
    expect(JSON.parse(String(fetch.mock.calls[1][1]?.body))).toMatchObject({
      model_id: model, project_id: projectId, max_completion_tokens: 128, temperature: 0.2,
      messages: [{ role: 'user', content: 'OK' }],
    });
    expect(response.model).toBe(model);
    expect(response.choices[0].message.content).toBe('OK');
    expect(response.choices[0].message.reasoning_content).toBe('thinking');
    expect(response.usage).toEqual({ prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
    expect(response._routed_via).toEqual({ platform: 'watsonx', model });
  });

  it('accepts a tool-call response with null content', async () => {
    const toolCall = json({
      id: 'watsonx-test', model_id: model, created: 1,
      choices: [{ index: 0, message: { role: 'assistant', content: null,
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{}' } }] },
        finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
    });
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(toolCall);
    const response = await new WatsonxProvider().chatCompletion(credential, [], model);
    expect(response.choices[0].finish_reason).toBe('tool_calls');
    expect(response.choices[0].message.tool_calls).toHaveLength(1);
  });

  it.each(['other-model', undefined])('rejects mismatched or missing model identity (%s)', async returnedModel => {
    // Override after the spread: passing undefined to the helper would hit
    // its default parameter, and JSON.stringify drops the undefined keys, so
    // the `undefined` case is the missing-identity case.
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(json({ ...completionBody(), model_id: returnedModel, model: returnedModel }));
    await expect(new WatsonxProvider().chatCompletion(credential, [], model)).rejects.toMatchObject({ status: 502 });
  });

  it('rejects an empty completion with no content, tools or reasoning', async () => {
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(json({
        id: 'watsonx-test', model_id: model, created: 1,
        choices: [{ index: 0, message: { role: 'assistant', content: '' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
      }));
    await expect(new WatsonxProvider().chatCompletion(credential, [], model)).rejects.toMatchObject({ status: 502 });
  });

  it('caps the non-streaming chat body and classifies overflow as malformed (#189)', async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 40) { controller.close(); return; }
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } }));
    await expect(new WatsonxProvider().chatCompletion(credential, [], model)).rejects.toMatchObject({
      status: 502,
      message: expect.stringMatching(/invalid or empty completion/),
    });
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(40);
  });

  it.each([
    ['HTML', '<!DOCTYPE html><html><body>gateway error</body></html>'],
    ['truncated JSON', '{"id":"watsonx-test","choices":[{"message":'],
  ])('classifies a non-JSON 200 chat response (%s) as a retryable 502 naming watsonx.ai (#85)', async (_kind, body) => {
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(new Response(body, { status: 200, headers: { 'content-type': 'text/html' } }));
    const err = await new WatsonxProvider().chatCompletion(credential, [], model).catch(e => e);
    expect(err).not.toBeInstanceOf(SyntaxError);
    expect(err).toMatchObject({ status: 502 });
    expect((err as Error).message).toMatch(/watsonx\.ai/i);
    expect((err as Error).message).toMatch(/non-JSON/i);
    expect((err as Error).message).not.toMatch(/Unexpected token|Unexpected end of JSON|JSON at position/);
    expect(isRetryableError(err)).toBe(true);
  });

  it('leaves an aborted 200 body read classified as the abort error (#85)', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.error(abortError); },
      }), { status: 200 }));
    const err = await new WatsonxProvider().chatCompletion(credential, [], model).catch(e => e);
    expect(err).toMatchObject({ name: 'AbortError' });
    expect((err as Error).message).toMatch(/aborted/i);
    expect((err as Error).message).not.toMatch(/non-JSON/);
  });

  it('streams via chat_stream, normalizing model_id and reasoning deltas', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(stream(
        sseFrame({ role: 'assistant' }),
        sseFrame({ reasoning: 'thinking' }),
        sseFrame({ content: 'OK' }, 'stop'),
      ));
    const chunks: ChatCompletionChunk[] = [];
    for await (const chunk of new WatsonxProvider().streamChatCompletion(credential, [], model)) chunks.push(chunk);
    expect(fetch.mock.calls[1][0]).toBe(streamUrl);
    expect(chunks).toHaveLength(3);
    expect(chunks.every(c => c.model === model)).toBe(true);
    expect(chunks[1].choices[0].delta.reasoning_content).toBe('thinking');
    expect(chunks[2].choices[0].delta.content).toBe('OK');
  });

  it('retries once on a stale-token 401 with a fresh IAM token', async () => {
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam('iam-token-1'))
      .mockResolvedValueOnce(json({ error: 'expired' }, 401))
      .mockResolvedValueOnce(iam('iam-token-2'))
      .mockResolvedValueOnce(completion());
    const response = await new WatsonxProvider().chatCompletion(credential, [], model);
    expect(response.choices[0].message.content).toBe('OK');
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(new Headers(fetch.mock.calls[1][1]?.headers).get('authorization')).toBe('Bearer iam-token-1');
    expect(new Headers(fetch.mock.calls[3][1]?.headers).get('authorization')).toBe('Bearer iam-token-2');
  });

  it('drops an expired IAM token even when the re-exchange fails or is never retried (#668)', async () => {
    const { createHash } = await import('node:crypto');
    const provider = new WatsonxProvider();
    const cache = (provider as unknown as { iamCache: Map<string, { accessToken: string; expiresAtMs: number }> }).iamCache;
    const keyHash = (value: string) => createHash('sha256').update(value).digest('hex');

    // Expired token for this key: re-exchange fails with HTTP 500.
    cache.set(keyHash(apiKey), { accessToken: 'expired-token', expiresAtMs: Date.now() - 1000 });
    vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(json({ error: 'boom' }, 500))
      .mockResolvedValueOnce(iam('fresh'))
      .mockResolvedValueOnce(completion());
    await expect(provider.chatCompletion(credential, [], model)).rejects.toMatchObject({ status: 500 });
    expect(cache.has(keyHash(apiKey))).toBe(false);
    expect(cache.size).toBe(0);

    // Another key's expired token is swept when a new exchange succeeds.
    cache.set(keyHash('other-api-key'), { accessToken: 'old', expiresAtMs: Date.now() - 1000 });
    await provider.chatCompletion(credential, [], model);
    expect(cache.has(keyHash('other-api-key'))).toBe(false);
    expect(cache.has(keyHash(apiKey))).toBe(true);
  });

  it('honors WATSONX_URL for the region, stripping a trailing slash', async () => {
    process.env.WATSONX_URL = 'https://eu-de.ml.cloud.ibm.com/';
    const fetch = vi.spyOn(global, 'fetch')
      .mockResolvedValueOnce(iam())
      .mockResolvedValueOnce(completion());
    await new WatsonxProvider().chatCompletion(credential, [], model);
    expect(fetch.mock.calls[1][0]).toBe('https://eu-de.ml.cloud.ibm.com/ml/v1/text/chat?version=2024-10-07');
  });

  it('fails fast on a malformed WATSONX_URL without spending an IAM exchange', async () => {
    process.env.WATSONX_URL = 'http://not-https.example.com';
    const fetch = vi.spyOn(global, 'fetch');
    await expect(new WatsonxProvider().chatCompletion(credential, [], model)).rejects.toMatchObject({ status: 500 });
    expect(fetch).not.toHaveBeenCalled();
  });
});
