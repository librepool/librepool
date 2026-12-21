import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { encrypt } from '../../lib/crypto.js';
import { getDb, getUnifiedApiKey, initDb, setSetting } from '../../db/index.js';
import {
  runInboundChat,
  INBOUND_STREAM_RETAIN_MAX_CHARS,
  type InboundChatResult,
  type InboundChatWire,
} from '../../lib/inbound-chat.js';

// #368: a committed stream has no total duration/byte ceiling. A slow-drip
// upstream that never trips the silence watchdogs held requests forever, and
// runInboundChat's retained `text`/`reasoning` grew with the whole generation.
// These tests pin the totality ceiling (duration + bytes) on every streaming
// pump and the bounded accumulation in runInboundChat.

const ENV_KEYS = [
  'PROVIDER_STREAM_MAX_DURATION_MS',
  'PROVIDER_STREAM_MAX_BYTES',
  'PROVIDER_STREAM_STALL_TIMEOUT_MS',
] as const;

async function request(
  app: Express,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  try {
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${getUnifiedApiKey()}`,
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text };
  } finally {
    server.close();
  }
}

const textChunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta: { content }, finish_reason: finish }],
  })}\n\n`;

const finishFrame = (reason = 'stop') =>
  `data: ${JSON.stringify({
    id: 'c1',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'm',
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  })}\n\n`;

/**
 * A fake upstream that drips one content chunk per tick forever (the stall
 * watchdog never fires). It closes itself after `stopAfterMs` so an unfixed
 * build finishes instead of hanging the test; the fixed build must terminate
 * at its ceiling well before that.
 */
function dripResponse(
  content: string,
  opts: { intervalMs: number; stopAfterMs: number },
  onSignal?: (signal: AbortSignal | undefined) => void,
  init?: RequestInit,
): Response {
  const encoder = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  const close = (controller: ReadableStreamDefaultController<Uint8Array>) => {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    try {
      controller.enqueue(encoder.encode(finishFrame()));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    } catch { /* already cancelled */ }
  };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const startedAt = Date.now();
      timer = setInterval(() => {
        if (closed) return;
        if (Date.now() - startedAt >= opts.stopAfterMs) {
          close(controller);
          return;
        }
        try {
          controller.enqueue(encoder.encode(textChunk(content)));
        } catch {
          closed = true;
          if (timer) clearInterval(timer);
        }
      }, opts.intervalMs);
    },
    cancel() {
      closed = true;
      if (timer) clearInterval(timer);
    },
  });
  onSignal?.((init as RequestInit | undefined)?.signal ?? undefined);
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function mockDripUpstream(
  content: string,
  opts: { intervalMs: number; stopAfterMs: number },
): { signals: Array<AbortSignal | undefined> } {
  const originalFetch = global.fetch;
  const signals: Array<AbortSignal | undefined> = [];
  vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
    if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
      signals.push((init as RequestInit | undefined)?.signal ?? undefined);
      return dripResponse(content, opts, undefined, init as RequestInit | undefined);
    }
    return originalFetch(url as any, init);
  });
  return { signals };
}

function latestRequestRow() {
  return getDb().prepare(
    'SELECT status, error, attempts_request_id, id FROM requests ORDER BY id DESC LIMIT 1',
  ).get() as { status: string; error: string | null; attempts_request_id: number | null; id: number };
}

function latestAttemptOutcome() {
  return getDb().prepare(
    'SELECT outcome FROM request_attempts ORDER BY request_id DESC, ordinal DESC LIMIT 1',
  ).get() as { outcome: string } | undefined;
}

