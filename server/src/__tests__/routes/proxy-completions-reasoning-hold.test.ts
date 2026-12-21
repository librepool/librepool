import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { setRoutingStrategy } from '../../services/router.js';

// #127: legacy /v1/completions streaming buffered every pre-text frame and
// held headers for the whole hidden-reasoning phase, unlike the chat surfaces
// that commit after REASONING_HOLD_MAX_MS (or when the pre-text buffer is full).

const encoder = new TextEncoder();

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

function sseFrame(chunk: Record<string, unknown>): string {
  return `data: ${JSON.stringify({
    id: 'chatcmpl-legacy',
    object: 'chat.completion.chunk',
    created: 123,
    model: 'test',
    ...chunk,
  })}\n\n`;
}

function reasoningFrame(text: string): string {
  return sseFrame({ choices: [{ index: 0, delta: { reasoning_content: text }, finish_reason: null }] });
}

function contentFrame(text: string): string {
  return sseFrame({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] });
}

function finishFrame(reason = 'stop'): string {
  return sseFrame({ choices: [{ index: 0, delta: {}, finish_reason: reason }] });
}

function seedGroqKey(): void {
  const db = getDb();
  const key = encrypt('gsk_reasoning_hold_test');
  db.prepare(`
    INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
    VALUES ('groq', 'completion-reasoning-hold', ?, ?, ?, 'healthy', 1)
  `).run(key.encrypted, key.iv, key.authTag);
}

function latestRequestRow() {
  return getDb().prepare(
    'SELECT status, error, attempts_request_id, id FROM requests ORDER BY id DESC LIMIT 1',
  ).get() as { status: string; error: string | null; attempts_request_id: number | null; id: number };
}

function attemptOf(requestId: number) {
  return getDb().prepare(
    'SELECT platform, model_id, outcome FROM request_attempts WHERE request_id = ? ORDER BY ordinal ASC',
  ).all(requestId) as Array<{ platform: string; model_id: string; outcome: string }>;
}

