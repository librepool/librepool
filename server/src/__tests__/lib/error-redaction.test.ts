import { describe, it, expect } from 'vitest';
import { sanitizeProviderErrorMessage, summarizeAttemptError } from '../../lib/error-redaction.js';
import { redactSecrets } from '../../lib/log-redaction.js';

// #213: error-redaction used to keep a hand-maintained copy of the credential
// patterns and drifted behind log-redaction, so the same provider error body
// was redacted differently depending on whether it went to the server log or
// API responses / request_logs. Build samples at runtime (prefix + low-entropy
// filler) so the repo never contains a credential-shaped literal.
const ALNUM = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const HEX = '0123456789abcdef';
function filler(length: number, charset: string = ALNUM): string {
  let out = '';
  for (let i = 0; i < length; i++) out += charset[(i * 7 + 3) % charset.length];
  return out;
}

describe('error and log redaction parity (#213)', () => {
  // [label, sample, marker] — prefixed shapes are redacted as keys, dotted
  // composites as tokens. Bodies stay under 32 chars where the vendor format
  // allows, so the generic high-entropy catch-all cannot mask a missing prefix
  // rule. rc- has a fixed 48-hex body; the marker assertion still requires its
  // prefix rule rather than the generic catch-all.
  const BARE_SHAPES: Array<[string, string, string]> = [
    ['Pollinations sk_', `sk_${filler(28)}`, '[redacted-key]'],
    ['Cerebras csk-', `csk-${filler(28)}`, '[redacted-key]'],
    ['NVIDIA nvapi-', `nvapi-${filler(28)}`, '[redacted-key]'],
    ['HuggingFace hf_', `hf_${filler(28)}`, '[redacted-key]'],
    ['GitHub fine-grained', `github_pat_${filler(28)}`, '[redacted-key]'],
    ['GitHub classic', `ghp_${filler(28)}`, '[redacted-key]'],
    ['Cloudflare cfut_', `cfut_${filler(28)}`, '[redacted-key]'],
    ['Vercel vck_', `vck_${filler(28)}`, '[redacted-key]'],
    ['Chutes cpk_', `cpk_${filler(28)}`, '[redacted-key]'],
    ['Aion alv2_', `alv2_${filler(28)}`, '[redacted-key]'],
    ['AMD Radeon rc-', `rc-${filler(48, HEX)}`, '[redacted-key]'],
    ['Requesty rqsty-sk-', `rqsty-sk-${filler(28)}`, '[redacted-key]'],
    ['Dotted composite', `${filler(24, HEX)}.${filler(16)}`, '[redacted-token]'],
  ];

  // [label, sample] — labelled forms whose values are short enough (24 chars)
  // that only the label/header rule can catch them.
  const LABELLED_SHAPES: Array<[string, string]> = [
    ['password=', `password=${filler(24)}`],
    ['encryption_key=', `encryption_key=${filler(24)}`],
    ['refresh_token=', `refresh_token=${filler(24)}`],
    ['auth_token=', `auth_token=${filler(24)}`],
    ['bare key=', `key=${filler(24)}`],
    ['x-goog-api-key header', `x-goog-api-key: ${filler(24)}`],
    ['x-api-key header', `x-api-key: ${filler(24)}`],
  ];

  for (const [label, sample, marker] of BARE_SHAPES) {
    it(`redacts a bare ${label} sample in both redactors`, () => {
      const input = `401 invalid credential ${sample} retry later`;
      const logOut = redactSecrets(input);
      expect(logOut).not.toContain(sample);
      expect(logOut).toContain(marker);

      const errOut = sanitizeProviderErrorMessage(input);
      expect(errOut).not.toContain(sample);
      expect(errOut).toContain(marker);

      const summary = summarizeAttemptError(input);
      expect(summary).not.toContain(sample);
      expect(summary).toContain(marker);
    });
  }

  for (const [label, sample] of LABELLED_SHAPES) {
    it(`redacts a labelled ${label} sample in both redactors`, () => {
      const input = `upstream said ${sample} in the body`;
      const logOut = redactSecrets(input);
      expect(logOut).not.toContain(sample);

      const errOut = sanitizeProviderErrorMessage(input);
      expect(errOut).not.toContain(sample);

      const summary = summarizeAttemptError(input);
      expect(summary).not.toContain(sample);
    });
  }
});

const URLSAFE = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_-';
function urlSafeFiller(length: number): string {
  let out = '';
  for (let i = 0; i < length; i++) out += URLSAFE[(i * 7 + 3) % URLSAFE.length];
  return out;
}

