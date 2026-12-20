import { describe, it, expect, afterEach, vi } from 'vitest';
import { classifyIp, assessProviderUrl, assertProviderUrlAllowed, isLoopbackOrPrivateUrl, isLoopbackOrPrivateHostname } from '../../lib/url-guard.js';

// SSRF guard for user-supplied custom-provider base URLs (#440). Metadata and
// link-local targets must never be reachable; loopback/private stay allowed by
// default (local Ollama / LM Studio is the app's primary documented use case)
// and flip to blocked under LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS.

afterEach(() => {
  delete process.env.LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS;
});

describe('classifyIp', () => {
  it('classifies cloud metadata addresses', () => {
    expect(classifyIp('169.254.169.254')).toBe('metadata');
    expect(classifyIp('100.100.100.200')).toBe('metadata'); // Alibaba IMDS
    expect(classifyIp('fd00:ec2::254')).toBe('metadata'); // AWS IMDS IPv6
  });

  it('classifies link-local ranges', () => {
    expect(classifyIp('169.254.0.1')).toBe('link-local');
    expect(classifyIp('fe80::1')).toBe('link-local');
  });

  it('classifies loopback', () => {
    expect(classifyIp('127.0.0.1')).toBe('loopback');
    expect(classifyIp('127.8.8.8')).toBe('loopback');
    expect(classifyIp('::1')).toBe('loopback');
    expect(classifyIp('0.0.0.0')).toBe('loopback');
  });

  it('classifies private ranges', () => {
    expect(classifyIp('10.13.13.1')).toBe('private');
    expect(classifyIp('172.16.0.1')).toBe('private');
    expect(classifyIp('172.31.255.255')).toBe('private');
    expect(classifyIp('192.168.1.20')).toBe('private');
    expect(classifyIp('100.64.0.1')).toBe('private'); // CGNAT
    expect(classifyIp('fc00::1')).toBe('private'); // ULA
    expect(classifyIp('fd12:3456::1')).toBe('private');
  });

  it('classifies public addresses and IPv4-mapped IPv6', () => {
    expect(classifyIp('8.8.8.8')).toBe('public');
    expect(classifyIp('172.32.0.1')).toBe('public'); // just past 172.16/12
    expect(classifyIp('2606:4700::1111')).toBe('public');
    expect(classifyIp('::ffff:169.254.169.254')).toBe('metadata'); // mapped
    expect(classifyIp('::ffff:8.8.8.8')).toBe('public');
  });

  it('classifies IPv4-mapped IPv6 in hex form (what the WHATWG URL parser emits)', () => {
    // new URL('http://[::ffff:169.254.169.254]/').hostname === '[::ffff:a9fe:a9fe]'
    // — the dotted form never reaches classifyIp from a URL, only this one.
    expect(classifyIp('::ffff:a9fe:a9fe')).toBe('metadata'); // 169.254.169.254
    expect(classifyIp('::ffff:7f00:1')).toBe('loopback'); // 127.0.0.1
    expect(classifyIp('::ffff:a00:1')).toBe('private'); // 10.0.0.1
    expect(classifyIp('::ffff:808:808')).toBe('public'); // 8.8.8.8
    expect(classifyIp('0:0:0:0:0:ffff:a9fe:a9fe')).toBe('metadata'); // uncompressed
  });

  it('classifies NAT64, IPv4-compatible, and alternate-spelling metadata addresses', () => {
    expect(classifyIp('64:ff9b::a9fe:a9fe')).toBe('metadata'); // NAT64 → 169.254.169.254
    expect(classifyIp('64:ff9b::808:808')).toBe('public'); // NAT64 → 8.8.8.8
    expect(classifyIp('64:ff9b:1::a9fe:a9fe')).toBe('metadata'); // NAT64 local-use prefix → 169.254.169.254
    expect(classifyIp('64:ff9b:1::808:808')).toBe('public'); // NAT64 local-use prefix → 8.8.8.8
    expect(classifyIp('::a9fe:a9fe')).toBe('metadata'); // deprecated v4-compatible form
    expect(classifyIp('192.0.0.192')).toBe('metadata'); // Oracle Cloud legacy IMDS
    expect(classifyIp('fd00:0ec2:0:0:0:0:0:0254')).toBe('metadata'); // AWS IMDS, uncompressed
  });
});