describe('committed stream total duration/byte ceiling (#368)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    for (const table of ['api_keys', 'requests', 'request_attempts', 'rate_limit_usage', 'rate_limit_cooldowns']) {
      getDb().prepare(`DELETE FROM ${table}`).run();
    }
    const enc = encrypt('gsk_stream_ceiling_test');
    getDb().prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'ceiling-test', ?, ?, ?, 'healthy', 1)
    `).run(enc.encrypted, enc.iv, enc.authTag);
    setSetting('ollama_emulation', 'open-loopback');
  });

  afterEach(() => {
    for (const key of ENV_KEYS) delete process.env[key];
    vi.restoreAllMocks();
  });

  it('aborts a slow-drip /v1/chat/completions stream at the duration ceiling with a committed-error outcome', async () => {
    process.env.PROVIDER_STREAM_MAX_DURATION_MS = '400';
    const up = mockDripUpstream('drip', { intervalMs: 15, stopAfterMs: 3000 });

    const res = await request(app, '/v1/chat/completions', {
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: 'duration ceiling' }],
    });

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/"type":"stream_error"/);
    expect(res.text).toContain('stream interrupted');
    const row = latestRequestRow();
    expect(row.status).toBe('error');
    expect(row.error).toMatch(/maximum duration/i);
    expect(latestAttemptOutcome()?.outcome).toBe('committed');
    expect(up.signals.length).toBeGreaterThan(0);
    expect(up.signals.every(s => s?.aborted)).toBe(true);
  });

  it('aborts a slow-drip /v1/chat/completions stream at the byte ceiling with a committed-error outcome', async () => {
    process.env.PROVIDER_STREAM_MAX_BYTES = '500';
    const up = mockDripUpstream('x'.repeat(80), { intervalMs: 10, stopAfterMs: 1500 });

    const res = await request(app, '/v1/chat/completions', {
      model: 'auto',
      stream: true,
      messages: [{ role: 'user', content: 'byte ceiling' }],
    });

    expect(res.status).toBe(200);
    expect(res.text).toMatch(/"type":"stream_error"/);
    const row = latestRequestRow();
    expect(row.status).toBe('error');
    expect(row.error).toMatch(/maximum size/i);
    expect(latestAttemptOutcome()?.outcome).toBe('committed');
    expect(up.signals.length).toBeGreaterThan(0);
    expect(up.signals.every(s => s?.aborted)).toBe(true);
  });

  it.each([
    {
      label: 'legacy /v1/completions',
      path: '/v1/completions',
      body: { model: 'auto', prompt: 'hi', stream: true },
      headers: () => ({}),
      expectText: /"type":"stream_error"/,
    },
    {
      label: '/v1/messages',
      path: '/v1/messages',
      body: { model: 'auto', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] },
      headers: () => ({ 'anthropic-version': '2023-06-01', 'x-api-key': getUnifiedApiKey() }),
      expectText: /event: error/,
    },
    {
      label: '/v1/responses',
      path: '/v1/responses',
      body: { model: 'auto', input: 'hi', stream: true },
      headers: () => ({}),
      expectText: /response\.failed/,
    },
    {
      label: 'Gemini streamGenerateContent',
      path: '/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
      headers: () => ({ 'x-goog-api-key': getUnifiedApiKey() }),
      expectText: /"error":\{/,
    },
  ])('enforces the duration ceiling on $label', async ({ path, body, headers, expectText }) => {
    process.env.PROVIDER_STREAM_MAX_DURATION_MS = '400';
    const up = mockDripUpstream('drip', { intervalMs: 15, stopAfterMs: 3000 });

    const res = await request(app, path, body, headers());

    expect(res.status).toBe(200);
    expect(res.text).toMatch(expectText);
    const row = latestRequestRow();
    expect(row.status).toBe('error');
    expect(row.error).toMatch(/maximum duration/i);
    expect(latestAttemptOutcome()?.outcome).toBe('committed');
    expect(up.signals.length).toBeGreaterThan(0);
    expect(up.signals.every(s => s?.aborted)).toBe(true);
  });

  it('bounds runInboundChat retained text after commit while streaming a multi-MB generation', async () => {
    process.env.PROVIDER_STREAM_MAX_DURATION_MS = '0';
    process.env.PROVIDER_STREAM_MAX_BYTES = '0';
    const encoder = new TextEncoder();
    const FRAME_COUNT = 300;
    const PIECE = 32_768;
    const piece = 'a'.repeat(PIECE);
    const originalFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        let sent = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent >= FRAME_COUNT + 1) {
              controller.close();
              return;
            }
            if (sent < FRAME_COUNT) {
              controller.enqueue(encoder.encode(textChunk(piece)));
            } else {
              controller.enqueue(encoder.encode(finishFrame()));
              controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            }
            sent++;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return originalFetch(url as any, init);
    });

    let emittedChars = 0;
    let finished: InboundChatResult | undefined;
    let streamError: string | undefined;
    const wire: InboundChatWire = {
      sendError: () => { throw new Error('unexpected pre-stream error'); },
      sendNonStream: () => { throw new Error('unexpected non-stream result'); },
      startStream: () => {},
      sendTextDelta: (_res, _route, text) => { emittedChars += text.length; },
      finishStream: (_res, result) => { finished = result; },
      sendStreamError: (_res, message) => { streamError = message; },
    };
    const res = {
      writableEnded: false,
      headersSent: false,
      destroyed: false,
      on() { return res; },
      once() { return res; },
      setHeader() {},
      write() { return true; },
      end() { res.writableEnded = true; },
    };

    await runInboundChat({ headers: {} } as any, res as any, {
      auth: { kind: 'unified', systemPrompt: null },
      model: 'auto',
      messages: [{ role: 'user', content: 'multi-MB stream' }],
      stream: true,
      endpoint: '/api/chat',
    }, wire);

    expect(streamError).toBeUndefined();
    expect(finished).toBeDefined();
    const totalChars = FRAME_COUNT * PIECE;
    expect(emittedChars).toBe(totalChars);
    // The full generation was streamed to the client...
    expect(finished!.completionTokens).toBe(FRAME_COUNT * Math.ceil(PIECE / 4));
    // ...but only a bounded prefix of it is retained in memory for the result.
    expect(finished!.text.length).toBeGreaterThan(0);
    expect(finished!.text.length).toBeLessThanOrEqual(INBOUND_STREAM_RETAIN_MAX_CHARS);
    expect(finished!.text.length).toBeLessThan(totalChars);
  });
});
