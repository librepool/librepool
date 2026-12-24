import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = resolve(import.meta.dirname, '..');

function fixture(t, uid) {
  const dir = mkdtempSync(join(root, '.entrypoint-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'calls');
  const stub = (name, body) => writeFileSync(join(dir, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  stub('id', `case "$*" in '-u') echo ${uid};; '-u node'|'-g node') echo 1000;; *) exit 99;; esac`);
  for (const command of ['mkdir', 'chown', 'stat', 'setpriv']) {
    stub(command, `echo 'unexpected ${command}' >&2; exit 99`);
  }
  const run = (args, env = {}) => spawnSync('/bin/sh', [join(root, 'docker-entrypoint.sh'), ...args], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:/usr/bin:/bin`,
      LIBREPOOL_DB_PATH: '',
      LIBREPOOL_DB_BACKUP_PATH: '',
      TEST_LOG: log,
      ...env,
    },
  });
  return { dir, log, stub, run };
}

test('startup as node (--user node) executes the command without attempting ownership repair', (t) => {
  const { run } = fixture(t, 1000);
  const result = run([process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1))); process.exit(23)', 'argument with spaces']);
  assert.equal(result.status, 23, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), ['argument with spaces']);
  assert.equal(result.stderr, '');
});

test('default root startup repairs configured storage and drops privileges before exec', (t) => {
  const { dir, log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'printf "chown %s\\n" "$*" >> "$TEST_LOG"');
  stub('setpriv', 'printf "setpriv %s %s %s %s\\n" "$1" "$2" "$3" "$4" >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'console.log("started")'], {
    LIBREPOOL_DB_PATH: join(dir, 'database.db'),
    LIBREPOOL_DB_BACKUP_PATH: join(dir, 'backup.db'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'started\n');
  const calls = readFileSync(log, 'utf8');
  assert.equal(calls.split(`chown -R 1000:1000 ${dir}\n`).length - 1, 2);
  assert.ok(calls.endsWith('setpriv --reuid=node --regid=node --init-groups --\n'));
});

test('root startup refuses to recursively chown filesystem root or the current workdir', (t) => {
  const { log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'printf "chown %s\\n" "$*" >> "$TEST_LOG"');
  stub('setpriv', 'printf "setpriv %s %s %s %s\\n" "$1" "$2" "$3" "$4" >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'console.log("started")'], {
    LIBREPOOL_DB_PATH: '/x.db',
    LIBREPOOL_DB_BACKUP_PATH: 'data.db',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'started\n');
  assert.match(result.stderr, /refusing to chown/);
  const calls = readFileSync(log, 'utf8');
  assert.doesNotMatch(calls, /^chown /m);
  assert.match(calls, /^setpriv /m);
});

test('root startup refuses to chown a single-component directory', (t) => {
  const { log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'printf "chown %s\\n" "$*" >> "$TEST_LOG"');
  stub('setpriv', 'printf "setpriv\\n" >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'process.exit(0)'], {
    LIBREPOOL_DB_PATH: '/srv.db',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /refusing to chown/);
  assert.doesNotMatch(readFileSync(log, 'utf8'), /^chown /m);
});

test('root startup refuses to chown a genuine single-component directory', (t) => {
  // /usr stands in for a PaaS volume mounted at /srv or /data: it exists on
  // every platform running these tests and has exactly one component. The
  // old field-splitting guard counted the empty field before the leading
  // slash, so it saw two components and chowned the whole top-level dir.
  const { log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'printf "chown %s\\n" "$*" >> "$TEST_LOG"');
  stub('setpriv', 'printf "setpriv\\n" >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'process.exit(0)'], {
    LIBREPOOL_DB_PATH: '/usr/librepool.db',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /refusing to chown \/usr;/);
  const calls = readFileSync(log, 'utf8');
  assert.doesNotMatch(calls, /^chown /m);
  assert.match(calls, /^setpriv$/m);
});

test('root startup still drops privileges when storage ownership cannot be repaired', (t) => {
  const { dir, log, stub, run } = fixture(t, 0);
  stub('mkdir', 'exit 0');
  stub('stat', 'echo 0');
  stub('chown', 'exit 1');
  stub('setpriv', 'echo dropped >> "$TEST_LOG"\nshift 4\nexec "$@"');
  const result = run([process.execPath, '-e', 'process.exit(0)'], {
    LIBREPOOL_DB_PATH: join(dir, 'database.db'),
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /could not chown/);
  assert.equal(readFileSync(log, 'utf8'), 'dropped\n');
});
