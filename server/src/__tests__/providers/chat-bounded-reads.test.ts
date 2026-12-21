import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ChatMessage } from '@librepool/shared/types.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { CloudflareProvider } from '../../providers/cloudflare.js';
import { CohereProvider } from '../../providers/cohere.js';
import { isRetryableError } from '../../lib/error-classify.js';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];

type OversizedBodyResult = {
  response: Response;
  pulls: () => number;
  cancelled: () => boolean;
};

/** A response whose body streams 1 MiB chunks of valid JSON padding forever
 *  until the consumer stops. An uncapped res.json() drains all chunks. */
function oversizedJsonBody(chunks = 48): OversizedBodyResult {
  const encoder = new TextEncoder();
  const head = encoder.encode('{"id":"x","object":"chat.completion","choices":[]');
  const chunkSize = 1024 * 1024;
  let produced = 0;
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (pulled >= chunks) {
        controller.close();
        return;
      }
      pulled += 1;
      if (produced === 0) {
        produced += 1;
        controller.enqueue(head);
        return;
      }
      produced += 1;
      controller.enqueue(new Uint8Array(chunkSize).fill(0x20));
    },
    cancel() {
      cancelled = true;
    },
  });
  return {
    response: new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
    pulls: () => pulled,
    cancelled: () => cancelled,
  };
}

function makeOpenAICompat(): OpenAICompatProvider {
  return new OpenAICompatProvider({
    platform: 'groq',
    name: 'TestProvider',
    baseUrl: 'https://api.test.com/v1',
    timeoutMs: 5000,
  });
}

function sseResponse(body: ReadableStream<Uint8Array>): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(gen: AsyncGenerator<ChatCompletionChunk>): Promise<ChatCompletionChunk[]> {
  const out: ChatCompletionChunk[] = [];
  for await (const chunk of gen) out.push(chunk);
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('chat provider non-streaming bodies are byte-capped (#123)', () => {
  it('OpenAI-compatible rejects an oversized 200 JSON body without draining it', async () => {
    const oversized = oversizedJsonBody();
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(oversized.response);

    const err = await makeOpenAICompat().chatCompletion('k', MESSAGES, 'm').catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect((err as Error).message).toMatch(/TestProvider/);
    expect((err as Error).message).toMatch(/non-JSON|OpenAI-compatible|exceeded/i);
    expect(isRetryableError(err)).toBe(true);
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBeLessThan(40);
  });

  it('Cohere rejects an oversized 200 success body without draining it', async () => {
    const oversized = oversizedJsonBody();
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(oversized.response);

    const err = await new CohereProvider().chatCompletion('k', MESSAGES, 'command-a-03-2025').catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect((err as Error).message).toMatch(/Cohere/);
    expect((err as Error).message).toMatch(/non-JSON/i);
    expect(isRetryableError(err)).toBe(true);
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBeLessThan(40);
  });

  it('Cloudflare rejects an oversized 200 success body without draining it', async () => {
    const oversized = oversizedJsonBody();
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(oversized.response);

    const err = await new CloudflareProvider()
      .chatCompletion('acc123:tok', MESSAGES, '@cf/meta/llama-3.1-70b-instruct')
      .catch(e => e);

    expect(err).toMatchObject({ status: 502 });
    expect((err as Error).message).toMatch(/Cloudflare/);
    expect((err as Error).message).toMatch(/non-JSON|exceeded/i);
    expect(isRetryableError(err)).toBe(true);
    expect(oversized.cancelled()).toBe(true);
    expect(oversized.pulls()).toBeLessThan(40);
  });

  it('parses a normal JSON completion body identically', async () => {
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(JSON.stringify({
      id: 'chatcmpl-ok',
      object: 'chat.completion',
      created: 1,
      model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }), { status: 200, headers: { 'content-type': 'application/json' } }));

    const result = await makeOpenAICompat().chatCompletion('k', MESSAGES, 'm');
    expect(result.choices[0]?.message?.content).toBe('hello');
    expect(result._routed_via).toEqual({ platform: 'groq', model: 'm' });
  });
});

describe('readSseFrames pending-line cap (#123)', () => {
  it('throws a classified error on a newline-less stream once the line cap is exceeded', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(0x61); // 'a' with no newline, ever
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulled >= 64) {
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(sseResponse(body));

    const err = await collect(makeOpenAICompat().streamChatCompletion('k', MESSAGES, 'm')).then(() => null, e => e);

    expect(err).not.toBeNull();
    expect(err).toMatchObject({ status: 502 });
    expect((err as Error).message).toMatch(/TestProvider/);
    expect((err as Error).message).toMatch(/SSE|oversized|stream/i);
    expect(isRetryableError(err)).toBe(true);
    expect(cancelled).toBe(true);
    expect(body.locked).toBe(false);
    expect(pulled).toBeLessThan(40);
  });

  it('parses normal data frames identically', async () => {
    const content = '{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}';
    const finish = '{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}';
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(
      `data: ${content}\n\ndata: ${finish}\n\ndata: [DONE]\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    ));

    const chunks = await collect(makeOpenAICompat().streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });
});
