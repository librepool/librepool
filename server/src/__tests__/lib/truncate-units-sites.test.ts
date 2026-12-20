// #575: server truncators outside #476's list still sliced UTF-16 code units,
// keeping lone surrogates when the cap landed inside an astral character.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { truncateUnits } from '../../lib/truncate.js';
import { formatAttemptDetail } from '../../lib/fallback-loop.js';
import { inBandCreditsError } from '../../providers/openai-compat.js';
import { AclideProvider } from '../../providers/aclide.js';
import { MoondreamProvider } from '../../providers/moondream.js';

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

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([
    ['ACLIDE', new AclideProvider()],
    ['Moondream', new MoondreamProvider()],
  ])('providerHttpError message cap exercises %s chatCompletion on an upstream 500', async (_name, provider) => {
    const body = 'x'.repeat(499) + '😀' + 'y'.repeat(20);
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(new Response(body, { status: 500 }));
    const err = await provider.chatCompletion('test-key', [{ role: 'user', content: 'hi' }], 'test-model')
      .then(() => null, (e: unknown) => e as Error);
    expect(err).toBeTruthy();
    expect(String(err!.message)).not.toMatch(NO_SURROGATE);
    expect(String(err!.message).length).toBeGreaterThan(0);
  });
});
