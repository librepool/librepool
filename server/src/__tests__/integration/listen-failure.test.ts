import { describe, it, expect, vi, afterEach } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Express 5 calls the `listen` callback when listening FAILS too, with the
// error. Only running the entry point as a process shows what it does then.

const SERVER_ROOT = fileURLToPath(new URL('../../../', import.meta.url));

// The two boundaries: no network, and optionally a host without IPv6.
const PRELOAD = `
import net from 'node:net';
globalThis.fetch = async () => { throw new Error('no network in this test'); };
if (process.env.TEST_NO_IPV6 || process.env.TEST_FAIL_IPV4) {
  const listen = net.Server.prototype.listen;
  net.Server.prototype.listen = function (...args) {
    if (process.env.TEST_NO_IPV6 && args[1] === '::') {
      const error = Object.assign(new Error('listen EAFNOSUPPORT'), { code: 'EAFNOSUPPORT' });
      process.nextTick(() => this.emit('error', error));
      return this;
    }
    if (process.env.TEST_FAIL_IPV4 && args[1] === '0.0.0.0') {
      const error = Object.assign(new Error('listen EADDRINUSE: address already in use 0.0.0.0'), { code: 'EADDRINUSE' });
      process.nextTick(() => this.emit('error', error));
      return this;
    }
    return listen.apply(this, args);
  };
}
`;

let child: ChildProcess | undefined;
let dir: string | undefined;

afterEach(() => {
  child?.kill('SIGKILL');
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

function runServer(env: Record<string, string>) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'listen-'));
  const preload = path.join(dir, 'preload.mjs');
  fs.writeFileSync(preload, PRELOAD);
  const server = spawn(process.execPath, ['--import', 'tsx', '--import', pathToFileURL(preload).href, 'src/index.ts'], {
    cwd: SERVER_ROOT,
    env: {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
      NODE_ENV: 'test', ENCRYPTION_KEY: '0'.repeat(64),
      LIBREPOOL_DB_PATH: path.join(dir, 'librepool.db'), LIBREPOOL_ENV_PATH: path.join(dir, '.env'),
      ...env,
    },
  });
  child = server;
  let output = '';
  server.stdout.on('data', chunk => { output += chunk; });
  server.stderr.on('data', chunk => { output += chunk; });
  return { process: server, output: () => output };
}

async function listenOnAnyPort() {
  const holder = net.createServer().listen(0, '127.0.0.1');
  await once(holder, 'listening');
  return { holder, port: String((holder.address() as net.AddressInfo).port) };
}

describe('server start when listening fails', () => {
  it('does not say it is running, or start background jobs, on a taken port', async () => {
    const { holder, port } = await listenOnAnyPort();
    const server = runServer({ PORT: port, HOST: '127.0.0.1' });
    const [code] = await once(server.process, 'close');
    holder.close();

    expect(code).toBe(1);
    expect(server.output()).toContain('EADDRINUSE');
    expect(server.output()).not.toContain('Server running');
    expect(server.output()).not.toContain('[Health]');
  }, 60_000);

  it('logs the failure and exits non-zero when the IPv4 fallback bind fails (#139)', async () => {
    const server = runServer({ PORT: '3001', TEST_NO_IPV6: '1', TEST_FAIL_IPV4: '1' });
    const [code] = await once(server.process, 'close');

    expect(code).toBe(1);
    expect(server.output()).toContain('Failed to start');
    expect(server.output()).toContain('EADDRINUSE');
    expect(server.output()).not.toContain('Server running');
  }, 60_000);

  // The start-up jobs are started from the same callback that prints this line,
  // and several (scheduled backups, model sync) would happily run twice.
  it('runs its start-up once when it falls back to IPv4', async () => {
    const { holder, port } = await listenOnAnyPort();
    holder.close();
    const server = runServer({ PORT: port, TEST_NO_IPV6: '1' });
    await vi.waitFor(
      () => expect(server.output()).toContain('Proxy endpoint: http://0.0.0.0'),
      { timeout: 45_000, interval: 100 },
    );

    expect(server.output().match(/Server running on .*/g)).toEqual([`Server running on http://0.0.0.0:${port}`]);
  }, 60_000);
});
