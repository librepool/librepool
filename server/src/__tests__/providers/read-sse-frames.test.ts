import { describe, it, expect, vi, afterEach } from 'vitest';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { resetTimeoutWarnings } from '../../lib/provider-timeout.js';
import type { ChatMessage } from '@librepool/shared/types.js';
import type { ChatCompletionChunk } from '@librepool/shared/types.js';

const MESSAGES: ChatMessage[] = [{ role: 'user', content: 'hi' }];

const CONTENT_CHUNK = '{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hello"},"finish_reason":null}]}';
const FINISH_CHUNK = '{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}';

function makeProvider(): OpenAICompatProvider {
  return new OpenAICompatProvider({
    platform: 'groq',
    name: 'TestProvider',
    baseUrl: 'https://api.test.com/v1',
    timeoutMs: 5000,
  });
}

function sseResponse(body: string): Response {
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function collect(gen: AsyncGenerator<ChatCompletionChunk>): Promise<ChatCompletionChunk[]> {
  const out: ChatCompletionChunk[] = [];
  for await (const chunk of gen) out.push(chunk);
  return out;
}

afterEach(() => {
  delete process.env.PROVIDER_STREAM_STALL_TIMEOUT_MS;
  resetTimeoutWarnings();
  vi.restoreAllMocks();
});

describe('readSseFrames data: prefix (issue #1087)', () => {
  it('parses data: {json} with a space after the colon', async () => {
    const body = `data: ${CONTENT_CHUNK}\n\ndata: ${FINISH_CHUNK}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('parses data:{json} with no space after the colon', async () => {
    const body = `data:${CONTENT_CHUNK}\n\ndata:${FINISH_CHUNK}\n\ndata:[DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('terminates on data:[DONE] with no space', async () => {
    const body = `data: ${CONTENT_CHUNK}\n\ndata:[DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks).toHaveLength(1);
  });

  it('parses mixed space and no-space frames in one stream', async () => {
    const body = [
      `data: ${CONTENT_CHUNK}`,
      `data:${FINISH_CHUNK}`,
      'data: [DONE]',
    ].join('\n\n') + '\n\n';
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('ignores SSE comment lines like : keepalive', async () => {
    const body = `: keepalive\n\ndata: ${CONTENT_CHUNK}\n\n: ping\n\ndata: ${FINISH_CHUNK}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('skips malformed data: lines and still parses later frames', async () => {
    const body = `data:\n\ndata: not-json\n\ndata: ${CONTENT_CHUNK}\n\ndata: ${FINISH_CHUNK}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('does not emit a partial prefix of a malformed multi-line event (#706)', async () => {
    const body = `data: ${CONTENT_CHUNK}\ndata: not-json\n\ndata: ${FINISH_CHUNK}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).not.toContain('hello');
  });

  it('does not emit valid lines or [DONE] from an event with a malformed trailing line (#706)', async () => {
    const body = `data: [DONE]\ndata: not-json\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks: ChatCompletionChunk[] = [];
    let thrown: unknown;
    try {
      for await (const chunk of provider.streamChatCompletion('k', MESSAGES, 'm')) chunks.push(chunk);
    } catch (err) {
      thrown = err;
    }
    expect(chunks).toHaveLength(0);
    expect(String(thrown)).toMatch(/stream ended unexpectedly/);
  });

  it('does not emit a valid first line when a later line in the same event fails to parse (#706)', async () => {
    const body = `data: ${CONTENT_CHUNK}\ndata: {"broken":\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).not.toContain('hello');
  });

  it('does not mark the stream complete from a line rejected by multi-line fallback (#706)', async () => {
    const body = `data: ${FINISH_CHUNK}\ndata: not-json\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    await expect(collect(provider.streamChatCompletion('k', MESSAGES, 'm')))
      .rejects.toThrow(/stream ended unexpectedly/);
  });

  it('parses a final frame with no trailing newline', async () => {
    const body = `data: ${CONTENT_CHUNK}\n\ndata: ${FINISH_CHUNK}`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('treats a trailing [DONE] with no newline as a clean end', async () => {
    const body = `data: ${CONTENT_CHUNK}\n\ndata: [DONE]`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks).toHaveLength(1);
  });

  it('parses CR-only line endings', async () => {
    const body = `data: ${CONTENT_CHUNK}\r\rdata: ${FINISH_CHUNK}\r\rdata: [DONE]\r\r`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('parses a content event whose JSON is split across multiple data: lines (#646)', async () => {
    const splitAt = CONTENT_CHUNK.indexOf(',"choices"') + 1;
    const body = `data: ${CONTENT_CHUNK.slice(0, splitAt)}\ndata: ${CONTENT_CHUNK.slice(splitAt)}\n\ndata: ${FINISH_CHUNK}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('parses a finish event split across multiple data: lines instead of treating it as truncated (#646)', async () => {
    const splitAt = FINISH_CHUNK.indexOf(',"choices"') + 1;
    const body = `data: ${CONTENT_CHUNK}\n\ndata: ${FINISH_CHUNK.slice(0, splitAt)}\ndata: ${FINISH_CHUNK.slice(splitAt)}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('accepts an upstream that hard-wraps a JSON payload mid-token (#646)', async () => {
    const body = `data: ${CONTENT_CHUNK.slice(0, 40)}\ndata: ${CONTENT_CHUNK.slice(40)}\n\ndata: ${FINISH_CHUNK}\n\ndata: [DONE]\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
  });

  it('parses consecutive data: frames with no blank-line separator (#706)', async () => {
    const body = `data: ${CONTENT_CHUNK}\ndata: ${FINISH_CHUNK}\ndata: [DONE]\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const chunks = await collect(provider.streamChatCompletion('k', MESSAGES, 'm'));
    expect(chunks.map(c => c.choices?.[0]?.delta?.content ?? '')).toContain('hello');
    expect(chunks.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('streams consecutive data: frames before EOF (#706)', async () => {
    const encoder = new TextEncoder();
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(c) { controller = c; },
    });
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }));

    const gen = provider.streamChatCompletion('k', MESSAGES, 'm');
    const first = Promise.race([
      gen.next(),
      new Promise<null>(resolve => setTimeout(() => resolve(null), 250)),
    ]);
    controller.enqueue(encoder.encode(`data: ${CONTENT_CHUNK}\ndata: ${FINISH_CHUNK}\n`));
    const early = await first;
    if (early === null) {
      controller.close();
    }
    expect(early).not.toBeNull();
    expect((early as IteratorResult<ChatCompletionChunk>).value?.choices?.[0]?.delta?.content).toBe('hello');

    controller.enqueue(encoder.encode('data: [DONE]\n'));
    controller.close();
    const rest: ChatCompletionChunk[] = [];
    for await (const chunk of gen) rest.push(chunk);
    expect(rest.some(c => c.choices?.[0]?.finish_reason === 'stop')).toBe(true);
  });

  it('rejects an event whose data lines exceed the per-event cap (#706)', async () => {
    const big = 'a'.repeat(700_000);
    const body = `data: ${big}\ndata: ${big}\ndata: ${big}\ndata: ${big}\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    await expect(collect(provider.streamChatCompletion('k', MESSAGES, 'm'))).rejects.toThrow(/Oversized SSE event/);
  });

  it('throws when the stream ends without [DONE] or finish_reason', async () => {
    const body = `data: ${CONTENT_CHUNK}\n\n`;
    const provider = makeProvider();
    vi.spyOn(global, 'fetch').mockResolvedValue(sseResponse(body));

    const err = await collect(provider.streamChatCompletion('k', MESSAGES, 'm')).then(() => null, e => e);
    expect(err).not.toBeNull();
    expect(err.message).toContain('stream ended unexpectedly');
    expect(err.message).toContain('no [DONE], no finish_reason');
  });
});
