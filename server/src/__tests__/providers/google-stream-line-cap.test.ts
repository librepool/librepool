import { describe, it, expect, vi, afterEach } from 'vitest';
import { GoogleProvider } from '../../providers/google.js';

const MESSAGES = [{ role: 'user' as const, content: 'hi' }];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('GoogleProvider stream SSE line cap (#361)', () => {
  it('throws on a newline-less stream past the cap and cancels the reader without draining the body', async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = 'x'.repeat(256 * 1024);
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 64) { controller.close(); return; }
        pulls += 1;
        controller.enqueue(new TextEncoder().encode(chunk));
      },
      cancel() { cancelled = true; },
    });
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const provider = new GoogleProvider();
    const gen = provider.streamChatCompletion('test-key', MESSAGES, 'gemini-2.5-pro');

    await expect(gen.next()).rejects.toThrow('Oversized Google stream frame');
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(20);
  });

  it('throws on a single oversized data line that ends with a newline', async () => {
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${'x'.repeat(2_000_001)}\n`));
        controller.close();
      },
    });
    vi.spyOn(global, 'fetch').mockResolvedValueOnce(
      new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    );
    const provider = new GoogleProvider();
    const gen = provider.streamChatCompletion('test-key', MESSAGES, 'gemini-2.5-pro');

    await expect(gen.next()).rejects.toThrow('Oversized Google stream frame');
  });
});
