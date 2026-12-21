import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ChatCompletionResponse } from '@librepool/shared/types.js';
import type { BaseProvider } from '../../providers/base.js';
import { initDb, getDb } from '../../db/index.js';
import { MoondreamProvider } from '../../providers/moondream.js';
import { NabhProvider } from '../../providers/nabh.js';
import { NousProvider } from '../../providers/nous.js';
import { NovaiProvider } from '../../providers/novai.js';
import { OnomeoProvider } from '../../providers/onomeo.js';
import { SenseNovaProvider } from '../../providers/sensenova.js';
import { SeptorProvider } from '../../providers/septor.js';
import { SimpleLLMProvider } from '../../providers/simplellm.js';
import { TokenHarborProvider } from '../../providers/tokenharbor.js';
import { WaterfallProvider } from '../../providers/waterfall.js';
import { ZroProvider } from '../../providers/zro.js';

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
    name: 'moondream',
    provider: new MoondreamProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'nabh',
    provider: new NabhProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'nous',
    provider: new NousProvider(),
    model: 'test-model:free',
    goodReturned: 'test-model:free',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'novai',
    provider: new NovaiProvider(),
    model: 'glm-4.7-flash',
    goodReturned: 'glm-4.7-flash',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'onomeo',
    provider: new OnomeoProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'sensenova',
    provider: new SenseNovaProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'septor',
    provider: new SeptorProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'simplellm',
    provider: new SimpleLLMProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'tokenharbor',
    provider: new TokenHarborProvider(),
    model: 'test-model:free',
    goodReturned: 'test-model:free',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'waterfall',
    provider: new WaterfallProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'zro',
    provider: new ZroProvider(),
    model: 'deepseek-v4.1-flash',
    goodReturned: 'deepseek-v4.1-flash',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
];

async function collectStream(
  provider: BaseProvider,
  model: string,
): Promise<ChatCompletionChunk[]> {
  const chunks: ChatCompletionChunk[] = [];
  for await (const item of provider.streamChatCompletion('test-key', messages, model)) chunks.push(item);
  return chunks;
}

async function streamOutcome(
  provider: BaseProvider,
  model: string,
): Promise<{ status: 'passes'; chunks: ChatCompletionChunk[] } | { status: 'throws'; error: { status?: number } }> {
  try {
    return { status: 'passes', chunks: await collectStream(provider, model) };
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

describe('provider model identity characterization: part c', () => {
  for (const c of cases) {
    describe(c.name, () => {
      it('rejects a wrong non-stream model identity with status 502', async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(completion(c.wrongReturned)));
        await expect(c.provider.chatCompletion('test-key', messages, c.model)).rejects.toMatchObject({ status: 502 });
      });

      it('accepts the matching non-stream model identity', async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(Response.json(completion(c.goodReturned)));
        await expect(c.provider.chatCompletion('test-key', messages, c.model)).resolves.toMatchObject({ model: c.goodReturned });
      });

      it('rejects a wrong streaming model identity with status 502', async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(c.wrongReturned)));
        await expect(c.provider.streamChatCompletion('test-key', messages, c.model).next()).rejects.toMatchObject({ status: 502 });
      });

      it(`records whether an empty-choices chunk without model after a good chunk ${c.emptyChoicesAfterGood}`, async () => {
        vi.spyOn(global, 'fetch').mockResolvedValue(sse(chunk(c.goodReturned), emptyChoicesChunk()));
        const outcome = await streamOutcome(c.provider, c.model);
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
        const outcome = await streamOutcome(c.provider, c.model);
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
