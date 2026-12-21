import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Mock only routeRequest so the replay tests pin platform/model directly.
const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getUnifiedApiKey } from '../../db/index.js';
import { clearReasoningMemory } from '../../routes/proxy.js';

async function request(app: Express, path: string, body: unknown, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: res.status, body: json };
}

const seenMessages: any[][] = [];

function fakeRoute(platform: string, replyReasoning?: string) {
  return {
    provider: {
      name: 'fake',
      async chatCompletion(_apiKey: string, messages: any[]) {
        seenMessages.push(messages);
        return {
          id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: 'answer',
              ...(replyReasoning ? { reasoning_content: replyReasoning } : {}),
            },
            finish_reason: 'stop',
          }],
          usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
        };
      },
    },
    modelId: 'fake-model', modelDbId: 9999, apiKey: 'k', keyId: 1, platform, displayName: 'Fake Model',
  };
}

describe('restoreSessionReasoning (#222)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    mockRouteRequest.mockReset();
    seenMessages.length = 0;
    clearReasoningMemory();
  });

  const headers = () => ({ Authorization: `Bearer ${getUnifiedApiKey()}`, 'x-session-id': 'reasoning-222' });

  async function rememberTrace(platform: string, trace: string) {
    mockRouteRequest.mockReturnValue(fakeRoute(platform, trace));
    const first = await request(app, '/v1/chat/completions', {
      messages: [{ role: 'user', content: 'think then answer' }],
    }, headers());
    expect(first.status).toBe(200);
    seenMessages.length = 0;
  }

  it('non-echo platform: does not attach the newest trace to an older blank assistant turn', async () => {
    await rememberTrace('fake', 'newest trace');
    mockRouteRequest.mockReturnValue(fakeRoute('fake'));

    const second = await request(app, '/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'think then answer' },
        { role: 'assistant', content: 'new answer', reasoning_content: 'newest trace' },
        { role: 'user', content: 'continue' },
      ],
    }, headers());
    expect(second.status).toBe(200);

    const outbound = seenMessages[0];
    expect(outbound[1].reasoning_content).toBeUndefined();
    expect(outbound[3].reasoning_content).toBe('newest trace');
  });

  it('echo platform (opencode): older blank assistant turn gets "" rather than the newest trace', async () => {
    await rememberTrace('opencode', 'newest trace');
    mockRouteRequest.mockReturnValue(fakeRoute('opencode'));

    const second = await request(app, '/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'think then answer' },
        { role: 'assistant', content: 'new answer', reasoning_content: 'newest trace' },
        { role: 'user', content: 'continue' },
      ],
    }, headers());
    expect(second.status).toBe(200);

    const outbound = seenMessages[0];
    expect(outbound[1].reasoning_content).toBe('');
    expect(outbound[3].reasoning_content).toBe('newest trace');
  });

  it('non-echo platform: newest blank assistant still gets the trace and older turns stay untouched', async () => {
    await rememberTrace('fake', 'trace to restore');
    mockRouteRequest.mockReturnValue(fakeRoute('fake'));

    const second = await request(app, '/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'think then answer' },
        { role: 'assistant', content: 'new answer' },
        { role: 'user', content: 'continue' },
      ],
    }, headers());
    expect(second.status).toBe(200);

    const outbound = seenMessages[0];
    expect(outbound[1].reasoning_content).toBeUndefined();
    expect(outbound[3].reasoning_content).toBe('trace to restore');
  });

  it('echo platform: newest blank gets the trace and older blanks get ""', async () => {
    await rememberTrace('opencode', 'trace to restore');
    mockRouteRequest.mockReturnValue(fakeRoute('opencode'));

    const second = await request(app, '/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'think then answer' },
        { role: 'assistant', content: 'new answer' },
        { role: 'user', content: 'continue' },
      ],
    }, headers());
    expect(second.status).toBe(200);

    const outbound = seenMessages[0];
    expect(outbound[1].reasoning_content).toBe('');
    expect(outbound[3].reasoning_content).toBe('trace to restore');
  });

  it('leaves messages untouched when no trace is remembered', async () => {
    mockRouteRequest.mockReturnValue(fakeRoute('opencode'));

    const second = await request(app, '/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'old question' },
        { role: 'assistant', content: 'old answer' },
        { role: 'user', content: 'continue' },
      ],
    }, headers());
    expect(second.status).toBe(200);

    const outbound = seenMessages[0];
    expect(outbound.some((m: any) => 'reasoning_content' in m)).toBe(false);
  });
});
