import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@librepool/shared/types.js';
import { AIHordeProvider } from '../../providers/aihorde.js';
import { CohereProvider } from '../../providers/cohere.js';
import { GoogleProvider } from '../../providers/google.js';
import { JamaiProvider } from '../../providers/jamai.js';
import { MoondreamProvider } from '../../providers/moondream.js';
import { PuterProvider } from '../../providers/puter.js';
import { isRetryableError } from '../../lib/error-classify.js';

const messages: ChatMessage[] = [{ role: 'user', content: 'Say OK' }];
const jamaiKey = 'proj_example:jamai_pat_testsecret';
const puterModel = 'gemini-3.8-flash';

const badBodies = [
  ['HTML', '<!DOCTYPE html><html><body>gateway error</body></html>', 'text/html'],
  ['truncated JSON', '{"id":"x","choices":[{"message":', 'application/json'],
] as const;

function abortingResponse(): Response {
  const abortError = new DOMException('The operation was aborted.', 'AbortError');
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(abortError);
    },
  }), { status: 200 });
}

type Call = {
  name: string;
  label: string;
  run: () => Promise<unknown>;
  chat: () => Promise<unknown>;
};

const calls: Call[] = [
  {
    name: 'Cohere',
    label: 'CohereProvider.chatCompletion',
    run: () => new CohereProvider().chatCompletion('k', messages, 'command-a-03-2025'),
    chat: () => new CohereProvider().chatCompletion('k', messages, 'command-a-03-2025'),
  },
  {
    name: 'AI Horde',
    label: 'AIHordeProvider.chatCompletion',
    run: () => new AIHordeProvider().chatCompletion('no-key', messages, 'model-a'),
    chat: () => new AIHordeProvider().chatCompletion('no-key', messages, 'model-a'),
  },
  {
    name: 'Google',
    label: 'GoogleProvider.chatCompletion',
    run: () => new GoogleProvider().chatCompletion('k', messages, 'gemini-2.5-flash'),
    chat: () => new GoogleProvider().chatCompletion('k', messages, 'gemini-2.5-flash'),
  },
  {
    name: 'Moondream',
    label: 'MoondreamProvider.chatCompletion',
    run: () => new MoondreamProvider().chatCompletion('k', messages, 'moondream3.1-9B-A2B'),
    chat: () => new MoondreamProvider().chatCompletion('k', messages, 'moondream3.1-9B-A2B'),
  },
  {
    name: 'Moondream',
    label: 'MoondreamProvider.validateKey',
    run: () => new MoondreamProvider().validateKey('k'),
    chat: () => new MoondreamProvider().chatCompletion('k', messages, 'moondream3.1-9B-A2B'),
  },
  {
    name: 'JamAI',
    label: 'JamaiProvider.chatCompletion',
    run: () => new JamaiProvider().chatCompletion(jamaiKey, messages, 'ellm/Qwen/Qwen3.6-35B-A3B'),
    chat: () => new JamaiProvider().chatCompletion(jamaiKey, messages, 'ellm/Qwen/Qwen3.6-35B-A3B'),
  },
  {
    name: 'JamAI',
    label: 'JamaiProvider.validateKey',
    run: () => new JamaiProvider().validateKey(jamaiKey),
    chat: () => new JamaiProvider().chatCompletion(jamaiKey, messages, 'ellm/Qwen/Qwen3.6-35B-A3B'),
  },
  {
    name: 'Puter',
    label: 'PuterProvider.chatCompletion',
    run: () => new PuterProvider().chatCompletion('k', messages, puterModel),
    chat: () => new PuterProvider().chatCompletion('k', messages, puterModel),
  },
  {
    name: 'Puter',
    label: 'PuterProvider.validateKey',
    run: () => new PuterProvider().validateKey('k'),
    chat: () => new PuterProvider().chatCompletion('k', messages, puterModel),
  },
];

describe('non-JSON 200 bodies in bespoke providers (#75)', () => {
  afterEach(() => vi.unstubAllGlobals());

  for (const call of calls) {
    it.each(badBodies)(`${call.label} classifies 200 %s as a retryable 502 naming the platform`, async (_kind, body, contentType) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
        status: 200,
        headers: { 'content-type': contentType },
      })));

      const err = await call.run().catch(e => e);
      expect(err).not.toBeInstanceOf(SyntaxError);
      expect(err).toMatchObject({ status: 502 });
      expect((err as Error).message).toContain(call.name);
      expect((err as Error).message).not.toMatch(/Unexpected token|Unexpected end of JSON/);
      expect(isRetryableError(err)).toBe(true);
    });
  }

  it.each([
    ['Cohere', () => new CohereProvider().chatCompletion('k', messages, 'command-a-03-2025')],
    ['AI Horde', () => new AIHordeProvider().chatCompletion('no-key', messages, 'model-a')],
    ['Google', () => new GoogleProvider().chatCompletion('k', messages, 'gemini-2.5-flash')],
    ['Moondream', () => new MoondreamProvider().chatCompletion('k', messages, 'moondream3.1-9B-A2B')],
    ['JamAI', () => new JamaiProvider().chatCompletion(jamaiKey, messages, 'ellm/Qwen/Qwen3.6-35B-A3B')],
    ['Puter', () => new PuterProvider().chatCompletion('k', messages, puterModel)],
  ])('%s leaves an aborted body read classified as the abort error', async (_name, chat) => {
    vi.stubGlobal('fetch', vi.fn(async () => abortingResponse()));

    const err = await chat().catch(e => e);
    expect(err).toMatchObject({ name: 'AbortError' });
    expect((err as Error).message).toMatch(/aborted/i);
    expect((err as Error).message).not.toMatch(/non-JSON/);
  });

  it('works when the body read itself rejects with an AbortError', async () => {
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: () => Promise.reject(abortError),
    }) as unknown as Response));

    const err = await new CohereProvider().chatCompletion('k', messages, 'command-a-03-2025').catch(e => e);
    expect(err).toBe(abortError);
  });

  it('JamAI never echoes response body text in a non-JSON 200 error', async () => {
    const secretHost = 'secret-host.example jamai_pat_testsecret request_headers';
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`<html>${secretHost}</html>`, {
      status: 200,
      headers: { 'content-type': 'text/html' },
    })));

    for (const run of [
      () => new JamaiProvider().chatCompletion(jamaiKey, messages, 'ellm/Qwen/Qwen3.6-35B-A3B'),
      () => new JamaiProvider().validateKey(jamaiKey),
    ]) {
      const err = await run().catch(e => e);
      expect(err).toMatchObject({ status: 502 });
      expect((err as Error).message).toContain('JamAI');
      expect((err as Error).message).not.toContain('secret-host.example');
      expect((err as Error).message).not.toContain('jamai_pat_testsecret');
      expect((err as Error).message).not.toContain('request_headers');
    }
  });
});
