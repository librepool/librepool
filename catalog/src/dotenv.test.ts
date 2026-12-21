import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadDotEnv } from './index.ts';
import { applyEnvFiles } from './ranking-fetch.ts';

function withTempDir(fn: (dir: string) => void) {
  const dir = mkdtempSync(join(tmpdir(), 'librepool-dotenv-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('loadDotEnv understands export, quotes, comments and multiline values while shell env wins', () => {
  withTempDir((dir) => {
    const file = join(dir, '.env');
    fs.writeFileSync(
      file,
      [
        '# comment',
        'export EXPORTED="quoted # hash"',
        "SINGLE='single # hash'",
        'INLINE=val # trailing note',
        'EMPTY=',
        'MULTI="line1',
        'line2"',
        'SHELL=from-file',
        '',
      ].join('\n'),
    );
    const env: Record<string, string | undefined> = { SHELL: 'from-shell' };
    loadDotEnv(file, env);
    assert.equal(env.EXPORTED, 'quoted # hash');
    assert.equal(env.SINGLE, 'single # hash');
    assert.equal(env.INLINE, 'val');
    assert.equal(env.EMPTY, '');
    assert.equal(env.MULTI, 'line1\nline2');
    assert.equal(env.SHELL, 'from-shell');
    assert.equal(env['export EXPORTED'], undefined);
  });
});

test('applyEnvFiles parses dotenv syntax while keeping first-file and shell precedence', () => {
  withTempDir((dir) => {
    const first = join(dir, 'a.env');
    const second = join(dir, 'b.env');
    fs.writeFileSync(
      first,
      [
        'export FIRST="first # hash" # trailing',
        "SINGLE='single # hash'",
        'EMPTY=',
        'SHARED=from-first',
        'SHELL=from-file',
        '',
      ].join('\n'),
    );
    fs.writeFileSync(
      second,
      [
        'SHARED=from-second',
        'EMPTY=from-second',
        'MULTI="line1',
        'line2"',
        'INLINE=val # note',
        'SHELL=also-file',
        '',
      ].join('\n'),
    );
    const env: Record<string, string | undefined> = { SHELL: 'from-shell' };
    applyEnvFiles([first, second], env);
    assert.equal(env.FIRST, 'first # hash');
    assert.equal(env.SINGLE, 'single # hash');
    assert.equal(env.EMPTY, 'from-second');
    assert.equal(env.SHARED, 'from-first');
    assert.equal(env.MULTI, 'line1\nline2');
    assert.equal(env.INLINE, 'val');
    assert.equal(env.SHELL, 'from-shell');
    assert.equal(env['export FIRST'], undefined);
  });
});
