// #221: image input is billed at a flat per-image estimate on every surface
// that routes or budgets tokens, but several accounting / inbound paths used
// the text-only chars/4 estimate. These tests pin the observable numbers:
// provider-omitted-usage fallbacks on /v1/chat/completions, /v1/responses and
// /v1/messages; inbound Gemini/Ollama budgets and fallbacks; and the per-route
// contextBudget handed to providers (plus injected handoff tokens on chat).
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';

const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey, setSetting } from '../../db/index.js';
import { encrypt } from '../../lib/crypto.js';
import { contentToString, estimateInputTokens } from '../../lib/content.js';
import { REQUEST_MAX_TOKENS_BUDGET_SETTING } from '../../lib/guardrails.js';
import { clearReasoningMemory } from '../../routes/proxy.js';
import { _clearStoreForTesting as clearHandoffStore } from '../../services/context-handoff.js';

const IMAGE_URL = 'data:image/png;base64,iVBORw0KGgo=';
const LONG_TEXT = 'x'.repeat(28_000); // 7,000 tokens at chars/4
const IMAGE_TOKENS = 1000;
const EXPECTED_INPUT = 7_000 + IMAGE_TOKENS; // 8,000
const CONTEXT_WINDOW = 8_192;
const EXPECTED_CONTEXT_BUDGET = CONTEXT_WINDOW - EXPECTED_INPUT; // 192

async function request(
  app: Express,
  method: string,
  path: string,
  body: unknown,
  headers: Record<string, string> = {},
) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(text); } catch { /* SSE */ }
  return { status: res.status, text, body: json };
}

const chatCalls: Array<{ messages: any[]; options?: any }> = [];
const streamCalls: Array<{ messages: any[]; options?: any }> = [];

function fakeRoute(overrides: { modelId?: string; contextWindow?: number | null } = {}) {
  return {
    provider: {
      name: 'fake',
      async chatCompletion(_apiKey: string, messages: any[], _model: string, options?: any) {
        chatCalls.push({ messages, options });
        return {
          id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        };
      },
      async *streamChatCompletion(_apiKey: string, messages: any[], _model: string, options?: any) {
        streamCalls.push({ messages, options });
        yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] };
        yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
      },
    },
    modelId: overrides.modelId ?? 'fake-model',
    modelDbId: 9999,
    apiKey: 'k',
    keyId: 1,
    platform: 'fake',
    displayName: 'Fake Model',
    contextWindow: overrides.contextWindow === undefined ? CONTEXT_WINDOW : overrides.contextWindow,
  };
}

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

function anthropicHeaders() {
  return { 'x-api-key': getUnifiedApiKey(), 'anthropic-version': '2023-06-01' };
}

function latestRequest() {
  return getDb().prepare("SELECT input_tokens FROM requests WHERE status = 'success' ORDER BY id DESC LIMIT 1")
    .get() as { input_tokens: number };
}

function sseEvent(text: string, event: string): any {
  for (const block of text.split('\n\n')) {
    if (!block.includes(`event: ${event}`)) continue;
    const data = block.split('\n').find(line => line.startsWith('data: '));
    if (data) return JSON.parse(data.slice(6));
  }
  return null;
}

const openAiImageMessages = [
  {
    role: 'user',
    content: [
      { type: 'text', text: LONG_TEXT },
      { type: 'image_url', image_url: { url: IMAGE_URL } },
    ],
  },
];