describe('IANA special-purpose and translation ranges (#278)', () => {
  it.each([
    ['198.18.0.1', 'benchmark'],
    ['198.19.255.255', 'benchmark'],
    ['192.0.2.1', 'TEST-NET-1'],
    ['198.51.100.1', 'TEST-NET-2'],
    ['203.0.113.1', 'TEST-NET-3'],
    ['224.0.0.1', 'multicast'],
    ['239.255.255.255', 'multicast'],
    ['240.0.0.1', 'reserved'],
    ['255.255.255.255', 'limited broadcast'],
  ])('always blocks IPv4 special-purpose address %s (%s)', async (ip) => {
    expect(classifyIp(ip)).toBe('reserved');
    expect((await assessProviderUrl(`http://${ip}/v1`)).allowed).toBe(false);
    expect((await assessProviderUrl('http://innocent.example/v1', { resolve: async () => [ip] })).allowed).toBe(false);
  });

  it.each(['198.17.255.255', '198.20.0.0', '223.255.255.255', '203.0.114.1', '8.8.8.8'])(
    'keeps neighboring public IPv4 address %s public',
    async ip => {
      expect(classifyIp(ip)).toBe('public');
      expect((await assessProviderUrl(`http://${ip}/v1`)).allowed).toBe(true);
    },
  );

  const translatedMetadata = [
    '::ffff:0:a9fe:a9fe',
    '0:0:0:0:ffff:0:a9fe:a9fe',
    '0000:0000:0000:0000:ffff:0000:a9fe:a9fe',
  ];
  const sixToFourMetadata = [
    '2002:a9fe:a9fe::1',
    '2002:a9fe:a9fe:0:0:0:0:1',
    '2002:a9fe:a9fe:0000:0000:0000:0000:0001',
  ];
  const teredo = [
    '2001::1',
    '2001:0:a9fe:a9fe::1',
    '2001:0000:a9fe:a9fe:0000:0000:0000:0001',
    '2001:0000:0000:0000:0000:0000:0000:0001',
  ];
  const siteLocal = [
    'fec0::1',
    'fec0:0:0:0:0:0:0:1',
    'fec0:0000:0000:0000:0000:0000:0000:0001',
  ];

  it.each(translatedMetadata)('unwraps IPv4-translated metadata spelling %s', async ip => {
    expect(classifyIp(ip)).toBe('metadata');
    expect((await assessProviderUrl(`http://[${ip}]/v1`)).allowed).toBe(false);
    expect((await assessProviderUrl('http://innocent.example/v1', { resolve: async () => [ip] })).allowed).toBe(false);
  });

  it.each(sixToFourMetadata)('unwraps 6to4 metadata spelling %s', async ip => {
    expect(classifyIp(ip)).toBe('metadata');
    expect((await assessProviderUrl(`http://[${ip}]/v1`)).allowed).toBe(false);
    expect((await assessProviderUrl('http://innocent.example/v1', { resolve: async () => [ip] })).allowed).toBe(false);
  });

  it.each(teredo)('never treats Teredo address %s as public', async ip => {
    expect(classifyIp(ip)).toBe('reserved');
    expect((await assessProviderUrl(`http://[${ip}]/v1`)).allowed).toBe(false);
  });

  it.each(siteLocal)('classifies deprecated site-local %s as private', async ip => {
    expect(classifyIp(ip)).toBe('private');
    expect((await assessProviderUrl(`http://[${ip}]/v1`, { blockPrivate: true })).allowed).toBe(false);
    expect((await assessProviderUrl(`http://[${ip}]/v1`, { blockPrivate: false })).allowed).toBe(true);
  });

  it('keeps public IPv4-translated and 6to4 embedded addresses public', async () => {
    expect(classifyIp('::ffff:0:808:808')).toBe('public');
    expect(classifyIp('2002:808:808::1')).toBe('public');
    expect((await assessProviderUrl('http://[::ffff:0:808:808]/v1')).allowed).toBe(true);
    expect((await assessProviderUrl('http://[2002:808:808::1]/v1')).allowed).toBe(true);
  });
});