async function openRequest(app: Express, body: Record<string, unknown>, headers: Record<string, string>) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const responsePromise = fetch(`http://127.0.0.1:${addr.port}/v1/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return {
    responsePromise,
    close: () => server.close(),
  };
}

async function nextChunk(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string | null> {
  const result = await Promise.race([
    reader.read(),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 300)),
  ]);
  if (result === null) return null;
  if (result.done) return '';
  return new TextDecoder().decode(result.value);
}

async function collectRemaining(reader: ReadableStreamDefaultReader<Uint8Array>): Promise<string> {
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out += new TextDecoder().decode(value);
  }
  return out;
}

describe('legacy /v1/completions reasoning hold and buffer bound (#127)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
  });

  beforeEach(() => {
    const db = getDb();
    setRoutingStrategy('priority');
    db.prepare('DELETE FROM rate_limit_cooldowns').run();
    db.prepare('DELETE FROM api_keys').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM request_attempts').run();
    seedGroqKey();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('commits headers and buffered reasoning frames after REASONING_HOLD_MAX_MS, before visible text arrives', async () => {
    const realNow = Date.now.bind(Date);
    let skew = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);

    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        markReady();
      },
    });
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return origFetch(url, init);
    });

    const req = await openRequest(app, { model: 'auto', prompt: 'const x', stream: true }, authHeaders());
    try {
      await ready;
      controller.enqueue(encoder.encode(reasoningFrame('deep thought ')));
      await new Promise(resolve => setTimeout(resolve, 20));
      skew += 16_000;
      controller.enqueue(encoder.encode(reasoningFrame('still thinking')));

      const response = await Promise.race([
        req.responsePromise,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 300)),
      ]);
      expect(response).not.toBeNull();
      expect(response!.status).toBe(200);
      expect(response!.headers.get('content-type')).toContain('text/event-stream');
      expect(response!.headers.get('x-routed-via')).toContain('groq/');

      const reader = response!.body!.getReader();
      let seen = '';
      // Both buffered reasoning frames commit before the visible token is released.
      while ((seen.match(/"text":""/g) ?? []).length < 2) {
        const next = await nextChunk(reader);
        expect(next).not.toBeNull();
        if (next === '') break;
        seen += next;
      }
      expect(seen).toContain('"object":"text_completion"');
      expect((seen.match(/"text":""/g) ?? []).length).toBeGreaterThanOrEqual(2);
      expect(seen).not.toContain('"text":"answer"');

      controller.enqueue(encoder.encode(contentFrame('answer')));
      controller.enqueue(encoder.encode(finishFrame()));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();

      const rest = await collectRemaining(reader);
      expect(rest).toContain('"text":"answer"');
      expect(rest).toContain('data: [DONE]');
    } finally {
      try { controller.enqueue(encoder.encode(contentFrame('cleanup'))); } catch { /* closed */ }
      try { controller.enqueue(encoder.encode(finishFrame())); } catch { /* closed */ }
      try { controller.enqueue(encoder.encode('data: [DONE]\n\n')); } catch { /* closed */ }
      try { controller.close(); } catch { /* closed */ }
      await req.responsePromise.then(r => r.text().catch(() => ''), () => '');
      req.close();
    }
  });

  it('commits and stops buffering when the pre-text buffer exceeds its byte bound', async () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
        markReady();
      },
    });
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return origFetch(url, init);
    });

    const req = await openRequest(app, { model: 'auto', prompt: 'const x', stream: true }, authHeaders());
    try {
      await ready;
      // Many tiny reasoning frames exceed the pre-text buffer cap well before
      // the 15s hold window. The first batch must commit headers and stream
      // live instead of retaining every frame.
      const frame = reasoningFrame('x');
      for (let i = 0; i < 6000; i++) controller.enqueue(encoder.encode(frame));

      const response = await Promise.race([
        req.responsePromise,
        new Promise<null>(resolve => setTimeout(() => resolve(null), 300)),
      ]);
      expect(response).not.toBeNull();
      expect(response!.status).toBe(200);
      expect(response!.headers.get('x-routed-via')).toContain('groq/');

      controller.enqueue(encoder.encode(contentFrame('visible answer')));
      controller.enqueue(encoder.encode(finishFrame()));
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();

      const raw = await (await response!).text();
      expect(raw).toContain('"object":"text_completion"');
      expect(raw).toContain('"text":"visible answer"');
      expect(raw.endsWith('data: [DONE]\n\n')).toBe(true);
    } finally {
      try { controller.enqueue(encoder.encode(contentFrame('cleanup'))); } catch { /* closed */ }
      try { controller.enqueue(encoder.encode(finishFrame())); } catch { /* closed */ }
      try { controller.enqueue(encoder.encode('data: [DONE]\n\n')); } catch { /* closed */ }
      try { controller.close(); } catch { /* closed */ }
      await req.responsePromise.then(r => r.text().catch(() => ''), () => '');
      req.close();
    }
  });

  it('positive control: an immediate visible token still commits at that token with headers and verbatim frames', async () => {
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(encoder.encode(reasoningFrame('pre')));
            controller.enqueue(encoder.encode(contentFrame('foo')));
            controller.enqueue(encoder.encode(contentFrame('bar')));
            controller.enqueue(encoder.encode(finishFrame()));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return origFetch(url, init);
    });

    const req = await openRequest(app, { model: 'auto', prompt: '', stream: true }, authHeaders());
    try {
      const res = await req.responsePromise;
      expect(res.status).toBe(200);
      expect(res.headers.get('x-routed-via')).toContain('groq/');
      const raw = await res.text();
      expect(raw).toContain('"text":"foo"');
      expect(raw).toContain('"text":"bar"');
      expect(raw.indexOf('"text":"foo"')).toBeLessThan(raw.indexOf('"text":"bar"'));
      expect(raw.endsWith('data: [DONE]\n\n')).toBe(true);
    } finally {
      req.close();
    }
  });

  it('positive control: a reasoning-only stream still fails over invisibly to the next route', async () => {
    // Two groq keys on the same model: first route streams only hidden
    // reasoning and ends with finish_reason 'stop'; the second route answers.
    const db = getDb();
    const second = encrypt('gsk_second_route');
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled)
      VALUES ('groq', 'completion-reasoning-hold-2', ?, ?, ?, 'healthy', 1)
    `).run(second.encrypted, second.iv, second.authTag);

    let calls = 0;
    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      if (String(url).includes('api.groq.com/openai/v1/chat/completions')) {
        calls += 1;
        const frames = calls === 1
          ? [reasoningFrame('only thinking'), finishFrame()]
          : [contentFrame('served by next route'), finishFrame()];
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            for (const frame of frames) controller.enqueue(encoder.encode(frame));
            controller.enqueue(encoder.encode('data: [DONE]\n\n'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return origFetch(url, init);
    });

    const req = await openRequest(app, { model: 'auto', prompt: '', stream: true }, authHeaders());
    try {
      const res = await req.responsePromise;
      expect(res.status).toBe(200);
      expect(res.headers.get('x-routed-via')).toContain('groq/');
      const raw = await res.text();
      expect(calls).toBe(2);
      expect(raw).toContain('"text":"served by next route"');
      expect(raw.indexOf('"text":"served by next route"')).toBeLessThan(raw.indexOf('"text":""'));
      expect(raw.endsWith('data: [DONE]\n\n')).toBe(true);

      const row = latestRequestRow();
      expect(row.status).toBe('success');
      const attempts = attemptOf(row.id);
      expect(attempts).toHaveLength(2);
      expect(attempts[0].outcome).not.toBe('ok');
      // First attempt failed before headers/bytes were written, so the client
      // only sees the served route's headers and frames.
      expect(attempts[1].outcome).toBe('ok');
    } finally {
      req.close();
    }
  });
});
