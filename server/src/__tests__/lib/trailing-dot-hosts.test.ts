// #635: FQDN hostnames with a trailing dot (`api.moonshot.ai.`) resolve to the
// same host but missed every host gate that compares the raw URL.hostname.
import { describe, expect, it } from 'vitest';
import { isMoonshotEndpoint, isOpencodeEndpoint, isAnthropicEndpoint } from '../../providers/openai-compat.js';
import { fetchRelayUrlError, isLoopbackRelayHostname } from '../../lib/proxy.js';
import { normalizeHostname } from '../../lib/url-guard.js';
import { parseHuggingFaceTarget } from '../../lib/db-backup.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';

describe('trailing-dot FQDN host gates (#635)', () => {
  it('normalizeHostname strips the FQDN dot and brackets', () => {
    expect(normalizeHostname('api.moonshot.ai.')).toBe('api.moonshot.ai');
    expect(normalizeHostname('api.moonshot.ai..')).toBe('api.moonshot.ai');
    expect(normalizeHostname('[::1]')).toBe('::1');
    expect(normalizeHostname('LOCALHOST.')).toBe('localhost');
  });

  it('provider endpoint gates accept trailing-dot hosts', () => {
    expect(isMoonshotEndpoint('https://api.moonshot.ai./v1')).toBe(true);
    expect(isMoonshotEndpoint('https://api.moonshot.ai../v1')).toBe(true);
    expect(isMoonshotEndpoint('https://other.example.')).toBe(false);
    expect(isOpencodeEndpoint('https://opencode.ai./zen/go/v1')).toBe(true);
    expect(isAnthropicEndpoint('https://api.anthropic.com./v1')).toBe(true);
  });

  it('strict 1min.ai custom gate accepts a trailing-dot host', () => {
    const strict = new OpenAICompatProvider({ platform: 'custom', name: 'Custom', baseUrl: 'https://api.1min.ai./v1' }) as unknown as { strictCustomMessages: boolean };
    expect(strict.strictCustomMessages).toBe(true);
    const normal = new OpenAICompatProvider({ platform: 'custom', name: 'Custom', baseUrl: 'https://api.1min.ai.example/v1' }) as unknown as { strictCustomMessages: boolean };
    expect(normal.strictCustomMessages).toBe(false);
  });

  it('fetch relay loopback accepts a trailing-dot localhost', () => {
    expect(fetchRelayUrlError('http://localhost.:8787')).toBeUndefined();
    expect(isLoopbackRelayHostname('localhost.')).toBe(true);
    // Same-host FQDN spelling of the loopback IP resolves identically.
    expect(isLoopbackRelayHostname('127.0.0.1.')).toBe(true);
  });

  it('huggingface backup target accepts a trailing-dot host', () => {
    expect(parseHuggingFaceTarget('https://huggingface.co./ns/repo/resolve/main/backup.db.gz')).toBeTruthy();
    expect(parseHuggingFaceTarget('https://evil.example./ns/repo/resolve/main/x')).toBeNull();
  });
});
