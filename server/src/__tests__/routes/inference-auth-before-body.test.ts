// #149: inference surfaces parsed up to the 25MB request body limit before
// authentication or rate limiting. An unauthenticated caller could make the
// server buffer and parse junk (or surface parser 413/400 errors) without a
// key. Header-only auth must run before the body parser; authenticated
// requests still get the normal 413 for an oversized body.
import { beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { loadConfig } from '../../lib/config.js';
import { initDb, getUnifiedApiKey, setSetting } from '../../db/index.js';

async function rawPost(
  app: Express,
  path: string,
  body: string,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body,
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, body: json };
}

describe('inference auth runs before the body parser (#149)', () => {
  let app: Express;
  let key: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    // Small ceiling so the oversized path is testable without a multi-MB body.
    app = createApp({ ...loadConfig(), requestBodyLimitBytes: 1024 });
    key = getUnifiedApiKey();
  });

  it('unauthenticated oversized POST /v1/chat/completions is 401, not 413', async () => {
    // Larger than the MCP small-body id-read cap too, so the reply is sent
    // without buffering the request body.
    const { status } = await rawPost(app, '/v1/chat/completions', JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(120_000) }],
    }));
    expect(status).toBe(401);
  });

  it('unauthenticated malformed JSON on /v1/chat/completions is 401, not 400', async () => {
    const { status } = await rawPost(app, '/v1/chat/completions', '{"messages": [');
    expect(status).toBe(401);
  });

  it('authenticated oversized body still returns the normalized 413', async () => {
    const { status, body } = await rawPost(app, '/v1/chat/completions', JSON.stringify({
      messages: [{ role: 'user', content: 'x'.repeat(4096) }],
    }), { Authorization: `Bearer ${key}` });
    expect(status).toBe(413);
    expect(body.error.code).toBe('request_too_large');
  });

  it('authenticated small well-formed request reaches routing as before', async () => {
    const { status } = await rawPost(app, '/v1/chat/completions', JSON.stringify({
      messages: [{ role: 'user', content: 'hi' }],
    }), { Authorization: `Bearer ${key}` });
    // No provider keys seeded: routing exhausts with 503 rather than 401/413.
    expect(status).toBe(503);
  });

  it('unauthenticated oversized POST /mcp is 401 with the JSON-RPC auth error', async () => {
    setSetting('enable_mcp', '1');
    const { status, body } = await rawPost(app, '/mcp', JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(4096) },
    }));
    expect(status).toBe(401);
    expect(body.error.code).toBe(-32001);
  });

  it('unauthenticated huge POST /mcp is 401 without buffering the body for an id', async () => {
    setSetting('enable_mcp', '1');
    const { status, body } = await rawPost(app, '/mcp', JSON.stringify({
      jsonrpc: '2.0', id: 7, method: 'tools/call', params: { pad: 'x'.repeat(120_000) },
    }));
    expect(status).toBe(401);
    expect(body.error.code).toBe(-32001);
    expect(body.id).toBeNull();
  });

  // #1093: with MCP off (the fresh-install default) the gate deferred to the
  // router, so the shared express.json ran first and its parser errors
  // (400 invalid_json / 413 request_too_large) answered before the 403 —
  // letting an anonymous caller buffer and parse a body on a disabled surface.
  it('disabled MCP: unauthenticated malformed JSON on POST /mcp is 403, not 400', async () => {
    setSetting('enable_mcp', '0');
    const { status, body } = await rawPost(app, '/mcp', '{"jsonrpc": ');
    expect(status).toBe(403);
    expect(body.error.code).toBe(-32000);
  });

  it('disabled MCP: oversized POST /mcp is 403 without buffering the body for an id', async () => {
    setSetting('enable_mcp', '0');
    const { status, body } = await rawPost(app, '/mcp', JSON.stringify({
      jsonrpc: '2.0', id: 4, method: 'tools/list', params: { pad: 'x'.repeat(120_000) },
    }));
    expect(status).toBe(403);
    expect(body.error.code).toBe(-32000);
    expect(body.id).toBeNull();
  });

  it('disabled MCP: a small well-formed body still echoes the JSON-RPC id', async () => {
    setSetting('enable_mcp', '0');
    const { status, body } = await rawPost(app, '/mcp', JSON.stringify({
      jsonrpc: '2.0', id: 5, method: 'ping',
    }), { Authorization: `Bearer ${key}` });
    expect(status).toBe(403);
    expect(body.id).toBe(5);
  });

  // The router's disabled middleware is mounted before its `authenticate` and
  // never looks at credentials, so a disabled surface must answer 403 for the
  // same request with or without the unified key — the gate keeps that shape
  // instead of turning a disabled /mcp into a 401 oracle for the key.
  it('disabled MCP: anonymous and authenticated callers get the same 403', async () => {
    setSetting('enable_mcp', '0');
    const payload = JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list' });
    const anonymous = await rawPost(app, '/mcp', payload);
    const authenticated = await rawPost(app, '/mcp', payload, { Authorization: `Bearer ${key}` });
    const wrongKey = await rawPost(app, '/mcp', payload, { Authorization: 'Bearer not-the-key' });
    expect(anonymous.status).toBe(403);
    expect(authenticated.status).toBe(403);
    expect(wrongKey.status).toBe(403);
    expect(anonymous.body).toEqual(authenticated.body);
    expect(anonymous.body).toEqual(wrongKey.body);
    expect(anonymous.body.id).toBe(9);
    expect(anonymous.body.error.code).toBe(-32000);
  });

  it('unauthenticated oversized POST /api/chat is 401 in key-required Ollama mode', async () => {
    setSetting('ollama_emulation', 'key-required');
    const { status } = await rawPost(app, '/api/chat', JSON.stringify({
      model: 'auto', messages: [{ role: 'user', content: 'x'.repeat(4096) }],
    }));
    expect(status).toBe(401);
  });

  it('unauthenticated oversized Gemini generateContent is 401', async () => {
    const { status } = await rawPost(app, '/v1beta/models/auto:generateContent', JSON.stringify({
      contents: [{ role: 'user', parts: [{ text: 'x'.repeat(4096) }] }],
    }));
    expect(status).toBe(401);
  });
});
