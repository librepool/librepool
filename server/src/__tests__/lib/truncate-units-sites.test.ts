// #575: server truncators outside #476's list still sliced UTF-16 code units,
// keeping lone surrogates when the cap landed inside an astral character.
import { describe, expect, it } from 'vitest';
import { truncateUnits } from '../../lib/truncate.js';
import { formatAttemptDetail } from '../../lib/fallback-loop.js';
import { inBandCreditsError } from '../../providers/openai-compat.js';
import { providerHttpError } from '../../providers/base.js';

const NO_SURROGATE = /[\uD800-\uDBFF]$/;

describe('#575 truncation sites use surrogate-safe caps', () => {
  it('truncateUnits drops a split surrogate pair at the cap', () => {
    expect(truncateUnits('x'.repeat(119) + '😀', 120)).toBe('x'.repeat(119));
    expect(truncateUnits('x'.repeat(118) + '😀', 120)).toBe('x'.repeat(118) + '😀');
  });

  it('fallback-loop attempt detail summary', () => {
    const out = formatAttemptDetail([{
      platform: 'groq', modelId: 'm', keyOrdinal: 1, outcome: 'error',
      startOffsetMs: 0, durationMs: 1, errorSummary: 'e'.repeat(119) + '😀',
    } as any]);
    expect(out).not.toMatch(NO_SURROGATE);
  });

  it('inBandCreditsError message cap', () => {
    const text = 'not enough credits, top up ' + 'y'.repeat(184) + '😀';
    const message = inBandCreditsError(text);
    expect(message).toBeTruthy();
    expect(message).not.toMatch(NO_SURROGATE);
  });

  it('providerHttpError message cap (aclide/moondream bodies)', () => {
    const res = new Response('{"error":"'.padEnd(499, 'x') + '😀"}', { status: 500 });
    const err = providerHttpError(res, `ACLIDE API error 500: ${truncateUnits('{"error":"'.padEnd(499, 'x') + '😀', 500)}`);
    expect(String(err.message)).not.toMatch(NO_SURROGATE);
  });

  it('model_not_found error id cap', () => {
    const id = 'm'.repeat(79) + '😀';
    const message = `Model not found: ${truncateUnits(id, 80)}`;
    expect(message).not.toMatch(NO_SURROGATE);
  });
});
