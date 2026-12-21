import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk } from '@librepool/shared/types.js';
import { IdentityCheckedProvider, type StreamIdentityPolicy } from '../../providers/identity-checked.js';

const messages = [{ role: 'user' as const, content: 'Hi' }];

function chunk(returned: string | undefined): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 1,
    ...(returned !== undefined ? { model: returned } : {}),
    choices: returned === undefined
      ? []
      : [{ index: 0, delta: { content: 'OK' }, finish_reason: null }],
  } as unknown as ChatCompletionChunk;
}

function sse(...chunks: unknown[]): Response {
  return new Response(
    chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

class TestProvider extends IdentityCheckedProvider {
  readonly servableChecks: string[] = [];
  private readonly acceptAlias: boolean;
  private readonly servableRejects?: string;
  constructor(policy: StreamIdentityPolicy, options: { acceptAlias?: boolean; servableRejects?: string } = {}) {
    super({ platform: 'groq', name: 'TestProvider', baseUrl: 'https://example.test/v1' }, policy);
    this.acceptAlias = options.acceptAlias ?? false;
    this.servableRejects = options.servableRejects;
  }
  protected override accepts(requested: string, returned: string | undefined): boolean {
    return super.accepts(requested, returned) || (this.acceptAlias && returned === `${requested}-alias`);
  }
  protected override assertServable(modelId: string): void {
    this.servableChecks.push(modelId);
    if (modelId === this.servableRejects) {
      throw Object.assign(new Error(`${modelId} is not servable`), { status: 400 });
    }
  }
}

async function collect(provider: IdentityCheckedProvider, model: string): Promise<ChatCompletionChunk[]> {
  const chunks: ChatCompletionChunk[] = [];
  for await (const c of provider.streamChatCompletion('test-key', messages, model)) chunks.push(c);
  return chunks;
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('IdentityCheckedProvider policies', () => {
  it('every-chunk rejects a modelless chunk and an unnamed stream with status 502', async () => {
    const provider = new TestProvider('every-chunk');
    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk('test-model'), chunk(undefined)));
    await expect(collect(provider, 'test-model')).rejects.toMatchObject({ status: 502 });

    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(undefined)));
    await expect(collect(provider, 'test-model')).rejects.toMatchObject({ status: 502 });
  });

  it('skip-unnamed skips modelless chunks and accepts an unnamed stream', async () => {
    const provider = new TestProvider('skip-unnamed');
    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk('test-model'), chunk(undefined)));
    await expect(collect(provider, 'test-model')).resolves.toHaveLength(2);

    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(undefined)));
    await expect(collect(provider, 'test-model')).resolves.toHaveLength(1);

    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk('other-model')));
    await expect(collect(provider, 'test-model')).rejects.toMatchObject({ status: 502 });
  });

  it('require-identified rejects an unnamed stream but skips unnamed chunks after a named one', async () => {
    const provider = new TestProvider('require-identified');
    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(undefined)));
    await expect(collect(provider, 'test-model')).rejects.toMatchObject({ status: 502 });

    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk('test-model'), chunk(undefined)));
    await expect(collect(provider, 'test-model')).resolves.toHaveLength(2);
  });

  it('require-identified rejects a modelless completion chunk after a named one', async () => {
    const provider = new TestProvider('require-identified');
    const unnamed = {
      ...chunk(undefined),
      choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: null }],
    };
    vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk('test-model'), unnamed));
    await expect(collect(provider, 'test-model')).rejects.toMatchObject({ status: 502 });
  });

  it('checks non-stream identity, accepts aliases, and runs assertServable on both paths', async () => {
    const provider = new TestProvider('every-chunk', { acceptAlias: true, servableRejects: 'blocked-model' });
    vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({
      id: 'x', object: 'chat.completion', created: 1, model: 'test-model-alias',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }));
    await expect(provider.chatCompletion('test-key', messages, 'test-model')).resolves.toMatchObject({ model: 'test-model-alias' });

    vi.spyOn(global, 'fetch').mockResolvedValue(Response.json({
      id: 'x', object: 'chat.completion', created: 1, model: 'other-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    }));
    await expect(provider.chatCompletion('test-key', messages, 'test-model')).rejects.toMatchObject({
      status: 502, message: 'TestProvider returned a different or missing model identity',
    });

    await expect(provider.chatCompletion('test-key', messages, 'blocked-model')).rejects.toMatchObject({
      status: 400, message: 'blocked-model is not servable',
    });
    await expect(collect(provider, 'blocked-model')).rejects.toMatchObject({ status: 400 });
    expect(provider.servableChecks).toEqual(['test-model', 'test-model', 'blocked-model', 'blocked-model']);
  });
});
