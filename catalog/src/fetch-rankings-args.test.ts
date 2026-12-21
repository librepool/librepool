// #644: fetch-rankings argument parsing — missing values must be usage errors
// (never silently fall back to the real seed), --flag=value must work, and -h
// must show help without running.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { UsageError, parseArgs } from '../scripts/fetch-rankings.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const catalogRoot = path.resolve(here, '..');
const script = path.join(catalogRoot, 'scripts', 'fetch-rankings.ts');

function run(args: string[]) {
  return spawnSync(process.execPath, [script, ...args], {
    cwd: catalogRoot,
    encoding: 'utf8',
    env: { ...process.env, LIBREPOOL_CONFIG_JSON: '', FREEAPI_CONFIG_JSON: '' },
  });
}

test('--seed with no value is a usage error instead of writing the real seed', () => {
  // Parse in-process: a regression throws before main can touch any seed file.
  assert.throws(
    () => parseArgs(['--apply', '--offline', '--seed']),
    (err: unknown) => {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /--seed needs a value/);
      return true;
    },
  );
});

test('--seed followed by another flag is a usage error', () => {
  assert.throws(
    () => parseArgs(['--apply', '--seed', '--dry-run']),
    (err: unknown) => {
      assert.ok(err instanceof UsageError);
      assert.match(err.message, /--seed needs a value/);
      return true;
    },
  );
});

test('--dry-run wins over --apply regardless of flag order', () => {
  for (const argv of [
    ['--dry-run', '--apply'],
    ['--apply', '--dry-run'],
  ]) {
    const opts = parseArgs(argv);
    assert.equal(opts.dryRun, true);
    assert.equal(opts.apply, false);
  }
  const apply = parseArgs(['--apply']);
  assert.equal(apply.apply, true);
  assert.equal(apply.dryRun, false);
  const none = parseArgs([]);
  assert.equal(none.dryRun, true);
  assert.equal(none.apply, false);
});

test('--seed=<path> is accepted (reaches seed loading instead of unknown-flag)', () => {
  const missing = path.join(catalogRoot, 'data', 'definitely-not-a-seed.json');
  const res = run(['--offline', '--dry-run', `--seed=${missing}`]);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /cannot load seed catalog/);
  assert.doesNotMatch(res.stderr, /unknown flag/);
});

test('-h prints help and exits 0 without reading the seed', () => {
  const res = run(['--seed=/definitely/missing/seed.json', '-h']);
  assert.equal(res.status, 0);
  assert.match(res.stdout, /node scripts\/fetch-rankings\.ts/);
  assert.doesNotMatch(res.stderr, /cannot load seed catalog/);
});

test('an unknown flag is rejected and a flag value is not mistaken for a flag', () => {
  const unknown = run(['--offline', '--wat']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /unknown flag --wat/);

  const dash = run(['-x']);
  assert.equal(dash.status, 2);
  assert.match(dash.stderr, /unknown flag -x/);

  // A value passed as a separate token is consumed, not re-parsed as a flag.
  const missing = path.join(catalogRoot, 'data', 'definitely-not-a-seed.json');
  const value = run(['--offline', '--seed', missing]);
  assert.equal(value.status, 1);
  assert.match(value.stderr, /cannot load seed catalog/);
});