describe('sanitizeProviderErrorMessage', () => {
  it('redacts Bearer tokens', () => {
    expect(sanitizeProviderErrorMessage('auth failed: Bearer abc.def-123')).toBe(
      'auth failed: Bearer [redacted]',
    );
  });

  it('redacts labeled secrets in plain form', () => {
    expect(sanitizeProviderErrorMessage('api_key=supersecretvalue rejected')).toBe(
      'api_key=[redacted] rejected',
    );
  });

  it('redacts JSON-quoted secret labels', () => {
    const out = sanitizeProviderErrorMessage('upstream said {"api_key": "supersecretvalue123"}');
    expect(out).not.toContain('supersecretvalue123');
    expect(out).toContain('"api_key": "[redacted]');
  });

  it('redacts bare lp_ license keys and flmurl_ URL tokens including -/_ breaks (#174)', () => {
    const licenses = [
      `lp_${urlSafeFiller(43)}`,
      `lp_${urlSafeFiller(20)}-${urlSafeFiller(10)}_${urlSafeFiller(11)}`,
    ];
    const urlTokens = [
      `flmurl_${urlSafeFiller(32)}`,
      `flmurl_${urlSafeFiller(14)}-${urlSafeFiller(7)}_${urlSafeFiller(9)}`,
    ];
    for (const secret of [...licenses, ...urlTokens]) {
      const out = sanitizeProviderErrorMessage(`upstream rejected ${secret} with 401`);
      expect(out).not.toContain(secret);
      expect(out).toContain('[redacted-key]');
      expect(out).toContain('401');
    }
  });

  it('redacts labelled lp_ and flmurl_ values exactly once (#174)', () => {
    const license = `lp_${urlSafeFiller(43)}`;
    const urlToken = `flmurl_${urlSafeFiller(32)}`;
    const out = sanitizeProviderErrorMessage(`api_key=${license} token: ${urlToken}`);
    expect(out).not.toContain(license);
    expect(out).not.toContain(urlToken);
    expect(out).not.toContain(']]');
    expect(out.match(/\[redacted/g)).toHaveLength(2);
  });

  it('leaves short or embedded lp_ / flmurl_ words untouched (#174)', () => {
    const msg = 'lp_ flmurl_ lp_short flmurl_short help_me';
    expect(sanitizeProviderErrorMessage(msg)).toBe(msg);
  });

  it('redacts bare high-entropy tokens with no known prefix', () => {
    const out = sanitizeProviderErrorMessage('key co-A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8 was rejected');
    expect(out).not.toContain('A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8');
    expect(out).toContain('[redacted-token]');
  });

  it('redacts URLs including key-bearing query strings', () => {
    const out = sanitizeProviderErrorMessage('GET https://api.example.com/v1?key=sk-abc123 failed');
    expect(out).not.toContain('api.example.com');
    expect(out).toContain('[redacted-url]');
  });

  it('leaves ordinary provider prose and model ids intact', () => {
    const msg = 'model llama-3.3-70b-versatile is over capacity, retry after 30s (HTTP 429)';
    expect(sanitizeProviderErrorMessage(msg)).toBe(msg);
  });

  it('caps message length', () => {
    const out = sanitizeProviderErrorMessage('x '.repeat(400));
    expect(out.length).toBeLessThanOrEqual(240);
  });
});

// The short per-attempt error summary stored in request_attempts.error_summary:
// same redactions as sanitizeProviderErrorMessage, tighter cap (200 chars).
describe('summarizeAttemptError', () => {
  it('applies the same secret redactions', () => {
    const out = summarizeAttemptError('401 rejected: Bearer sk-abc.def-12345 for key gsk_A1b2C3d4E5f6G7h8');
    expect(out).not.toContain('sk-abc.def-12345');
    expect(out).not.toContain('gsk_A1b2C3d4E5f6G7h8');
    expect(out).toContain('Bearer [redacted]');
  });

  it('caps the summary at 200 characters with an ellipsis', () => {
    const out = summarizeAttemptError('upstream exploded because ' + 'y '.repeat(300));
    expect(out.length).toBeLessThanOrEqual(200);
    expect(out.endsWith('...')).toBe(true);
  });

  it('leaves ordinary provider prose intact', () => {
    const msg = '429 Too Many Requests: rate limit reached for llama-3.3-70b, retry in 7m12s';
    expect(summarizeAttemptError(msg)).toBe(msg);
  });
});
