import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import {
  proxyFetch,
  applyProxyUrl,
  applyProxyMode,
  applyProxyEnabled,
  applyProxyBypass,
} from '../../lib/proxy.js';

// #132: the custom-provider SSRF guard used to resolve DNS in
// assessProviderUrl and then let fetch() resolve it AGAIN at connect time.
// A hostile authoritative server could answer the first lookup with an
// allowed address and the second with cloud metadata / link-local. The fix
// pins the assessed addresses into a per-request undici Agent's lookup.

const PROXY_ENV_VARS = [
  'PROXY_URL',
  'PROXY_MODE',
  'ALL_PROXY',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'NO_PROXY',
  'PROXY_REQUIRED_PLATFORMS',
  'LIBREPOOL_PROXY_LOCAL_DESTINATIONS',
  'LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS',
];

function clearEnv(): void {
  for (const name of PROXY_ENV_VARS) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
}

async function listen(server: http.Server | https.Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return (server.address() as { port: number }).port;
}

async function close(server: http.Server | https.Server): Promise<void> {
  await new Promise<void>(resolve => server.close(() => resolve()));
}

beforeEach(() => {
  clearEnv();
  applyProxyEnabled(true);
  applyProxyBypass('');
  applyProxyUrl('');
  applyProxyMode('forward');
});

afterEach(() => {
  vi.restoreAllMocks();
  clearEnv();
});

describe('custom-provider DNS pinning (#132)', () => {
  it('connects to the assessed address without a second DNS lookup that could rebind to metadata', async () => {
    let lookups = 0;
    const lookup = vi.spyOn(dns.promises, 'lookup').mockImplementation(async () => {
      lookups++;
      // First (assessed) lookup is allowed loopback; a re-resolution at
      // connect time would receive a blocked metadata address.
      const address = lookups === 1 ? '127.0.0.1' : '169.254.169.254';
      return [{ address, family: 4 }] as never;
    });
    const server = http.createServer((_req, res) => res.end('pinned-ok'));
    const port = await listen(server);
    try {
      const res = await proxyFetch(`http://rebind.test:${port}/v1`, undefined, 'custom');
      expect(await res.text()).toBe('pinned-ok');
      expect(lookup).toHaveBeenCalledTimes(1);
    } finally {
      await close(server);
    }
  });

  it('fails closed when the assessed set mixes an allowed public address with metadata', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([
      { address: '93.184.216.34', family: 4 },
      { address: '169.254.169.254', family: 4 },
    ] as never);
    const fetchSpy = vi.spyOn(global, 'fetch');

    await expect(proxyFetch('http://mixed.test/v1', undefined, 'custom')).rejects.toThrow(/metadata/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('falls back to npm-undici fetch when global fetch rejects the pinned Agent across undici majors', async () => {
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    const server = http.createServer((_req, res) => res.end('fallback-ok'));
    const port = await listen(server);
    const mismatch = Object.assign(new TypeError('fetch failed'), {
      cause: Object.assign(new Error('invalid onError method'), { name: 'InvalidArgumentError' }),
    });
    const fetchSpy = vi.spyOn(global, 'fetch').mockRejectedValueOnce(mismatch);
    try {
      const res = await proxyFetch(`http://rebind.test:${port}/v1`, undefined, 'custom');
      expect(await res.text()).toBe('fallback-ok');
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      await close(server);
    }
  });

  it('keeps plain localhost custom providers connecting to a local stub server', async () => {
    const lookup = vi.spyOn(dns.promises, 'lookup').mockRejectedValue(new Error('must not resolve localhost'));
    const server = http.createServer((_req, res) => res.end('local-ok'));
    const port = await listen(server);
    try {
      const res = await proxyFetch(`http://localhost:${port}/v1`, undefined, 'custom');
      expect(await res.text()).toBe('local-ok');
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      await close(server);
    }
  });

  const tlsApi = tls as unknown as {
    getCACertificates?: (type: string) => string[];
    setDefaultCACertificates?: (certs: string[]) => void;
  };
  const canTrustTestCa = typeof tlsApi.getCACertificates === 'function'
    && typeof tlsApi.setDefaultCACertificates === 'function';

  it.skipIf(!canTrustTestCa)('preserves TLS SNI and hostname certificate verification when pinned', async () => {
    const cert = readFileSync(new URL('../fixtures/pin-test-cert.pem', import.meta.url), 'utf8');
    const key = readFileSync(new URL('../fixtures/pin-test-key.pem', import.meta.url), 'utf8');
    const previous = tlsApi.getCACertificates!('default');
    tlsApi.setDefaultCACertificates!([...previous, cert]);
    vi.spyOn(dns.promises, 'lookup').mockResolvedValue([{ address: '127.0.0.1', family: 4 }] as never);
    const server = https.createServer({ cert, key }, (req, res) => {
      res.end(req.socket.servername ?? '');
    });
    const port = await listen(server);
    try {
      const res = await proxyFetch(`https://pin.test:${port}/v1`, undefined, 'custom');
      expect(await res.text()).toBe('pin.test');

      // The certificate is valid for pin.test only. Pinning connects to
      // 127.0.0.1, but verification must still run against the URL hostname.
      await expect(proxyFetch(`https://wrong-host.test:${port}/v1`, undefined, 'custom'))
        .rejects.toThrow(/ERR_TLS_CERT_ALTNAME_INVALID|Hostname\/IP does not match/i);
    } finally {
      await close(server);
      tlsApi.setDefaultCACertificates!(previous);
    }
  });
});
