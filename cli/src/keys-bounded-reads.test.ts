import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from './index.js';

const token = 'dashboard-session==';

beforeEach(() => {
  vi.stubEnv('LIBREPOOL_DASHBOARD_TOKEN', token);
  vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe('keys command bounded gateway reads (#131)', () => {
  it('rejects an oversized gateway response without draining it', async () => {
    const encoder = new TextEncoder();
    let pulled = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('[{"id":1,"platform":"groq","padding":"'));
      },
      pull(controller) {
        if (pulled >= 12) {
          controller.enqueue(encoder.encode('"}]'));
          controller.close();
          return;
        }
        pulled += 1;
        controller.enqueue(encoder.encode('a'.repeat(1024 * 1024)));
      },
      cancel() { cancelled = true; },
    });
    const oversized = new Response(body, {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
    vi.stubGlobal('fetch', vi.fn(async (input: string) => {
      const path = new URL(input).pathname;
      if (path === '/api/keys') return oversized;
      return Response.json([]);
    }));

    await expect(main(['keys', 'list'])).rejects.toThrow('The gateway returned an invalid JSON response');

    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(12);
  });
});
