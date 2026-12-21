import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatCompletionChunk, ChatCompletionResponse } from '@librepool/shared/types.js';
import type { OpenAICompatProvider } from '../../providers/openai-compat.js';
import { AIHubMixProvider } from '../../providers/aihubmix.js';
import { AirforceProvider } from '../../providers/airforce.js';
import { ApinexProvider } from '../../providers/apinex.js';
import { ARLI_FREE_MODEL, ArliProvider } from '../../providers/arli.js';
import { BlazeProvider } from '../../providers/blaze.js';
import { BlockRunProvider } from '../../providers/blockrun.js';
import { ClodProvider } from '../../providers/clod.js';
import { DreamPromptingProvider } from '../../providers/dreamprompting.js';
import { FreeInferenceProvider } from '../../providers/freeinference.js';
import { FreeModelProvider } from '../../providers/freemodel.js';
import { GonkaProvider } from '../../providers/gonka.js';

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
  } as ChatCompletionChunk;
}

function emptyChoicesChunk(): ChatCompletionChunk {
  return {
    id: 'test',
    object: 'chat.completion.chunk',
    created: 1,
    choices: [],
  } as ChatCompletionChunk;
}

function sse(...chunks: unknown[]): Response {
  return new Response(
    chunks.map(c => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n',
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

interface ProviderCase {
  name: string;
  provider: OpenAICompatProvider;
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
    name: 'aihubmix',
    provider: new AIHubMixProvider(),
    model: 'test-model-free',
    goodReturned: 'test-model-free',
    wrongReturned: 'other-model-free',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'airforce',
    provider: new AirforceProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'apinex',
    provider: new ApinexProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'arli',
    provider: new ArliProvider(),
    model: ARLI_FREE_MODEL,
    goodReturned: ARLI_FREE_MODEL,
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
  {
    name: 'blaze',
    provider: new BlazeProvider(),
    model: 'free/gpt-oss-20b',
    goodReturned: 'free/gpt-oss-20b',
    wrongReturned: 'free/other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'blockrun',
    provider: new BlockRunProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'clod',
    provider: new ClodProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'dreamprompting',
    provider: new DreamPromptingProvider(),
    model: 'groq/openai/gpt-oss-20b',
    goodReturned: 'openai/gpt-oss-20b',
    wrongReturned: 'gemma-3',
    emptyChoicesAfterGood: 'throws',
    unnamedStream: 'throws',
  },
  {
    name: 'freeinference',
    provider: new FreeInferenceProvider(),
    model: 'qwen3.6-35b',
    goodReturned: 'qwen3.6-35b',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'freemodel',
    provider: new FreeModelProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'throws',
  },
  {
    name: 'gonka',
    provider: new GonkaProvider(),
    model: 'test-model',
    goodReturned: 'test-model',
    wrongReturned: 'other-model',
    emptyChoicesAfterGood: 'passes',
    unnamedStream: 'passes',
  },
];

async function collectStream(provider: OpenAICompatProvider, model: string): Promise<ChatCompletionChunk[]> {
  const chunks: ChatCompletionChunk[] = [];
  for await (const item of provider.streamChatCompletion('test-key', messages, model)) chunks.push(item);
  return chunks;
}

async function streamOutcome(
  provider: OpenAICompatProvider,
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
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('provider model identity characterization: part a', () => {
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
