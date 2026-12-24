import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'daily-rankings.sh');
const SEED = 'catalog/data/seed-catalog.json';
const BRANCH = 'catalog-rankings';

const seed = (aa, sourceDate = 'old', extra = []) =>
  `${JSON.stringify({ version: '1', models: [{ modelId: 'a', benchmarks: { aa, sourceDate } }, ...extra] }, null, 2)}\n`;

function write(file, text, mode) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, { mode });
}

/**
 * A real git checkout, one commit behind its bare origin and with a local seed
 * edit. Only the network edges are stood in for: the leaderboard fetch and gh.
 */
function setup(t, { prMode = true, envLine = 'LIBREPOOL_RANKINGS_PR=1\n', envFile = '.env' } = {}) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'daily-rankings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const repo = path.join(dir, 'repo');
  const origin = path.join(dir, 'origin.git');
  const bin = path.join(dir, 'bin');
  const ghLog = path.join(dir, 'gh.log');
  const env = {
    PATH: `${bin}:${path.dirname(process.execPath)}:${process.env.PATH}`,
    HOME: dir,
    TMPDIR: dir,
    NVM_DIR: path.join(dir, 'no-nvm'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
    DAILY_RANKINGS_AGENT: '1',
    GH_LOG: ghLog,
  };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8', stdio: 'pipe' }).trim();

  write(path.join(repo, SEED), seed(1));
  write(path.join(repo, '.gitignore'), '.env\ncatalog/node_modules\ncatalog/data/.daily-rankings*\n');
  fs.mkdirSync(path.join(repo, 'scripts'));
  fs.copyFileSync(SCRIPT, path.join(repo, 'scripts/daily-rankings.sh'));
  write(path.join(repo, 'catalog/scripts/fetch-rankings.ts'), `
const fs = require('node:fs');
const at = process.argv.indexOf('--seed');
const file = at < 0 ? 'data/seed-catalog.json' : process.argv[at + 1];
const s = JSON.parse(fs.readFileSync(file, 'utf8'));
s.version += '.1';
s.models[0].benchmarks = { aa: Number(process.env.NEW_AA), sourceDate: 'new' };
fs.writeFileSync(file, JSON.stringify(s, null, 2) + '\\n');
process.exitCode = Number(process.env.FETCH_RC || 0);
`);
  write(path.join(repo, 'catalog/node_modules/.bin/prettier'), '#!/bin/sh\nexit 0\n', 0o755);
  write(path.join(bin, 'gh'), `#!/bin/sh
echo "$*" >> "$GH_LOG"
[ "$GH_FAIL" = 1 ] && exit 1
[ "$1 $2" = "pr list" ] && echo "$OPEN_PR"
exit 0
`, 0o755);

  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin], { env });
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', origin);
  git('add', '.');
  git('commit', '-qm', 'base');
  // origin/main gains a model the local checkout does not have.
  write(path.join(repo, SEED), seed(1, 'old', [{ modelId: 'b' }]));
  git('commit', '-qam', 'add model b');
  git('push', '-q', 'origin', 'main');
  git('reset', '-q', '--hard', 'HEAD~1');
  const localSeed = seed(1, 'local edit');
  write(path.join(repo, SEED), localSeed);
  if (prMode) write(path.join(repo, envFile), envLine);

  return {
    repo, git, localSeed,
    run: (vars = {}) => spawnSync('/bin/bash', [path.join(repo, 'scripts/daily-rankings.sh')], {
      cwd: repo, env: { ...env, NEW_AA: '2', ...vars }, encoding: 'utf8',
    }),
    localText: () => fs.readFileSync(path.join(repo, SEED), 'utf8'),
    gh: () => (fs.existsSync(ghLog) ? fs.readFileSync(ghLog, 'utf8') : ''),
    marked: () => fs.existsSync(path.join(repo, 'catalog/data/.daily-rankings-last-success')),
    pushed: () => git('ls-remote', '--heads', 'origin', BRANCH) !== '',
    branchSeed: () => { git('fetch', '-q', 'origin', BRANCH); return JSON.parse(git('show', `FETCH_HEAD:${SEED}`)); },
  };
}

test('PR mode proposes new scores on top of origin/main and leaves the checkout alone', (t) => {
  const s = setup(t);
  const res = s.run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const proposed = s.branchSeed();
  assert.deepEqual(proposed.models.map((m) => m.modelId), ['a', 'b']);
  assert.equal(proposed.models[0].benchmarks.aa, 2);
  assert.equal(s.git('diff', '--name-only', 'origin/main', 'FETCH_HEAD'), SEED);
  assert.match(s.gh(), new RegExp(`pr create .*--base main --head ${BRANCH}`));
  assert.equal(s.localText(), s.localSeed);
  assert.equal(s.git('worktree', 'list').split('\n').length, 1);
  assert.ok(s.marked());
});

