// #1058: operator scripts must accept --flag=value forms, and must reject
// missing/flag-like values and unknown flags with exit code 2 instead of
// silently falling back to the real seed/state/report defaults.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseArgs } from '../scripts/cli-args.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const catalogRoot = path.resolve(here, '..');
const scriptsDir = path.join(catalogRoot, 'scripts');
const realSeed = path.join(catalogRoot, 'data', 'seed-catalog.json');

function run(script: string, args: string[]) {
  return spawnSync(process.execPath, [path.join(scriptsDir, script), ...args], {
    cwd: catalogRoot,
    encoding: 'utf8',
  });
}

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-args-'));
}

test('run-scrapers --seed=<missing> fails on that path, not the real seed', () => {
  const dir = tmpDir();
  const missing = path.join(dir, 'nope.json');
  const state = path.join(dir, 'state.json');
  const out = path.join(dir, 'changes.json');
  const res = run('run-scrapers.ts', [
    `--seed=${missing}`,
    `--state=${state}`,
    `--out=${out}`,
    '--platform=powertokens',
  ]);
  assert.equal(res.status, 1);
  assert.match(
    res.stderr,
    new RegExp(missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );
  assert.equal(fs.existsSync(out), false);
  assert.equal(fs.existsSync(state), false);
});

test('run-scrapers accepts --seed=/--state=/--out=/--platform= forms', () => {
  const dir = tmpDir();
  const state = path.join(dir, 'state.json');
  const out = path.join(dir, 'changes.json');
  const res = run('run-scrapers.ts', [
    `--seed=${realSeed}`,
    `--state=${state}`,
    `--out=${out}`,
    '--platform=powertokens',
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /skipped\s+powertokens:/);
  assert.ok(res.stdout.includes(`Report: ${out}`));
  assert.equal(res.stdout.includes('\nchanged   '), false);
  assert.equal(fs.existsSync(state), true);
  assert.equal(fs.existsSync(out), true);
  JSON.parse(fs.readFileSync(state, 'utf8'));
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(
    report.reports.map((r: { platform: string }) => r.platform),
    ['powertokens'],
  );
});

test('run-scrapers: duplicate --platform flags poll only once', () => {
  const dir = tmpDir();
  const state = path.join(dir, 'state.json');
  const out = path.join(dir, 'changes.json');
  const res = run('run-scrapers.ts', [
    `--seed=${realSeed}`,
    `--state=${state}`,
    `--out=${out}`,
    '--platform=powertokens',
    '--platform=powertokens',
  ]);
  assert.equal(res.status, 0, res.stderr);
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepEqual(
    report.reports.map((r: { platform: string }) => r.platform),
    ['powertokens'],
  );
  assert.equal((res.stdout.match(/skipped\s+powertokens:/g) ?? []).length, 1);
});

test('run-scrapers rejects missing, flag-like values and unknown flags', () => {
  for (const [args, pattern] of [
    [['--seed', '--apply'], /--seed needs a value/],
    [['--state', '--apply'], /--state needs a value/],
    [['--out', '--apply'], /--out needs a value/],
    [['--platform', '--apply'], /--platform needs a value/],
    [['--seed='], /--seed needs a value/],
    [['--platform='], /--platform needs a value/],
    [['--seed=--apply'], /--seed needs a value/],
    [['--out=--apply'], /--out needs a value/],
    [['--platform=--apply'], /--platform needs a value/],
    [['--apply=yes'], /--apply does not take a value/],
    [['--wat'], /unknown flag --wat/],
    [['--wat=1'], /unknown flag --wat=1/],
    [['positional'], /unexpected argument positional/],
  ] as const) {
    const res = run('run-scrapers.ts', [...args]);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, pattern);
  }
});

test('run-scrapers still runs main() when invoked through a symlink', () => {
  // Node resolves the main module's symlinks, so an `argv[1]` vs
  // `import.meta.url` entry guard silently skips main() for symlinked paths.
  const dir = tmpDir();
  const link = path.join(dir, 'run-scrapers.ts');
  fs.symlinkSync(path.join(scriptsDir, 'run-scrapers.ts'), link);
  const res = spawnSync(process.execPath, [link, '--wat'], {
    cwd: catalogRoot,
    encoding: 'utf8',
  });
  assert.equal(res.status, 2, res.stderr);
  assert.match(res.stderr, /unknown flag --wat/);
});

test('a bare alias name is a value, only dashed flags are flag-like', () => {
  // `-h` is a flag, but the bare word `h` is a legitimate value: `--out h`
  // must not be rejected just because `h` happens to be an alias.
  const spec = { values: ['out'], booleans: ['help'], aliases: { h: 'help' } };
  assert.equal(parseArgs(['--out', 'h'], spec).value('out'), 'h');
  assert.throws(() => parseArgs(['--out', '-h'], spec), /--out needs a value/);
  // Negative/relative-looking values stay usable.
  assert.equal(parseArgs(['--out', '-1'], spec).value('out'), '-1');
  assert.equal(
    parseArgs(['--out', '-report.json'], spec).value('out'),
    '-report.json',
  );
});

test('other catalog scripts accept --flag=value and reject bad args', () => {
  const dir = tmpDir();
  const missing = path.join(dir, 'no.json');

  const migrate = run('migrate-licenses.ts', [
    `--from=${missing}`,
    `--to=${path.join(dir, 'out.db')}`,
  ]);
  assert.equal(migrate.status, 0, migrate.stderr);
  assert.match(
    migrate.stdout,
    new RegExp(
      `No legacy JSON store at ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`,
    ),
  );

  const badMigrate = run('migrate-licenses.ts', ['--from', '--to']);
  assert.equal(badMigrate.status, 2);
  assert.match(badMigrate.stderr, /--from needs a value/);

  const sign = run('sign-catalog.ts', [`--in=${missing}`]);
  assert.notEqual(sign.status, 2);
  assert.match(sign.stderr, /no\.json/);

  const badSign = run('sign-catalog.ts', ['--wat=1']);
  assert.equal(badSign.status, 2);
  assert.match(badSign.stderr, /unknown flag --wat=1/);

  const badKeypair = run('generate-keypair.ts', ['--out']);
  assert.equal(badKeypair.status, 2);
  assert.match(badKeypair.stderr, /--out needs a value/);
});
