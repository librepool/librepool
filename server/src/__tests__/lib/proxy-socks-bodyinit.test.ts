import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import http from 'node:http';
import net from 'node:net';
import {
  applyProxyBypass,
  applyProxyEnabled,
  applyProxyMode,
  applyProxyUrl,
  flushProxyCache,
  proxyFetch,
  withKeyProxy,
} from '../../lib/proxy.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

const PROXY_ENV_VARS = [
  'PROXY_URL', 'PROXY_MODE', 'ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'PROXY_REQUIRED_PLATFORMS', 'LIBREPOOL_PROXY_LOCAL_DESTINATIONS',
];

function clearProxyEnv(): void {
  for (const name of PROXY_ENV_VARS) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
}

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

interface Origin {
  port: number;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

function trackServer(server: net.Server, sockets: Set<net.Socket>): () => Promise<void> {
  const close = () => new Promise<void>(resolve => {
    for (const socket of sockets) socket.destroy();
    server.close(() => resolve());
  });
  cleanups.push(close);
  return close;
}

async function startOrigin(): Promise<Origin> {
  const requests: CapturedRequest[] = [];
  const sockets = new Set<net.Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      requests.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/plain');
      res.end('accepted');
    });
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    port: (server.address() as { port: number }).port,
    requests,
    close: trackServer(server, sockets),
  };
}

/**
 * Minimal local SOCKS5 CONNECT proxy. It accepts username/password-free
 * no-auth and connects the destination port to the local test origin, so a
 * URL hostname like `origin.test` is never resolved by the OS and proves the
 * SOCKS hostname path was used.
 */
async function startSocksProxy(originPort: number): Promise<{ port: number; destinations: string[]; close: () => Promise<void> }> {
  const destinations: string[] = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer(client => {
    sockets.add(client);
    client.on('close', () => sockets.delete(client));
    let buffer = Buffer.alloc(0);
    let state: 'greeting' | 'request' | 'piping' = 'greeting';
    const onData = (chunk: Buffer) => {
      if (state === 'piping') return;
      buffer = Buffer.concat([buffer, chunk]);
      if (state === 'greeting') {
        if (buffer.length < 2) return;
        const nmethods = buffer[1];
        if (buffer.length < 2 + nmethods) return;
        buffer = buffer.subarray(2 + nmethods);
        client.write(Buffer.from([0x05, 0x00]));
        state = 'request';
      }
      if (state === 'request') {
        if (buffer.length < 5) return;
        const atyp = buffer[3];
        let hostLen: number;
        let addrStart: number;
        if (atyp === 0x01) {
          hostLen = 4;
          addrStart = 4;
        } else if (atyp === 0x03) {
          if (buffer.length < 5) return;
          hostLen = buffer[4];
          addrStart = 5;
        } else if (atyp === 0x04) {
          hostLen = 16;
          addrStart = 4;
        } else {
          client.destroy();
          return;
        }
        const addrEnd = addrStart + hostLen;
        if (buffer.length < addrEnd + 2) return;
        const host = atyp === 0x03
          ? buffer.subarray(addrStart, addrEnd).toString('utf8')
          : atyp === 0x01
            ? Array.from(buffer.subarray(addrStart, addrEnd)).join('.')
            : 'ipv6';
        const requestedPort = buffer.readUInt16BE(addrEnd);
        destinations.push(`${host}:${requestedPort}`);
        const leftover = buffer.subarray(addrEnd + 2);
        buffer = Buffer.alloc(0);
        const upstream = net.connect(originPort, '127.0.0.1', () => {
          client.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, originPort >> 8, originPort & 0xff]));
          state = 'piping';
          client.off('data', onData);
          if (leftover.length) upstream.write(leftover);
          client.pipe(upstream);
          upstream.pipe(client);
        });
        sockets.add(upstream);
        upstream.on('close', () => sockets.delete(upstream));
        upstream.on('error', () => client.destroy());
        client.on('error', () => upstream.destroy());
      }
    };
    client.on('data', onData);
    client.on('error', () => client.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return {
    port: (server.address() as { port: number }).port,
    destinations,
    close: trackServer(server, sockets),
  };
}