describe('image token accounting (#221)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    // The up-front vision-capacity gate requires at least one enabled vision
    // model with a usable key; routing itself is mocked per test.
    const { encrypted, iv, authTag } = encrypt('AIza-image-token-accounting');
    getDb().prepare(
      "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('google', 'vision', ?, ?, ?, 'healthy', 1)",
    ).run(encrypted, iv, authTag);
  });

  beforeEach(() => {
    mockRouteRequest.mockReset();
    mockRouteRequest.mockImplementation(() => fakeRoute());
    chatCalls.length = 0;
    streamCalls.length = 0;
    getDb().prepare('DELETE FROM requests').run();
    getDb().prepare('DELETE FROM request_attempts').run();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '0');
    clearHandoffStore();
    clearReasoningMemory();
  });

  afterEach(() => {
    delete process.env.LIBREPOOL_CONTEXT_HANDOFF;
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '0');
  });

  it('/v1/chat/completions non-stream fallback usage and contextBudget include images', async () => {
    const res = await request(app, 'POST', '/v1/chat/completions', { messages: openAiImageMessages }, authHeaders());
    expect(res.status).toBe(200);
    expect(res.body.usage.prompt_tokens).toBe(EXPECTED_INPUT);
    expect(res.body.usage.estimated).toBe(true);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(chatCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });

  it('/v1/chat/completions keeps provider-reported prompt_tokens authoritative over the image estimate', async () => {
    mockRouteRequest.mockReturnValue({
      ...fakeRoute(),
      provider: {
        name: 'fake',
        async chatCompletion() {
          return {
            id: 'c', object: 'chat.completion', created: 0, model: 'fake-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 42, completion_tokens: 3, total_tokens: 45 },
          };
        },
        async *streamChatCompletion() { /* unused */ },
      },
    });
    const res = await request(app, 'POST', '/v1/chat/completions', { messages: openAiImageMessages }, authHeaders());
    expect(res.status).toBe(200);
    expect(res.body.usage.prompt_tokens).toBe(42);
    expect(latestRequest().input_tokens).toBe(42);
  });

  it('/v1/chat/completions non-stream fallback and contextBudget include injected handoff tokens', async () => {
    process.env.LIBREPOOL_CONTEXT_HANDOFF = 'on_model_switch';
    const first = await request(app, 'POST', '/v1/chat/completions', {
      messages: [{ role: 'user', content: 'first turn' }],
    }, { ...authHeaders(), 'x-session-id': 'image-handoff-session' });
    expect(first.status).toBe(200);

    mockRouteRequest.mockReturnValue(fakeRoute({ modelId: 'model-b' }));
    const second = await request(app, 'POST', '/v1/chat/completions', {
      messages: [
        { role: 'user', content: 'first turn' },
        { role: 'assistant', content: 'answer one' },
        openAiImageMessages[0],
      ],
    }, { ...authHeaders(), 'x-session-id': 'image-handoff-session' });
    expect(second.status).toBe(200);

    const secondCall = chatCalls.at(-1)!;
    expect(secondCall.messages.some((m: any) => m.role === 'system' && String(m.content).startsWith('LibrePool context handoff:'))).toBe(true);
    const expectedPrompt = estimateInputTokens(secondCall.messages) + IMAGE_TOKENS;
    expect(second.body.usage.prompt_tokens).toBe(expectedPrompt);
    expect(latestRequest().input_tokens).toBe(expectedPrompt);
    expect(secondCall.options.contextBudget).toBe(CONTEXT_WINDOW - expectedPrompt);
  });

  it('/v1/responses non-stream fallback usage and contextBudget include images', async () => {
    const res = await request(app, 'POST', '/v1/responses', {
      stream: false,
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: LONG_TEXT },
          { type: 'input_image', image_url: IMAGE_URL },
        ],
      }],
    }, authHeaders());
    expect(res.status).toBe(200);
    expect(res.body.usage.input_tokens).toBe(EXPECTED_INPUT);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(chatCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });

  it('/v1/responses streaming fallback usage and contextBudget include images', async () => {
    const res = await request(app, 'POST', '/v1/responses', {
      stream: true,
      input: [{
        role: 'user',
        content: [
          { type: 'input_text', text: LONG_TEXT },
          { type: 'input_image', image_url: IMAGE_URL },
        ],
      }],
    }, authHeaders());
    expect(res.status).toBe(200);
    const completed = sseEvent(res.text, 'response.completed');
    expect(completed.response.usage.input_tokens).toBe(EXPECTED_INPUT);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(streamCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });

  it('/v1/messages non-stream fallback usage and contextBudget include images', async () => {
    const res = await request(app, 'POST', '/v1/messages', {
      model: 'auto',
      max_tokens: 64,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: LONG_TEXT },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      }],
    }, anthropicHeaders());
    expect(res.status).toBe(200);
    expect(res.body.usage.input_tokens).toBe(EXPECTED_INPUT);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(chatCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });

  it('/v1/messages streaming usage and contextBudget include images', async () => {
    const res = await request(app, 'POST', '/v1/messages', {
      model: 'auto',
      max_tokens: 64,
      stream: true,
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: LONG_TEXT },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      }],
    }, anthropicHeaders());
    expect(res.status).toBe(200);
    const started = sseEvent(res.text, 'message_start');
    expect(started.message.usage.input_tokens).toBe(EXPECTED_INPUT);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(streamCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });

  it('Ollama /api/chat rejects an image-heavy request over the request token budget', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '5000');
    const res = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      stream: false,
      options: { num_predict: 100 },
      messages: [{
        role: 'user',
        content: 'look at these',
        images: Array.from({ length: 6 }, () => 'iVBORw0KGgo='),
      }],
    });
    expect(res.status).toBe(413);
  });

  it('Ollama /api/chat fallback prompt count and contextBudget include images', async () => {
    setSetting('ollama_emulation', 'open-loopback');
    const res = await request(app, 'POST', '/api/chat', {
      model: 'auto',
      stream: false,
      messages: [{ role: 'user', content: LONG_TEXT, images: ['iVBORw0KGgo='] }],
    });
    expect(res.status).toBe(200);
    expect(res.body.prompt_eval_count).toBe(EXPECTED_INPUT);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(chatCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });

  it('Gemini generateContent rejects an image-heavy request over the request token budget', async () => {
    setSetting(REQUEST_MAX_TOKENS_BUDGET_SETTING, '5000');
    const res = await request(app, 'POST', '/v1beta/models/gemini-2.5-flash:generateContent', {
      contents: [{
        role: 'user',
        parts: [
          { text: 'look at these' },
          ...Array.from({ length: 6 }, () => ({ inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } })),
        ],
      }],
      generationConfig: { maxOutputTokens: 100 },
    }, { 'x-goog-api-key': getUnifiedApiKey() });
    expect(res.status).toBe(413);
  });

  it('Gemini generateContent fallback prompt count and contextBudget include images', async () => {
    const res = await request(app, 'POST', '/v1beta/models/gemini-2.5-flash:generateContent', {
      contents: [{
        role: 'user',
        parts: [
          { text: LONG_TEXT },
          { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
        ],
      }],
    }, { 'x-goog-api-key': getUnifiedApiKey() });
    expect(res.status).toBe(200);
    expect(res.body.usageMetadata.promptTokenCount).toBe(EXPECTED_INPUT);
    expect(latestRequest().input_tokens).toBe(EXPECTED_INPUT);
    expect(chatCalls[0].options.contextBudget).toBe(EXPECTED_CONTEXT_BUDGET);
  });
});

// Sanity: the test fixtures really are text-only under estimateInputTokens —
// images are the missing 1,000 tokens these route-level tests pin.
describe('image fixture estimate', () => {
  it('drops image blocks in the text-only estimator', () => {
    const messages = openAiImageMessages.map((m) => ({
      role: m.role as 'user',
      content: m.content,
    }));
    expect(contentToString(messages[0].content).length).toBe(LONG_TEXT.length);
    expect(estimateInputTokens(messages)).toBe(7_000);
  });
});