describe('assessProviderUrl', () => {
  it('always blocks cloud metadata targets', async () => {
    const aws = await assessProviderUrl('http://169.254.169.254/latest/meta-data/');
    expect(aws.allowed).toBe(false);
    expect(aws.reason).toMatch(/metadata/);

    const gcp = await assessProviderUrl('http://metadata.google.internal/computeMetadata/v1/');
    expect(gcp.allowed).toBe(false);
    expect(gcp.reason).toMatch(/metadata/);
  });

  it('blocks metadata hostnames written with a trailing dot, even when DNS fails', async () => {
    const dnsDown = async (): Promise<string[]> => {
      throw new Error('lookup failed');
    };
    for (const host of ['metadata.google.internal.', 'metadata.goog.']) {
      const verdict = await assessProviderUrl(`http://${host}/computeMetadata/v1/`, { resolve: dnsDown });
      expect(verdict.allowed, host).toBe(false);
      expect(verdict.reason, host).toMatch(/metadata/);
    }
  });

  it('blocks the NAT64 local-use metadata literal end to end', async () => {
    const verdict = await assessProviderUrl('http://[64:ff9b:1::a9fe:a9fe]/latest/meta-data/');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/metadata/);
  });

  it('blocks decimal-encoded metadata IPs (URL canonicalisation)', async () => {
    // 2852039166 === 169.254.169.254 — WHATWG URL normalises integer hosts.
    const verdict = await assessProviderUrl('http://2852039166/latest/meta-data/');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/metadata/);
  });

  it('blocks bracketed IPv4-mapped metadata literals end to end', async () => {
    // The parser rewrites this hostname to the hex form ::ffff:a9fe:a9fe.
    const verdict = await assessProviderUrl('http://[::ffff:169.254.169.254]/latest/meta-data/');
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/metadata/);
  });

  it('blocks hostnames that resolve to metadata or link-local addresses', async () => {
    const verdict = await assessProviderUrl('http://innocent.example.com/v1', {
      resolve: async () => ['169.254.169.254'],
    });
    expect(verdict.allowed).toBe(false);

    const linkLocal = await assessProviderUrl('http://innocent.example.com/v1', {
      resolve: async () => ['1.2.3.4', 'fe80::1'],
    });
    expect(linkLocal.allowed).toBe(false);
  });

  it('allows loopback and private LAN targets by default (local Ollama)', async () => {
    expect((await assessProviderUrl('http://localhost:11434/v1', { resolve: async () => ['127.0.0.1'] })).allowed).toBe(true);
    expect((await assessProviderUrl('http://127.0.0.1:8080/v1')).allowed).toBe(true);
    expect((await assessProviderUrl('http://192.168.1.20:11434/v1')).allowed).toBe(true);
  });

  it('blocks loopback and private targets under LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS', async () => {
    process.env.LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS = 'true';
    expect((await assessProviderUrl('http://127.0.0.1:8080/v1')).allowed).toBe(false);
    expect((await assessProviderUrl('http://192.168.1.20:11434/v1')).allowed).toBe(false);
    expect((await assessProviderUrl('http://10.0.0.5:3000/v1')).allowed).toBe(false);
    // Metadata stays blocked, public stays allowed.
    expect((await assessProviderUrl('http://169.254.169.254/')).allowed).toBe(false);
    const pub = await assessProviderUrl('https://api.example.com/v1', { resolve: async () => ['93.184.216.34'] });
    expect(pub.allowed).toBe(true);
  });

  it('allows public URLs', async () => {
    const verdict = await assessProviderUrl('https://api.example.com/v1', {
      resolve: async () => ['93.184.216.34'],
    });
    expect(verdict.allowed).toBe(true);
  });

  it('rejects non-http(s) protocols and malformed URLs', async () => {
    expect((await assessProviderUrl('ftp://example.com/v1')).allowed).toBe(false);
    expect((await assessProviderUrl('file:///etc/passwd')).allowed).toBe(false);
    expect((await assessProviderUrl('not a url')).allowed).toBe(false);
  });

  it('lets an unresolvable hostname be saved when the caller opts in (offline LAN box)', async () => {
    const verdict = await assessProviderUrl('http://my-offline-box.lan:11434/v1', {
      resolve: async () => { throw new Error('ENOTFOUND'); },
      allowUnresolved: true,
    });
    expect(verdict.allowed).toBe(true);
  });

  // #1875: the request-time check used to fail open, so a lookup failure let
  // fetch() resolve the name itself with nothing classified.
  it('blocks an unresolvable hostname by default (request time)', async () => {
    const verdict = await assessProviderUrl('http://my-offline-box.lan:11434/v1', {
      resolve: async () => { throw new Error('ENOTFOUND'); },
    });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toMatch(/could not resolve/);
  });

  it('blocks a hostname whose lookup returns no addresses by default', async () => {
    const verdict = await assessProviderUrl('http://empty.example/v1', { resolve: async () => [] });
    expect(verdict.allowed).toBe(false);
    const saved = await assessProviderUrl('http://empty.example/v1', { resolve: async () => [], allowUnresolved: true });
    expect(saved.allowed).toBe(true);
  });

  it('still blocks a metadata address on the save path even with allowUnresolved', async () => {
    const verdict = await assessProviderUrl('http://evil.example/v1', {
      resolve: async () => ['169.254.169.254'],
      allowUnresolved: true,
    });
    expect(verdict.allowed).toBe(false);
  });

  it('treats *.localhost as loopback without asking DNS (RFC 6761)', async () => {
    const resolve = vi.fn(async () => { throw new Error('ENOTFOUND'); });
    expect(await assessProviderUrl('http://ollama.localhost:11434/v1', { resolve })).toEqual({ allowed: true });
    expect(await assessProviderUrl('http://localhost.:11434/v1', { resolve })).toEqual({ allowed: true });
    expect(resolve).not.toHaveBeenCalled();
    const blocked = await assessProviderUrl('http://ollama.localhost/v1', { resolve, blockPrivate: true });
    expect(blocked.allowed).toBe(false);
  });

  it('assertProviderUrlAllowed throws for a name that cannot resolve', async () => {
    // .invalid is reserved (RFC 6761) and never resolves.
    await expect(assertProviderUrlAllowed('http://nothing-here.invalid/v1')).rejects.toThrow(/could not resolve/);
  });
});

