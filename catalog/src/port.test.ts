import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseListenPort } from './port.ts';

// #235: CATALOG_PORT was converted with bare Number() and reached listen()
// unchecked, crashing with a raw stack trace instead of naming the env var.
test('parseListenPort accepts 1..65535 and the fallback', () => {
  assert.equal(parseListenPort(undefined, 8080, 'CATALOG_PORT'), 8080);
  assert.equal(parseListenPort('8081', 8080, 'CATALOG_PORT'), 8081);
  assert.equal(parseListenPort('1', 8080, 'CATALOG_PORT'), 1);
  assert.equal(parseListenPort('65535', 8080, 'CATALOG_PORT'), 65535);
});

test('parseListenPort rejects invalid values naming the env var', () => {
  for (const bad of ['abc', '8080x', '99999', '1.5', '-1', '0', '']) {
    assert.throws(
      () => parseListenPort(bad, 8080, 'CATALOG_PORT'),
      /CATALOG_PORT=.*is not a valid port \(expected an integer between 1 and 65535\)/,
      bad,
    );
  }
});

test('catalog entrypoint exits non-zero naming CATALOG_PORT before binding', () => {
  const catalogRoot = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
  );
  let failed = false;
  try {
    execFileSync(process.execPath, ['src/index.ts'], {
      cwd: catalogRoot,
      env: { ...process.env, CATALOG_PORT: 'abc' },
      stdio: 'pipe',
      timeout: 30_000,
    });
  } catch (err: any) {
    failed = true;
    const output = `${err.stderr?.toString() ?? ''}${err.stdout?.toString() ?? ''}`;
    assert.notEqual(err.status, 0);
    assert.match(output, /CATALOG_PORT=abc is not a valid port/);
    assert.doesNotMatch(output, /ERR_SOCKET_BAD_PORT/);
  }
  assert.equal(failed, true, 'entrypoint should have exited');
});
