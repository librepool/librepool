import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseListenPort } from '../../lib/config.js';

const serverRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// #235: entrypoint ports came from bare Number(PORT) and reached listen()
// unchecked, crashing with raw ERR_SOCKET_BAD_PORT instead of naming PORT.
describe('server PORT validation (#235)', () => {
  it('accepts integers 1..65535 and defaults when unset', () => {
    expect(parseListenPort(undefined, 3001)).toBe(3001);
    expect(parseListenPort('3001', 3001)).toBe(3001);
    expect(parseListenPort(8080, 3001)).toBe(8080);
    expect(parseListenPort('1', 3001)).toBe(1);
    expect(parseListenPort('65535', 3001)).toBe(65535);
  });

  it('rejects non-integer, zero, negative and out-of-range values with a PORT message', () => {
    for (const bad of ['abc', '3001O', '99999', '1.5', '-1', '0', '']) {
      expect(() => parseListenPort(bad, 3001), bad).toThrow(/PORT=.*is not a valid port \(expected an integer between 1 and 65535\)/);
    }
  });

  it('exits non-zero naming PORT before starting the server', () => {
    let failed = false;
    try {
      execFileSync(process.execPath, ['--import', 'tsx', 'src/index.ts'], {
        cwd: serverRoot,
        env: { ...process.env, PORT: 'abc', ENCRYPTION_KEY: '0'.repeat(64) },
        stdio: 'pipe',
        timeout: 30_000,
      });
    } catch (err: any) {
      failed = true;
      const output = `${err.stderr?.toString() ?? ''}${err.stdout?.toString() ?? ''}`;
      expect(err.status).not.toBe(0);
      expect(output).toContain('PORT=abc is not a valid port');
      expect(output).not.toContain('ERR_SOCKET_BAD_PORT');
    }
    expect(failed).toBe(true);
  });
});