test('PR mode updates the open PR instead of opening a second one', (t) => {
  const s = setup(t);
  assert.equal(s.run().status, 0);
  fs.rmSync(path.join(s.repo, 'catalog/data/.daily-rankings-last-success'));
  const before = s.gh();
  const res = s.run({ NEW_AA: '3', OPEN_PR: '7' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(s.branchSeed().models[0].benchmarks.aa, 3);
  assert.doesNotMatch(s.gh().slice(before.length), /pr create/);
});

test('PR mode opens nothing when only the fetch dates moved', (t) => {
  const s = setup(t);
  const res = s.run({ NEW_AA: '1' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /no score changed/);
  assert.equal(s.pushed(), false);
  assert.equal(s.gh(), '');
  assert.ok(s.marked());
});

test('PR mode still proposes the scores it got when one source fails', (t) => {
  const s = setup(t);
  const res = s.run({ FETCH_RC: '1' });
  assert.equal(res.status, 1);
  assert.equal(s.branchSeed().models[0].benchmarks.aa, 2);
  assert.match(s.gh(), /pr create/);
  assert.ok(s.marked());
});

test('PR mode fails without marking the day done when the PR cannot be opened', (t) => {
  const s = setup(t);
  const res = s.run({ GH_FAIL: '1' });
  assert.match(s.gh(), /pr /);
  assert.notEqual(res.status, 0);
  assert.equal(s.marked(), false);
  assert.equal(s.git('worktree', 'list').split('\n').length, 1);
});

test('without the setting the job updates the local seed and opens no PR', (t) => {
  const s = setup(t, { prMode: false });
  const res = s.run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(JSON.parse(s.localText()).models[0].benchmarks.aa, 2);
  assert.equal(s.pushed(), false);
  assert.equal(s.gh(), '');
});

for (const [label, line] of [
  ['export prefix', 'export LIBREPOOL_RANKINGS_PR=1\n'],
  ['spaces around =', 'LIBREPOOL_RANKINGS_PR = 1\n'],
  ['quotes around the value', 'LIBREPOOL_RANKINGS_PR="1"\n'],
  ["single quotes around the value", "LIBREPOOL_RANKINGS_PR='1'\n"],
  ['trailing comment', 'LIBREPOOL_RANKINGS_PR=1 # enable PRs\n'],
  ['leading space', ' LIBREPOOL_RANKINGS_PR=1\n'],
]) {
  test(`PR mode accepts the dotenv spelling with ${label}`, (t) => {
    const s = setup(t, { envLine: `# rankings\n${line}` });
    const res = s.run();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.equal(s.branchSeed().models[0].benchmarks.aa, 2);
    assert.match(s.gh(), /pr create/);
    assert.equal(s.localText(), s.localSeed);
  });
}

for (const envFile of ['.env', 'catalog/.env']) {
  test(`PR mode reads the setting from ${envFile}`, (t) => {
    const s = setup(t, { envLine: 'LIBREPOOL_RANKINGS_PR = 1\n', envFile });
    const res = s.run();
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(s.gh(), /pr create/);
    assert.equal(s.localText(), s.localSeed);
  });
}

test('catalog/.env wins over the repo-root .env for the setting', (t) => {
  const s = setup(t, { prMode: false });
  write(path.join(s.repo, '.env'), 'LIBREPOOL_RANKINGS_PR=0\n');
  write(path.join(s.repo, 'catalog/.env'), 'LIBREPOOL_RANKINGS_PR=1\n');
  const res = s.run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(s.gh(), /pr create/);
  assert.equal(s.localText(), s.localSeed);
});

test('an empty catalog/.env value does not shadow the repo-root .env', (t) => {
  const s = setup(t, { prMode: false });
  write(path.join(s.repo, '.env'), 'LIBREPOOL_RANKINGS_PR=1\n');
  write(path.join(s.repo, 'catalog/.env'), 'LIBREPOOL_RANKINGS_PR=""\n');
  const res = s.run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(s.gh(), /pr create/);
  assert.equal(s.localText(), s.localSeed);
});

test('an empty catalog/.env value does not shadow an unrecognized repo-root .env', (t) => {
  // Proves the first file's empty value does not end the search: the second
  // file is still read, and its bad value errors out instead of mutating.
  const s = setup(t, { prMode: false });
  write(path.join(s.repo, '.env'), 'LIBREPOOL_RANKINGS_PR=yes\n');
  write(path.join(s.repo, 'catalog/.env'), 'LIBREPOOL_RANKINGS_PR=\n');
  const res = s.run();
  assert.notEqual(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stderr, /unrecognized LIBREPOOL_RANKINGS_PR/);
  assert.equal(s.localText(), s.localSeed);
  assert.equal(s.gh(), '');
});

test('a zero value keeps the local-seed mode', (t) => {
  const s = setup(t, { envLine: 'LIBREPOOL_RANKINGS_PR = "0"\n' });
  const res = s.run();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(JSON.parse(s.localText()).models[0].benchmarks.aa, 2);
  assert.equal(s.gh(), '');
});

for (const bad of ['yes', 'true', '2']) {
  test(`a non-empty unrecognized value (${bad}) fails instead of mutating the seed`, (t) => {
    const s = setup(t, { envLine: `LIBREPOOL_RANKINGS_PR=${bad}\n` });
    const res = s.run();
    assert.notEqual(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stderr, /unrecognized LIBREPOOL_RANKINGS_PR/);
    assert.equal(s.localText(), s.localSeed);
    assert.equal(s.marked(), false);
    assert.equal(s.pushed(), false);
    assert.equal(s.gh(), '');
  });
}

test('a non-empty unrecognized value in the shell environment fails too', (t) => {
  const s = setup(t, { prMode: false });
  const res = s.run({ LIBREPOOL_RANKINGS_PR: 'yes' });
  assert.notEqual(res.status, 0, res.stdout + res.stderr);
  assert.equal(s.localText(), s.localSeed);
  assert.equal(s.marked(), false);
});
