import { describe, it, expect } from 'vitest';
import { truncateUnits } from '../../lib/truncate.js';
import { sanitizeProviderErrorMessage, summarizeAttemptError } from '../../lib/error-redaction.js';
import { labelTitle } from '../../lib/anthropic-documents.js';

const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

describe('truncateUnits', () => {
  it('cuts at the limit without splitting an astral character', () => {
    expect(truncateUnits('x'.repeat(199) + '😀', 200)).toBe('x'.repeat(199));
    expect(truncateUnits('x'.repeat(198) + '😀', 200)).toBe('x'.repeat(198) + '😀');
    expect(truncateUnits('', 10)).toBe('');
    expect(truncateUnits('abc', 0)).toBe('');
  });
});

describe('server truncators keep surrogate pairs intact', () => {
  it('sanitizeProviderErrorMessage and summarizeAttemptError do not emit lone surrogates', () => {
    const msg = 'ab '.repeat(78) + 'a 😀' + ' tail';
    const sanitized = sanitizeProviderErrorMessage(msg);
    expect(sanitized.endsWith('...')).toBe(true);
    expect(loneSurrogate.test(sanitized)).toBe(false);
    const short = 'ab '.repeat(65) + 'a 😀' + ' tail';
    const summary = summarizeAttemptError(short);
    expect(summary.endsWith('...')).toBe(true);
    expect(loneSurrogate.test(summary)).toBe(false);
  });

  it('labelTitle does not split an emoji at its cap', () => {
    const title = labelTitle('word '.repeat(23) + 'abcd😀');
    expect(loneSurrogate.test(title)).toBe(false);
    expect(title.endsWith('😀')).toBe(false);
  });
});
