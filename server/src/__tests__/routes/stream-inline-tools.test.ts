import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Server } from 'node:http';
import { createApp } from '../../app.js';
import { getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';

const routeRequest = vi.hoisted(() => vi.fn());
vi.mock('../../services/router.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../services/router.js')>(), routeRequest,
}));

const weather = { name: 'weather', parameters: { type: 'object', properties: { city: { type: 'string' } } } };
const chat = {
  model: 'auto', stream: true, messages: [{ role: 'user', content: 'Weather?' }],
  tools: [{ type: 'function', function: weather }],
};
const call = '{"name":"weather","arguments":{"city":"Oslo"}}';
let server: Server;
let origin: string;

beforeAll(async () => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
  setSetting('ollama_emulation', 'open-loopback');
  server = createApp().listen(0, '127.0.0.1');
  await new Promise<void>(resolve => server.once('listening', resolve));
  origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
});
afterAll(() => { server.close(); });

async function stream(path: string, body: unknown, chunks: (string | Record<string, unknown>)[]) {
  routeRequest.mockReturnValue({
    modelId: 'fake-model', modelDbId: 9999, apiKey: 'k', keyId: 1, platform: 'fake', displayName: 'Fake Model',
    provider: {
      async *streamChatCompletion() {
        for (const chunk of chunks) {
          const delta = typeof chunk === 'string' ? { content: chunk } : chunk;
          yield { choices: [{ index: 0, delta, finish_reason: null }] };
        }
        yield { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      },
    },
  });
  const key = getUnifiedApiKey();
  const res = await fetch(origin + path, {
    method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key, 'x-goog-api-key': key },
  });
  const raw = await res.text();
  expect(res.status, raw).toBe(200);
  return raw.split('\n').filter(line => line.startsWith('data: {') || line.startsWith('{'))
    .map(line => JSON.parse(line.replace(/^data: /, '')));
}

describe.each([
  {
    path: '/v1/chat/completions', body: chat,
    read(frames: any[]) {
      const deltas = frames.flatMap(f => f.choices.map((c: any) => c.delta));
      const stop = frames.find(f => f.choices[0]?.finish_reason)?.choices[0].finish_reason;
      expect(stop).toBe(deltas.some(d => d.tool_calls) ? 'tool_calls' : 'stop');
      return {
        text: deltas.map(d => d.content).join(''),
        calls: deltas.flatMap(d => d.tool_calls ?? []).map(c => [c.function.name, JSON.parse(c.function.arguments)]),
      };
    },
  },
  {
    path: '/v1/responses',
    body: { model: 'auto', input: 'Weather?', stream: true, tools: [{ type: 'function', ...weather }] },
    read(frames: any[]) {
      const output = frames.find(f => f.type === 'response.completed').response.output;
      return {
        text: frames.filter(f => f.type === 'response.output_text.delta').map(f => f.delta).join(''),
        calls: output.filter((i: any) => i.type === 'function_call').map((i: any) => [i.name, JSON.parse(i.arguments)]),
      };
    },
  },
  {
    path: '/api/chat', body: chat,
    read(frames: any[]) {
      return {
        text: frames.map(f => f.message?.content).join(''),
        calls: frames.flatMap(f => f.message?.tool_calls ?? []).map(c => [c.function.name, c.function.arguments]),
      };
    },
  },
  {
    path: '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    body: { contents: [{ role: 'user', parts: [{ text: 'Weather?' }] }], tools: [{ functionDeclarations: [weather] }] },
    read(frames: any[]) {
      const parts = frames.flatMap(f => f.candidates[0].content?.parts ?? []);
      return {
        text: parts.map(p => p.text).join(''),
        calls: parts.filter(p => p.functionCall).map(p => [p.functionCall.name, p.functionCall.args]),
      };
    },
  },
])('$path', ({ path, body, read }) => {
  it.each([
    { name: 'bare JSON', chunks: ['{', call.slice(1)], text: '' },
    { name: 'fenced JSON', chunks: ['```js', 'on\n', call, '\n```'], text: '' },
    { name: 'a split marker after prose', chunks: ['One ', 'moment.<tool_', 'call>', call, '</tool_call>'], text: 'One moment.' },
  ])('rescues $name without leaking it as text', async ({ chunks, text }) => {
    expect(read(await stream(path, body, chunks))).toEqual({ text, calls: [['weather', { city: 'Oslo' }]] });
  });

  it.each([
    ['an unfinished marker', ['See ', 'this<tool_']],
    ['an invalid example', ['Example: ', '<tool_call>not JSON</tool_call>']],
    ['a literal marker in a JSON answer', ['{"example":"<tool_call>"}']],
    ['a marker inside an array', ['["<fun', 'ction=weather>{}</function>"]']],
    ['a quoted marker in a JSON fence', ['```js', 'on\n"<function=weather>{}</function>"\n```']],
    ['an unknown tool', ['{"name":"other","arguments":{}}']],
  ] as const)('preserves %s as text', async (_, chunks) => {
    expect(read(await stream(path, body, [...chunks]))).toEqual({ text: chunks.join(''), calls: [] });
  });
});

it('does not turn structured output into a call', async () => {
  const value = '{"name":"weather","description":"<tool_call>"}';
  const frames = await stream('/v1/chat/completions', { ...chat, response_format: { type: 'json_object' } }, [value]);
  expect(frames.map(f => f.choices[0]?.delta.content).join('')).toBe(value);
  expect(frames.some(f => f.choices[0]?.delta.tool_calls)).toBe(false);
});

it('respects tool_choice none even with tools defined', async () => {
  const frames = await stream('/v1/responses', {
    model: 'auto', input: 'Weather?', stream: true, tools: [{ type: 'function', ...weather }], tool_choice: 'none',
  }, [call]);
  expect(frames.filter(f => f.type === 'response.output_text.delta').map(f => f.delta).join('')).toBe(call);
});

it('only rescues the function selected by tool_choice', async () => {
  const body = {
    ...chat, tools: [...chat.tools, { type: 'function', function: { ...weather, name: 'clock' } }],
    tool_choice: { type: 'function', function: { name: 'clock' } },
  };
  const frames = await stream('/v1/chat/completions', body, [call]);
  expect(frames.map(f => f.choices[0]?.delta.content).join('')).toBe(call);
  expect(frames.some(f => f.choices[0]?.delta.tool_calls)).toBe(false);
  const selected = await stream('/v1/chat/completions', body, ['{"name":"clock","arguments":{}}']);
  expect(selected.flatMap(f => f.choices[0]?.delta.tool_calls ?? []).map(c => c.function.name)).toEqual(['clock']);
});

it('keeps reasoning on a held delta and does not duplicate a native call', async () => {
  const frames = await stream('/v1/chat/completions', chat, [
    { content: call, reasoning_content: 'thinking' },
    { tool_calls: [{ index: 0, id: 'native', type: 'function', function: { name: 'weather', arguments: '{"city":"Oslo"}' } }] },
  ]);
  const deltas = frames.map(f => f.choices[0]?.delta);
  expect(deltas.map(d => d?.reasoning_content).join('')).toBe('thinking');
  expect(deltas.flatMap(d => d?.tool_calls ?? []).map(c => c.id)).toEqual(['native']);
});