beforeEach(() => {
  clearProxyEnv();
  applyProxyEnabled(true);
  applyProxyBypass('');
  applyProxyUrl('');
  applyProxyMode('forward');
  flushProxyCache();
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
  clearProxyEnv();
  applyProxyUrl('');
  flushProxyCache();
});

describe('socksFetch BodyInit and Headers handling (#164)', () => {
  it('serializes a multipart FormData upload with a matching boundary', async () => {
    const origin = await startOrigin();
    const socks = await startSocksProxy(origin.port);
    const form = new FormData();
    form.append('note', 'hello from socks');
    form.append('file', new Blob(['file-contents'], { type: 'text/plain' }), 'sample.txt');

    const response = await withKeyProxy(
      `socks5://127.0.0.1:${socks.port}`,
      () => proxyFetch(`http://origin.test:${origin.port}/upload`, {
        method: 'POST',
        body: form,
      }, 'sttai', 'transcription'),
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('accepted');
    expect(socks.destinations).toEqual([`origin.test:${origin.port}`]);

    const seen = origin.requests[0];
    expect(seen.method).toBe('POST');
    expect(seen.url).toBe('/upload');
    const contentType = seen.headers['content-type'] ?? '';
    const match = /^multipart\/form-data; boundary=(.+)$/.exec(contentType);
    expect(match).not.toBeNull();
    const boundary = match![1];
    const bodyText = seen.body.toString('utf8');
    expect(bodyText).toContain(`--${boundary}`);
    expect(bodyText).toContain('name="note"');
    expect(bodyText).toContain('hello from socks');
    expect(bodyText).toContain('filename="sample.txt"');
    expect(bodyText).toContain('file-contents');
    expect(bodyText).toContain(`--${boundary}--`);
  });

  it('sends every header from a Headers instance, including Authorization', async () => {
    const origin = await startOrigin();
    const socks = await startSocksProxy(origin.port);
    const headers = new Headers({
      Authorization: 'Bearer test-token',
      'X-Trace': 'trace-123',
      'Content-Type': 'application/json',
    });

    const response = await withKeyProxy(
      `socks5://127.0.0.1:${socks.port}`,
      () => proxyFetch(`http://origin.test:${origin.port}/headers`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ok: true }),
      }, 'hfspaces'),
    );

    expect(response.status).toBe(200);
    const seen = origin.requests[0];
    expect(seen.headers.authorization).toBe('Bearer test-token');
    expect(seen.headers['x-trace']).toBe('trace-123');
    expect(seen.headers['content-type']).toBe('application/json');
    expect(seen.body.toString('utf8')).toBe('{"ok":true}');
  });

  it('serializes URLSearchParams and adds the form content type when absent', async () => {
    const origin = await startOrigin();
    const socks = await startSocksProxy(origin.port);
    const body = new URLSearchParams({ grant_type: 'client_credentials', scope: 'a b' });

    const response = await withKeyProxy(
      `socks5://127.0.0.1:${socks.port}`,
      () => proxyFetch(`http://origin.test:${origin.port}/token`, {
        method: 'POST',
        body,
      }, 'sttai', 'transcription'),
    );

    expect(response.status).toBe(200);
    const seen = origin.requests[0];
    expect(seen.headers['content-type']).toBe('application/x-www-form-urlencoded;charset=UTF-8');
    expect(seen.body.toString('utf8')).toBe('grant_type=client_credentials&scope=a+b');
  });

  it('rejects an unsupported streaming body with a typed error before opening the request', async () => {
    const origin = await startOrigin();
    const socks = await startSocksProxy(origin.port);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('streamed'));
        controller.close();
      },
    });

    const rejection = await withKeyProxy(
      `socks5://127.0.0.1:${socks.port}`,
      () => proxyFetch(`http://origin.test:${origin.port}/stream`, {
        method: 'POST',
        body: stream,
      }, 'sttai', 'transcription'),
    ).then(() => null, (err: unknown) => err as Error & { code?: string });

    expect(rejection).not.toBeNull();
    expect(rejection!.code).toBe('SOCKS_UNSUPPORTED_BODY');
    expect(origin.requests).toHaveLength(0);
  });
});
