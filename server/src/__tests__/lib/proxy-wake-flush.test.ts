import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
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
  withModelEgress,
} from '../../lib/proxy.js';

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  execFileSync: () => '',
}));

const PROXY_ENV_VARS = [
  'PROXY_URL', 'PROXY_MODE', 'ALL_PROXY', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
  'PROXY_REQUIRED_PLATFORMS', 'LIBREPOOL_PROXY_LOCAL_DESTINATIONS', 'LIBREPOOL_BLOCK_PRIVATE_PROVIDER_URLS',
];

function clearProxyEnv(): void {
  for (const name of PROXY_ENV_VARS) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
}

interface TestServer {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

async function listen(server: http.Server, hits: Set<net.Socket>): Promise<TestServer> {
  server.on('connection', (socket: net.Socket) => {
    hits.add(socket);
    socket.on('close', () => hits.delete(socket));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const port = (server.address() as { port: number }).port;
  const close = () => new Promise<void>(resolve => {
    for (const socket of hits) socket.destroy();
    server.close(() => resolve());
  });
  cleanups.push(close);
  return { server, port, close };
}

/** A local origin and a CONNECT proxy that counts the tunnels opened to it. */
async function proxyPair(): Promise<{ originPort: number; proxyPort: number; connectCount: () => number }> {
  const originSockets = new Set<net.Socket>();
  const origin = await listen(http.createServer((_req, res) => res.end('ok')), originSockets);

  const proxySockets = new Set<net.Socket>();
  let connects = 0;
  const proxy = http.createServer((_req, res) => { res.writeHead(400); res.end(); });
  proxy.on('connect', (req, clientSock, head) => {
    connects++;
    const port = Number((req.url ?? '').split(':')[1]);
    const originSock = net.connect(port, '127.0.0.1', () => {
      clientSock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) originSock.write(head);
      originSock.pipe(clientSock);
      clientSock.pipe(originSock);
    });
    originSock.on('error', () => clientSock.destroy());
    clientSock.on('error', () => originSock.destroy());
  });
  const proxyServer = await listen(proxy, proxySockets);
  return { originPort: origin.port, proxyPort: proxyServer.port, connectCount: () => connects };
}

/** Let undici release the drained keep-alive socket back to its pool before
 *  the next request, so reuse (and post-flush rebuild) is observable. */
function settle(): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, 25));
}

async function readText(response: Response): Promise<string> {
  const text = await response.text();
  await settle();
  return text;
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
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.restoreAllMocks();
  clearProxyEnv();
  applyProxyUrl('');
});

describe('flushProxyCache rebuilds every outbound pool on wake (#165)', () => {
  it('drops the per-key proxy dispatcher so the next request opens a fresh tunnel', async () => {
    const { originPort, proxyPort, connectCount } = await proxyPair();
    const url = `http://origin.test:${originPort}/v1`;
    const call = () => withKeyProxy(`http://127.0.0.1:${proxyPort}`, () => proxyFetch(url, undefined, 'groq'));

    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(1);
    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(1);

    flushProxyCache();
    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(2);
    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(2);
  });

  it('drops the model-egress proxy dispatcher so the next request opens a fresh tunnel', async () => {
    const { originPort, proxyPort, connectCount } = await proxyPair();
    const url = `http://origin.test:${originPort}/v1`;
    const call = () => withModelEgress(
      { mode: 'proxy', proxyUrl: `http://127.0.0.1:${proxyPort}` },
      () => proxyFetch(url, undefined, 'groq'),
    );

    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(1);
    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(1);

    flushProxyCache();
    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(2);
    expect(await readText(await call())).toBe('ok');
    expect(connectCount()).toBe(2);
  });

  it('drops the *.localhost dispatcher so the next request opens a fresh connection', async () => {
    const sockets = new Set<net.Socket>();
    let connections = 0;
    const origin = http.createServer((_req, res) => res.end('ok'));
    origin.on('connection', () => { connections++; });
    const server = await listen(origin, sockets);
    const url = `http://probe.localhost:${server.port}/v1`;

    expect(await readText(await proxyFetch(url, undefined, 'custom'))).toBe('ok');
    expect(connections).toBe(1);
    expect(await readText(await proxyFetch(url, undefined, 'custom'))).toBe('ok');
    expect(connections).toBe(1);

    flushProxyCache();
    expect(await readText(await proxyFetch(url, undefined, 'custom'))).toBe('ok');
    expect(connections).toBe(2);
  });
});
