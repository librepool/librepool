import { describe, it, expect } from 'vitest';
import {
  endpointHandle,
  endpointRefMatches,
  endpointScopeForBaseUrl,
  modelStatsKey,
  normalizeBaseUrl,
  qualifiedModelMemberId,
} from '../../lib/endpoint-scope.js';

describe('endpoint scope (#651)', () => {
  it('normalizes a base_url the way registration stores it', () => {
    expect(normalizeBaseUrl('  https://relay.example.com/v1/  ')).toBe('https://relay.example.com/v1');
    expect(endpointScopeForBaseUrl(null)).toBe('');
    expect(endpointScopeForBaseUrl('')).toBe('');
  });

  it('derives a stable, typable handle from the endpoint alone', () => {
    expect(endpointHandle('https://relay-a.example.com/v1'))
      .toMatch(/^https-relay-a\.example\.com-v1-[0-9a-f]{10}$/);
    expect(endpointHandle('http://127.0.0.1:11434/v1'))
      .toMatch(/^http-127\.0\.0\.1-11434-v1-[0-9a-f]{10}$/);
    // A raw URL-ish string that merely looks like a handle is still hashed,
    // not returned verbatim.
    expect(endpointHandle('relay-0123456789')).toMatch(/-[0-9a-f]{10}$/);
    expect(endpointHandle('relay-0123456789')).not.toBe('relay-0123456789');
    // Different endpoints never collapse onto one handle.
    expect(endpointHandle('https://relay-a.example.com/v1'))
      .not.toBe(endpointHandle('https://relay-b.example.com/v1'));
    // Scheme and repeated-punctuation differences are distinct endpoints (#323).
    expect(endpointHandle('http://relay-a.example.com/v1'))
      .not.toBe(endpointHandle('https://relay-a.example.com/v1'));
    expect(endpointHandle('https://a-b.example/v1'))
      .not.toBe(endpointHandle('https://a--b.example/v1'));
    // Case variants are the same endpoint for matching, so they share a
    // handle and cannot both exact-match the same URL ref (#773).
    expect(endpointHandle('HTTPS://Relay-A.Example.com/v1'))
      .toBe(endpointHandle('https://relay-a.example.com/v1'));
    expect(endpointHandle('https://Relay-A.Example.com/v1'))
      .toBe(endpointHandle('https://relay-a.example.com/v1'));
  });

  it('leaves catalog stat keys exactly as they were', () => {
    expect(modelStatsKey('groq', 'llama-3.3-70b', '')).toBe('groq:llama-3.3-70b');
    expect(modelStatsKey('groq', 'llama-3.3-70b', null)).toBe('groq:llama-3.3-70b');
    // Un-scoped legacy custom rows keep their old bucket too.
    expect(modelStatsKey('custom', 'relay-model', '')).toBe('custom:relay-model');
    expect(modelStatsKey('custom', 'relay-model', 'https://a/v1'))
      .toBe('custom:relay-model@https://a/v1');
  });

  it('only qualifies model ids that need it', () => {
    expect(qualifiedModelMemberId('groq', 'llama-3.3-70b', '')).toBeNull();
    expect(qualifiedModelMemberId('custom', 'relay-model', '')).toBeNull();
    const scope = 'https://relay-a.example.com/v1';
    expect(qualifiedModelMemberId('custom', 'deepseek-v3.1', scope))
      .toBe(`custom:deepseek-v3.1#${endpointHandle(scope)}`);
    expect(qualifiedModelMemberId('custom', 'deepseek-v3.1', 'http://relay-a.example.com/v1'))
      .not.toBe(qualifiedModelMemberId('custom', 'deepseek-v3.1', scope));
  });

  it('matches an endpoint reference written either way', () => {
    const scope = 'https://relay-a.example.com/v1';
    const handle = endpointHandle(scope);
    expect(endpointRefMatches(handle, scope)).toBe(true);
    expect(endpointRefMatches(scope, scope)).toBe(true);
    // URL-form and handle-form refs stay case-insensitive (#323).
    expect(endpointRefMatches('HTTPS://Relay-A.Example.com/v1', scope)).toBe(true);
    expect(endpointRefMatches(handle.toUpperCase(), scope)).toBe(true);
    expect(endpointRefMatches('relay-a.example.com-v1', scope)).toBe(true);
    expect(endpointRefMatches('relay-a.example.com/v1', scope)).toBe(true);
    expect(endpointRefMatches('relay-b.example.com/v1', scope)).toBe(false);
    expect(endpointRefMatches('https://relay-b.example.com/v1', scope)).toBe(false);
    expect(endpointRefMatches('http://relay-a.example.com/v1', scope)).toBe(false);
    expect(endpointRefMatches('', scope)).toBe(false);
    expect(endpointRefMatches('anything', '')).toBe(false);
    // A ref that only looks like a handle (not the endpoint's actual handle)
    // does not resolve.
    expect(endpointRefMatches('relay-a.example.com-v1-0123456789', scope)).toBe(false);
    // Punctuation differences stay distinct even for scheme-less references.
    const dashed = 'https://a-b.example/v1';
    expect(endpointRefMatches('a-b.example/v1', dashed)).toBe(true);
    expect(endpointRefMatches('a--b.example/v1', dashed)).toBe(false);
  });
});
