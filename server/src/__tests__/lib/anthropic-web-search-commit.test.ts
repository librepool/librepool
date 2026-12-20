// #574: the Anthropic web_search streaming wrapper sent no headers,
// message_start or ping until the first inner model turn finished, so a
// slow reasoning turn blew clients' response-header/idle timeouts. The
// Responses wrapper already commits after 3s; the Anthropic path must too.
import { EventEmitter } from 'node:events';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { maybeServeAnthropicWebSearch } from '../../lib/anthropic-web-search.js';
import { seedSearchEngines } from '../helpers/search-engines.js';

class MockRes extends EventEmitter {
  writableEnded = false;
  destroyed = false;
  headersSent = false;
  headers: Record<string, string> = {};
  chunks: string[] = [];
  statusCode = 200;
  jsonBody: unknown;
  setHeader(name: string, value: string) { this.headers[name.toLowerCase()] = value; return this; }
  status(code: number) { this.statusCode = code; return this; }
  json(body: unknown) { this.jsonBody = body; this.writableEnded = true; return this; }
  write(chunk: unknown) { this.chunks.push(String(chunk)); this.headersSent = true; return true; }
  end() { this.writableEnded = true; return this; }
  text() { return this.chunks.join(''); }
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

const body = () => ({
  model: 'claude-sonnet-4-5',
  max_tokens: 256,
  stream: true,
  messages: [{ role: 'user', content: 'What shipped?' }],
  tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 3 }],
});

describe('Anthropic web_search streaming commit timer (#574)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    seedSearchEngines();
    const { encrypted, iv, authTag } = encrypt('tvly-test');
    getDb().prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('tavily', 't', ?, ?, ?, 'healthy', 1)")
      .run(encrypted, iv, authTag);
  });

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('sends headers and message_start after 3s while the first turn is still running', async () => {
    const gate = deferred<void>();
    const handler = vi.fn(async (_req: any, res: any) => {
      await gate.promise;
      res.status(200).json({
        id: 'msg_real', type: 'message', role: 'assistant', model: 'routed-model',
        content: [{ type: 'text', text: 'Done.' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 5, output_tokens: 1 },
      });
    });
    const res = new MockRes();
    const req: any = { body: body() };
    const served = maybeServeAnthropicWebSearch(handler as any, req, res as any);

    // The first inner turn has not come back yet: nothing must be sent before
    // the commit timer fires, then headers + message_start + heartbeat start.
    await vi.advanceTimersByTimeAsync(2_999);
    expect(res.text()).toBe('');
    await vi.advanceTimersByTimeAsync(1);
    expect(res.headers['content-type']).toBe('text/event-stream');
    expect(res.text()).toContain('event: message_start');
    expect(res.text()).toContain('"model":"claude-sonnet-4-5"');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(res.text()).toContain('event: ping');

    gate.resolve();
    await served;
    // Exactly one message_start (the committed placeholder), then the stream
    // completes normally under it.
    expect(res.text().split('event: message_start')).toHaveLength(2);
    expect(res.text()).toContain('event: message_stop');
    expect(res.text()).toContain('Done.');
  });

  it('keeps the early full HTTP error for a fast failure before commit', async () => {
    const handler = vi.fn(async (_req: any, res: any) => {
      res.status(401).json({ type: 'error', error: { type: 'authentication_error', message: 'bad key' } });
    });
    const res = new MockRes();
    const req: any = { body: body() };
    await maybeServeAnthropicWebSearch(handler as any, req, res as any);
    expect(res.statusCode).toBe(401);
    expect(res.jsonBody).toMatchObject({ type: 'error' });
    expect(res.text()).toBe('');
  });
});
