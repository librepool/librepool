import { describe, it, expect, beforeEach } from 'vitest';
import {
  normalizeGeminiSchema,
  sanitizeForGemini,
  geminiToolsToChatTools,
  geminiResponseFormat,
} from '../../lib/gemini-wire.js';
import { computeCacheKey, storeCachedResponse, clearCache, getCachedResponse } from '../../services/cache.js';
import {
  stableStringify,
  validateToolArguments,
  invalidToolCallReasons,
} from '../../lib/tool-validate.js';
import {
  computeCanonicalIdempotencyFingerprint,
  computeIdempotencyFingerprint,
} from '../../services/idempotency.js';
import { stripSchemaKeys } from '../../lib/tool-args.js';
import { initDb } from '../../db/index.js';

// 20,000-deep client JSON used to overflow the stack in every recursive walker
// named by #366 (V8 throws at ~5,000). These tests assert the defined fallback
// for each walker rather than a RangeError.
const DEPTH = 20_000;

function deepSchema(depth = DEPTH): Record<string, unknown> {
  // Build leaf-first so the object itself is created iteratively; the result is
  // a realistic nested JSON-Schema `properties` chain.
  let node: Record<string, unknown> = { type: 'string' };
  for (let i = 0; i < depth; i++) {
    node = { type: 'object', properties: { a: node } };
  }
  return node;
}

function deepValue(depth = DEPTH): Record<string, unknown> {
  let node: Record<string, unknown> = { leaf: true };
  for (let i = 0; i < depth; i++) node = { next: node };
  return node;
}

const call = (name: string, args: string) => ({ function: { name, arguments: args } });

describe('#366 deep client JSON walkers', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    clearCache();
  });

  it('sanitizeForGemini drops the too-deep subtree to {} instead of overflowing', () => {
    const deep = deepSchema();
    let out: unknown;
    expect(() => { out = sanitizeForGemini(deep); }).not.toThrow();
    expect(out).toBeTypeOf('object');
    expect(out).not.toBeNull();

    // The top of the sanitized schema is still a valid object schema; the
    // overly deep tail is pruned rather than thrown.
    const top = out as Record<string, unknown>;
    expect(top.type).toBe('object');
    expect(top.properties).toBeTypeOf('object');
  });

  it('normalizeGeminiSchema (Gemini inbound tools/response schema) is depth-bounded', () => {
    const deep = deepSchema();
    let out: unknown;
    expect(() => { out = normalizeGeminiSchema(deep); }).not.toThrow();
    expect(out).toBeTypeOf('object');

    expect(() => geminiToolsToChatTools([{
      functionDeclarations: [{ name: 'deep', parameters: deep as Record<string, unknown> }],
    }])).not.toThrow();
    expect(() => geminiResponseFormat({
      responseMimeType: 'application/json',
      responseSchema: deep as Record<string, unknown>,
    })).not.toThrow();
  });

  it('computeCacheKey bails out as uncacheable (null) for a too-deep request', () => {
    const messages = [{ role: 'user', content: [{ type: 'text', text: deepValue() as unknown as string }] }];
    let key: ReturnType<typeof computeCacheKey> | undefined;
    expect(() => {
      key = computeCacheKey({
        callerScope: 'unified',
        model: 'auto',
        messages: messages as never,
      });
    }).not.toThrow();
    expect(key).toBeNull();
  });

  it('storeCachedResponse skips a too-deep body without throwing', () => {
    expect(() => storeCachedResponse('deep-key', {
      body: deepValue() as never,
      platform: 'groq',
      modelId: 'm',
      keyId: 1,
      promptTokens: 1,
      completionTokens: 1,
    })).not.toThrow();
    expect(getCachedResponse('deep-key')).toBeNull();
  });

  it('validateToolArguments fails open on a too-deep schema (no RangeError, no failover verdict)', () => {
    const schema = deepSchema();
    let verdict: ReturnType<typeof validateToolArguments> | undefined;
    expect(() => { verdict = validateToolArguments('deep', '{}', schema); }).not.toThrow();
    expect(verdict).toEqual({ ok: true });
    expect(invalidToolCallReasons([call('deep', '{}')], new Map([['deep', schema]]))).toEqual([]);
  });

  it('stableStringify (tool-validate) returns null rather than overflowing', () => {
    let result: string | null | undefined;
    expect(() => { result = stableStringify(deepSchema()); }).not.toThrow();
    expect(result).toBeNull();
  });

  it('idempotency fingerprints stay defined (no RangeError) on deep payloads', () => {
    const deep = deepValue();
    const input = {
      model: 'm',
      messages: [{ role: 'user', content: JSON.parse('{"x":1}') }] as never,
      generationOptions: { nested: deep },
    };
    let canonical: string | undefined;
    let legacy: string | undefined;
    expect(() => { canonical = computeCanonicalIdempotencyFingerprint(input); }).not.toThrow();
    expect(() => { legacy = computeIdempotencyFingerprint(input); }).not.toThrow();
    expect(canonical).toMatch(/^[0-9a-f]{64}$/);
    expect(legacy).toMatch(/^[0-9a-f]{64}$/);
  });

  it('stripSchemaKeys (Cohere tool schema sanitizer) is depth-bounded', () => {
    let out: unknown;
    expect(() => { out = stripSchemaKeys(deepSchema(), new Set(['additionalProperties'])); }).not.toThrow();
    expect(out).toBeTypeOf('object');
  });
});