describe('isLoopbackOrPrivateUrl (#592 local-endpoint cooldown exemption)', () => {
  it('true for loopback and localhost forms', () => {
    expect(isLoopbackOrPrivateUrl('http://127.0.0.1:11434/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://localhost:11434/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://ollama.localhost/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://[::1]:8080/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://0.0.0.0:8080/v1')).toBe(true);
  });

  it('true for RFC1918 / ULA literal addresses', () => {
    expect(isLoopbackOrPrivateUrl('http://192.168.1.50:8080/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://10.0.0.7:11434/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://172.16.4.2:5000/v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://[fd12:3456::1]:8080/v1')).toBe(true);
  });

  it('false for public addresses and hostnames (no DNS — pragmatically non-local)', () => {
    expect(isLoopbackOrPrivateUrl('http://203.0.113.10/v1')).toBe(false);
    expect(isLoopbackOrPrivateUrl('https://api.example.com/v1')).toBe(false);
    expect(isLoopbackOrPrivateUrl('http://my-lan-box.local:11434/v1')).toBe(false); // mDNS: undecidable without DNS
    expect(isLoopbackOrPrivateUrl('https://ollama.com/v1')).toBe(false); // Ollama CLOUD stays protected
  });

  it('false for null/empty/garbage input', () => {
    expect(isLoopbackOrPrivateUrl(null)).toBe(false);
    expect(isLoopbackOrPrivateUrl(undefined)).toBe(false);
    expect(isLoopbackOrPrivateUrl('')).toBe(false);
    expect(isLoopbackOrPrivateUrl('not a url')).toBe(false);
  });

  // The FQDN spelling resolves exactly like the bare name, so it must not slip
  // through as "some public host" (#951 — it would then get proxied).
  it('true for the trailing-dot FQDN spelling of localhost', () => {
    expect(isLoopbackOrPrivateUrl('http://localhost./v1')).toBe(true);
    expect(isLoopbackOrPrivateUrl('http://ollama.localhost./v1')).toBe(true);
  });
});

