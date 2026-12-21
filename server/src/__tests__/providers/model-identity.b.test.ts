import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ChatCompletionResponse } from '@librepool/shared/types.js';
import type { BaseProvider } from '../../providers/base.js';
import { initDb, getDb } from '../../db/index.js';
import { InferbaseProvider } from '../../providers/inferbase.js';
import { JamaiProvider } from '../../providers/jamai.js';
import { KenariProvider } from '../../providers/kenari.js';
import { KiosAPIProvider } from '../../providers/kiosapi.js';
import { LlmkiwiProvider } from '../../providers/llmkiwi.js';
import { LlmtrProvider } from '../../providers/llmtr.js';
import { LogfareProvider } from '../../providers/logfare.js';
import { LucidityProvider } from '../../providers/lucidity.js';
import { MeganovaProvider } from '../../providers/meganova.js';
import { MixlayerProvider } from '../../providers/mixlayer.js';
import { MoarkProvider } from '../../providers/moark.js';

const messages = [{ role: 'user' as const, content: 'Hi' }];

function completion(returned: string): ChatCompletionResponse {
  return {
    id: 'test',
    object: 'chat.completion',
    created: 1,
    model: returned,
    choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  };
}

function chunk(returned: string | undefined, content = 'OK'): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 1,
    ...(returned !== undefined ? { model: returned } : {}),
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
  } as unknown as ChatCompletionChunk;
}

function emptyChoicesChunk(): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 1,
    choices: [],
  } as unknown as ChatCompletionChunk;
}

function sse(...chunks: unknown[]): Response {
  return new Response(
    chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

interface ProviderCase {
  name: string;
  provider: BaseProvider;
  credential: string;
  model: string;
  goodReturned: string;
  wrongReturned: string;
  /** Does an empty-choices, modelless chunk after a good chunk pass or throw? */
  emptyChoicesAfterGood: 'passes' | 'throws';
  /** Does a stream where no chunk names a model pass or throw? */
  unnamedStream: 'passes' | 'throws';
}

const cases: ProviderCase[] = [
  {
    name: 'inferbase',
    provider: new InferbaseProvider(),
    credential: 'test-key',
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'jamai',
    provider: new JamaiProvider(),
    credential: 'proj_test:jamai_pat_test',
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'kenari',
    provider: new KenariProvider(),
    credential: 'test-key',
    model: 'test-model:free',
    goodReturned: 'test-model:free',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'kiosapi',
    provider: new KiosAPIProvider(),
    credential: 'test-key',
    model: 'meta/llama-3.1-8b',
    goodReturned: 'meta/llama-3.1-8b',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'llmkiwi',
    provider: new LlmkiwiProvider(),
    credential: 'test-key',
    model: 'hrllm',
    goodReturned: 'hrllm',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'llmtr',
    provider: new LlmtrProvider(),
    credential: 'test-key',
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'logfare',
    provider: new LogfareProvider(),
    credential: 'test-key',
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'lucidity',
    provider: new LucidityProvider(),
    credential: 'test-key',
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'meganova',
    provider: new MeganovaProvider(),
    credential: 'test-key',
    model: 'meganova-ai/manta-mini-1.0',
    goodReturned: 'meganova-ai/manta-mini-1.0',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'mixlayer',
    provider: new MixlayerProvider(),
    credential: 'test-key',
    model: 'test-model-free',
    goodReturned: 'test-model-free',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'moark',
    provider: new MoarkProvider(),
    credential: 'test-key',
    model: 'deepseek-v4-flash-0731',
    goodReturned: 'deepseek-v4-flash-0731',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
];

async function collectStream(
  provider: BaseProvider,
  credential: string,
  model: string,
): Promise<ChatCompletionChunk[]> {
  const chunks: ChatCompletionChunk[] = [];
  for await (const item of provider.streamChatCompletion(credential, messages, model)) chunks.push(item);
  return chunks;
}

async function streamOutcome(
  provider: BaseProvider,
  credential: string,
  model: string,
): Promise<{ status: 'passes'; chunks: ChatCompletionChunk[] } | { status: 'throws'; error: { status?: number } }> {
  try {
    return { status: 'passes', chunks: await collectStream(provider, credential, model) };
  } catch (error) {
    return { status: 'throws', error: error as { status?: number } };
  }
}

beforeEach(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

afterEach(() => {
  vi.restoreAllMocks();
  getDb().close();
});

describe('provider model identity characterization: part b', () => {
  for (const c of cases) {
    describe(c.name, () => {
      it('rejects a wrong non-stream model identity with status 502', async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(completion(c.wrongReturned)));
        await expect(c.provider.chatCompletion(c.credential, messages, c.model)).rejects.toMatchObject({ status: 502 });
      });

      it('accepts the matching non-stream model identity', async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(completion(c.goodReturned)));
        await expect(c.provider.chatCompletion(c.credential, messages, c.model)).resolves.toMatchObject({ model: c.goodReturned });
      });

      it('rejects a wrong streaming model identity with status 502', async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(c.wrongReturned)));
        await expect(c.provider.streamChatCompletion(c.credential, messages, c.model).next()).rejects.toMatchObject({ status: 502 });
      });

      it(`records whether an empty-choices chunk without model after a good chunk ${c.emptyChoicesAfterGood}`, async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(c.goodReturned), emptyChoicesChunk()));
        const outcome = await streamOutcome(c.provider, c.credential, c.model);
        if (c.emptyChoicesAfterGood === 'throws') {
          expect(outcome.status).toBe('throws');
          expect(outcome.status === 'throws' ? outcome.error.status : undefined).toBe(502);
        } else {
          expect(outcome.status).toBe('passes');
          expect(outcome.status === 'passes' ? outcome.chunks : []).toHaveLength(2);
        }
      });

      it(`records whether a stream where no chunk names a model ${c.unnamedStream}`, async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(undefined)));
        const outcome = await streamOutcome(c.provider, c.credential, c.model);
        if (c.unnamedStream === 'throws') {
          expect(outcome.status).toBe('throws');
          expect(outcome.status === 'throws' ? outcome.error.status : undefined).toBe(502);
        } else {
          expect(outcome.status).toBe('passes');
          expect(outcome.status === 'passes' ? outcome.chunks : []).toHaveLength(1);
        }
      });
    });
  }
});
