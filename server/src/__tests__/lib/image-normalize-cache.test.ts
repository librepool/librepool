import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@librepool/shared/types.js';

// #311: repeated identical images must be decoded/re-encoded once per call
// and reused across calls through the bounded cache.
const state = vi.hoisted(() => ({ sharpCalls: 0 }));
vi.mock('sharp', async (importOriginal) => {
  const real = (await importOriginal<typeof import('sharp')>()).default as unknown as (...a: unknown[]) => unknown;
  return {
    default: (...args: unknown[]) => {
      state.sharpCalls += 1;
      return real(...args);
    },
  };
});

const { normalizeMessageImages, _resetImageNormalizeCacheForTests } = await import('../../lib/image-normalize.js');
const sharp = (await vi.importActual<typeof import('sharp')>('sharp')).default;

async function png(width: number, height: number, color: { r: number; g: number; b: number }): Promise<string> {
  const buf = await sharp({
    create: { width, height, channels: 3, background: color },
  }).png().toBuffer();
  return `data:image/png;base64,${buf.toString('base64')}`;
}

function imageTurn(...urls: string[]): ChatMessage[] {
  return [{
    role: 'user',
    content: urls.map(url => ({ type: 'image_url', image_url: { url } })),
  } as any];
}

function slotUrls(messages: ChatMessage[]): string[] {
  return (messages[0].content as any[]).map((b: any) => b.image_url.url);
}

describe('inbound image normalization dedupe and cache (#311)', () => {
  beforeEach(() => {
    _resetImageNormalizeCacheForTests();
    state.sharpCalls = 0;
  });

  it('decodes identical repeated images once within a request', async () => {
    const url = await png(3000, 2000, { r: 255, g: 0, b: 0 });
    const baselineUrl = await png(3000, 2000, { r: 1, g: 2, b: 3 });
    state.sharpCalls = 0;
    await normalizeMessageImages(imageTurn(baselineUrl), { thresholdBytes: 0 });
    const baseline = state.sharpCalls;
    expect(baseline).toBeGreaterThan(0);

    _resetImageNormalizeCacheForTests();
    state.sharpCalls = 0;
    const messages = imageTurn(url, url, url);
    const summary = await normalizeMessageImages(messages, { thresholdBytes: 0 });

    expect(summary.normalized).toBe(3);
    const out = slotUrls(messages);
    expect(out[1]).toBe(out[0]);
    expect(out[2]).toBe(out[0]);
    // Only the first copy went through sharp; duplicates reuse its result.
    expect(state.sharpCalls).toBe(baseline);
  });

  it('reuses normalized results across requests when the input is unchanged', async () => {
    const url = await png(3000, 2000, { r: 0, g: 255, b: 0 });
    const first = imageTurn(url);
    await normalizeMessageImages(first, { thresholdBytes: 0 });
    const encoded = slotUrls(first)[0];
    expect(state.sharpCalls).toBeGreaterThan(0);
    const callsAfterFirst = state.sharpCalls;

    const second = imageTurn(url);
    const summary = await normalizeMessageImages(second, { thresholdBytes: 0 });
    expect(summary.normalized).toBe(1);
    expect(slotUrls(second)[0]).toBe(encoded);
    expect(state.sharpCalls).toBe(callsAfterFirst);
  });

  it('caches "keep original" skip outcomes too', async () => {
    const bad = 'data:image/png;base64,not-really-an-image';
    const first = imageTurn(bad);
    await normalizeMessageImages(first, { thresholdBytes: 0 });
    expect(state.sharpCalls).toBeGreaterThan(0);
    const callsAfterFirst = state.sharpCalls;

    const second = imageTurn(bad);
    const summary = await normalizeMessageImages(second, { thresholdBytes: 0 });
    expect(summary.normalized).toBe(0);
    expect(slotUrls(second)[0]).toBe(bad);
    expect(state.sharpCalls).toBe(callsAfterFirst);
  });

  it('keys the cache by options that change output', async () => {
    const url = await png(3000, 2000, { r: 0, g: 0, b: 255 });
    await normalizeMessageImages(imageTurn(url), { thresholdBytes: 0, maxDimension: 2048 });
    const callsAfterFirst = state.sharpCalls;

    const messages = imageTurn(url);
    await normalizeMessageImages(messages, { thresholdBytes: 0, maxDimension: 512 });
    expect(state.sharpCalls).toBeGreaterThan(callsAfterFirst);
    const meta = await sharp(Buffer.from(slotUrls(messages)[0].split(',')[1]!, 'base64')).metadata();
    expect(meta.width).toBeLessThanOrEqual(512);
  });

  it('evicts the oldest entry once the entry cap is reached', async () => {
    const urls: string[] = [];
    for (let i = 0; i < 65; i++) {
      urls.push(await png(40 + i, 40, { r: i, g: 10, b: 20 }));
    }
    state.sharpCalls = 0;
    const first = imageTurn(...urls);
    await normalizeMessageImages(first, { thresholdBytes: 0 });
    const perImage = state.sharpCalls / 65;
    expect(Number.isInteger(perImage)).toBe(true);
    expect(perImage).toBeGreaterThan(0);

    // The first image was evicted (entries cap 64), so it normalizes again;
    // the last one is still cached.
    const callsBefore = state.sharpCalls;
    await normalizeMessageImages(imageTurn(urls[0]!), { thresholdBytes: 0 });
    expect(state.sharpCalls).toBe(callsBefore + perImage);

    const callsBeforeLast = state.sharpCalls;
    await normalizeMessageImages(imageTurn(urls[64]!), { thresholdBytes: 0 });
    expect(state.sharpCalls).toBe(callsBeforeLast);
  });
});
