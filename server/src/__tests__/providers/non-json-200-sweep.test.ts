import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@librepool/shared/types.js';
import { AclideProvider } from '../../providers/aclide.js';
import { CloudflareProvider } from '../../providers/cloudflare.js';
import { HFSpacesProvider } from '../../providers/hfspaces.js';
import { VarosityProvider } from '../../providers/varosity.js';
import { isRetryableError } from '../../lib/error-classify.js';

const messages: ChatMessage[] = [{ role: 'user', content: 'Say OK' }];
const model = 'z-ai/glm-4.7-flashx';

const badBodies = [
  ['HTML', '<!DOCTYPE html><html><body>gateway error</body></html>', 'text/html'],
  ['truncated JSON', '{"id":"x","data":[', 'application/json'],
] as const;

function abortingResponse(): Response {
  const abortError = new DOMException('The operation was aborted.', 'AbortError');
  return new Response(new ReadableStream<Uint8Array>({
    start(controller) { controller.error(abortError); },
  }), { status: 200 });
}

type Call = {
  name: string;
  label: string;
  run: () => Promise<unknown>;
};

const calls: Call[] = [
  {
    name: 'ACLIDE',
    label: 'AclideProvider.chatCompletion',
    run: () => new AclideProvider().chatCompletion('k', messages, model),
  },
  {
    name: 'ACLIDE',
    label: 'AclideProvider.validateKey',
    run: () => new AclideProvider().validateKey('k'),
  },
  {
    name: 'Hugging Face Spaces',
    label: 'HFSpacesProvider.validateKey',
    run: () => new HFSpacesProvider().validateKey('hf-token'),
  },
  {
    name: 'Varosity',
    label: 'VarosityProvider.validateKey',
    run: () => new VarosityProvider().validateKey('test-key'),
  },
  {
    name: 'Cloudflare',
    label: 'CloudflareProvider.validateKey',
    run: () => new CloudflareProvider().validateKey('acc123:tok'),
  },
];

describe('remaining non-JSON 200 bodies in providers (#85)', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  for (const call of calls) {
    it.each(badBodies)(`${call.label} classifies 200 %s as a retryable 502 naming the platform`, async (_kind, body, contentType) => {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(body, {
        status: 200,
        headers: { 'content-type': contentType },
      })));

      const err = await call.run().catch(e => e);
      expect(err).not.toBeInstanceOf(SyntaxError);
      expect(err).toMatchObject({ status: 502 });
      expect((err as Error).message).toContain(call.name);
      expect((err as Error).message).toMatch(/non-JSON/i);
      expect((err as Error).message).not.toMatch(/Unexpected token|Unexpected end of JSON|JSON at position/);
      expect(isRetryableError(err)).toBe(true);
    });
  }

  it.each([
    ['ACLIDE', () => new AclideProvider().chatCompletion('k', messages, model)],
    ['Hugging Face Spaces', () => new HFSpacesProvider().validateKey('hf-token')],
    ['Varosity', () => new VarosityProvider().validateKey('test-key')],
    ['Cloudflare', () => new CloudflareProvider().validateKey('acc123:tok')],
  ])('%s leaves an aborted 200 body read classified as the abort error', async (_name, run) => {
    vi.stubGlobal('fetch', vi.fn(async () => abortingResponse()));
    const err = await run().catch(e => e);
    expect(err).toMatchObject({ name: 'AbortError' });
    expect((err as Error).message).toMatch(/aborted/i);
    expect((err as Error).message).not.toMatch(/non-JSON/);
  });
});