describe('isLoopbackOrPrivateHostname (hostname half, used by the proxy router)', () => {
  it('matches the same classes as the URL form', () => {
    expect(isLoopbackOrPrivateHostname('127.0.0.2')).toBe(true);
    expect(isLoopbackOrPrivateHostname('0.0.0.0')).toBe(true);
    expect(isLoopbackOrPrivateHostname('[::1]')).toBe(true);
    expect(isLoopbackOrPrivateHostname('::1')).toBe(true);
    expect(isLoopbackOrPrivateHostname('LocalHost')).toBe(true);
    expect(isLoopbackOrPrivateHostname('localhost.')).toBe(true);
    expect(isLoopbackOrPrivateHostname('ollama.localhost')).toBe(true);
    expect(isLoopbackOrPrivateHostname('192.168.1.20')).toBe(true);
    expect(isLoopbackOrPrivateHostname('10.0.0.5')).toBe(true);
    expect(isLoopbackOrPrivateHostname('[fd12:3456::1]')).toBe(true);
  });

  it('false for public hosts and names it cannot decide without DNS', () => {
    expect(isLoopbackOrPrivateHostname('api.openai.com')).toBe(false);
    expect(isLoopbackOrPrivateHostname('203.0.113.10')).toBe(false);
    expect(isLoopbackOrPrivateHostname('notlocalhost')).toBe(false);
    expect(isLoopbackOrPrivateHostname('my-lan-box.local')).toBe(false);
    expect(isLoopbackOrPrivateHostname('')).toBe(false);
  });
});

describe('*.localhost classification is by exact label, never by substring', () => {
  const metadataResolve = () => vi.fn(async () => ['169.254.169.254']);

  for (const url of [
    'http://localhost.evil.com/v1',
    'http://localhost.evil.com./v1',
    'http://xlocalhost/v1',
    'http://evil-localhost.com/v1',
    'http://localhost..:8080/v1',
    'http://b.localhost@evil.com/v1',
    'http://evil.com\\@x.localhost/v1',
    'http://evil.com#.localhost',
    'http://evil.com/.localhost',
    'http://evil.com?.localhost',
  ]) {
    it(`asks DNS (and blocks metadata) for ${url}`, async () => {
      const resolve = metadataResolve();
      const verdict = await assessProviderUrl(url, { resolve });
      expect(resolve).toHaveBeenCalled();
      expect(verdict.allowed).toBe(false);
    });
  }

  for (const url of [
    'http://evil.localhost./v1',
    'http://EVIL.LocalHost:8080/v1',
    'http://x.ｌｏｃａｌｈｏｓｔ/v1',
    'http://x.localhost%2e/v1',
    'http://a@b.localhost:9/v1',
    'http://a:pw@b.localhost/v1',
    'https://deep.sub.localhost/v1',
    'http://LOCALHOST./v1',
  ]) {
    it(`classifies ${url} as loopback without DNS, and blockPrivate blocks it`, async () => {
      const resolve = metadataResolve();
      expect(await assessProviderUrl(url, { resolve })).toEqual({ allowed: true });
      expect(resolve).not.toHaveBeenCalled();
      const blocked = await assessProviderUrl(url, { resolve, blockPrivate: true });
      expect(blocked.allowed).toBe(false);
      expect(blocked.reason).toMatch(/private address \(127\.0\.0\.1\)/);
    });
  }

  it('the env flag blocks *.localhost through assertProviderUrlAllowed', async () => {
    process.env.LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS = 'true';
    try {
      await expect(assertProviderUrlAllowed('http://ollama.localhost:11434/v1')).rejects.toThrow(/LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS/);
      await expect(assertProviderUrlAllowed('http://localhost:11434/v1')).rejects.toThrow(/LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS/);
    } finally {
      delete process.env.LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS;
    }
  });

  it('IPv6 loopback/mapped literals stay classified by address', async () => {
    for (const url of ['http://[::1]/v1', 'http://[::ffff:127.0.0.1]/v1', 'http://[0:0:0:0:0:0:0:1]/v1']) {
      expect((await assessProviderUrl(url, { blockPrivate: true })).allowed, url).toBe(false);
      expect((await assessProviderUrl(url, { blockPrivate: false })).allowed, url).toBe(true);
    }
    expect((await assessProviderUrl('http://[::ffff:169.254.169.254]/v1')).allowed).toBe(false);
  });
});
