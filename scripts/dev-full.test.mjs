import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  DAILY_AGENT_LABEL,
  blockrunKeyFrom,
  clawRouterEnabled,
  ensureDailyLaunchAgent,
  ensureDevLicense,
  ensureKeypair,
  envFromDotEnv,
  isLocalCatalogUrl,
  maskLicenseKey,
  mergeLicenseIntoConfig,
  nineRouterEnabled,
  nodeSupportsCatalog,
  pickEnvKeys,
  renderDailyRankingsPlist,
  sidecarEnv,
} from './dev-full.mjs';

test('nodeSupportsCatalog gates on the catalog floor (22.13)', () => {
  assert.equal(nodeSupportsCatalog('20.18.0'), false);
  assert.equal(nodeSupportsCatalog('22.12.0'), false);
  assert.equal(nodeSupportsCatalog('22.13.0'), true);
  assert.equal(nodeSupportsCatalog('24.22.1'), true);
  assert.equal(nodeSupportsCatalog('garbage'), false);
});

test('clawRouterEnabled: explicit flag wins, BLOCKRUN_API_KEY presence is the default signal', () => {
  assert.equal(clawRouterEnabled({}, true), true);
  assert.equal(clawRouterEnabled({}, false), false);
  assert.equal(clawRouterEnabled({ LIBREPOOL_CLAWROUTER: '1' }, false), true);
  assert.equal(clawRouterEnabled({ LIBREPOOL_CLAWROUTER: '0' }, true), false);
  assert.equal(clawRouterEnabled({ LIBREPOOL_CLAWROUTER: 'off' }, true), false);
  assert.equal(clawRouterEnabled({ LIBREPOOL_NO_CLAWROUTER: '1', LIBREPOOL_CLAWROUTER: '1' }, true), false);
});

test('blockrunKeyFrom reads the env first, then root .env text', () => {
  assert.equal(blockrunKeyFrom({ BLOCKRUN_API_KEY: 'brk_env' }, 'BLOCKRUN_API_KEY=brk_dotenv\n'), 'brk_env');
  assert.equal(blockrunKeyFrom({}, 'OTHER=1\nBLOCKRUN_API_KEY=brk_dotenv\n'), 'brk_dotenv');
  assert.equal(blockrunKeyFrom({}, 'BLOCKRUN_API_KEY=\n'), null);
  assert.equal(blockrunKeyFrom({}, ''), null);
  // export prefix, spaces around =, and quoted values must not leak quotes
  assert.equal(blockrunKeyFrom({}, 'export BLOCKRUN_API_KEY=brk_export\n'), 'brk_export');
  assert.equal(blockrunKeyFrom({}, 'BLOCKRUN_API_KEY = "brk_quoted"\n'), 'brk_quoted');
  assert.equal(blockrunKeyFrom({}, "BLOCKRUN_API_KEY='brk_single'\n"), 'brk_single');
  assert.equal(blockrunKeyFrom({}, 'BLOCKRUN_API_KEY=""\n'), null);
  assert.equal(blockrunKeyFrom({}, '  BLOCKRUN_API_KEY=brk_indented\n'), 'brk_indented');
  assert.equal(blockrunKeyFrom({}, 'BLOCKRUN_API_KEY=first\nBLOCKRUN_API_KEY=second\n'), 'second');
  assert.equal(blockrunKeyFrom({}, 'BLOCKRUN_API_KEY=first\nBLOCKRUN_API_KEY=\n'), null);
});

test('envFromDotEnv fills unset vars from .env but never overrides the shell', () => {
  const dotEnvText = [
    'CATALOG_PORT=8081',
    '# a comment',
    'QUOTED="has spaces"',
    "SINGLE='single quoted'",
    'export EXPORTED=yes',
    'EMPTY=',
    'WITH_HASH=value#notcomment',
    '',
  ].join('\n');

  const filled = envFromDotEnv({ PRESET: 'shell-value' }, dotEnvText);
  assert.equal(filled.CATALOG_PORT, '8081');
  assert.equal(filled.QUOTED, 'has spaces');
  assert.equal(filled.SINGLE, 'single quoted');
  assert.equal(filled.EXPORTED, 'yes');
  assert.equal(filled.WITH_HASH, 'value');
  // The shell export wins: the documented `CATALOG_PORT=8081 npm run dev:full`
  // override must keep working, which is the whole point of the merge.
  assert.equal(envFromDotEnv({ PRESET: 'shell-value' }, 'PRESET=file-value\n').PRESET, 'shell-value');
  // A missing/empty .env is a no-op, not a crash.
  assert.deepEqual(envFromDotEnv({ A: '1' }, ''), { A: '1' });
  // The input object is never mutated.
  const base = { A: '1' };
  envFromDotEnv(base, 'B=2\n');
  assert.deepEqual(base, { A: '1' });
});

test('pickEnvKeys copies only named, set vars (proxy config passthrough)', () => {
  assert.deepEqual(
    pickEnvKeys({ BLOCKRUN_WALLET_KEY: 'w', DATA_DIR: '/d', SECRET: 's' }, ['BLOCKRUN_WALLET_KEY', 'DATA_DIR', 'MISSING']),
    { BLOCKRUN_WALLET_KEY: 'w', DATA_DIR: '/d' },
  );
  // Empty/whitespace values mean "unset", never blank-out-a-default.
  assert.deepEqual(
    pickEnvKeys({ DATA_DIR: '', BLOCKRUN_API_BASE_URL: '  ' }, ['DATA_DIR', 'BLOCKRUN_API_BASE_URL']),
    {},
  );
});

test('sidecarEnv never forwards the operator shell secrets to downloaded proxies', () => {
  const env = sidecarEnv(
    { PATH: '/usr/bin', HOME: '/home/u', ENCRYPTION_KEY: 'secret', BLOCKRUN_API_KEY: 'brk_x', FOO: 'bar' },
    { BLOCKRUN_API_KEY: 'brk_only_this' },
  );
  assert.equal(env.BLOCKRUN_API_KEY, 'brk_only_this');
  assert.equal(env.ENCRYPTION_KEY, undefined);
  assert.equal(env.FOO, undefined);
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.HOME, '/home/u');
});

test('nineRouterEnabled is explicit opt-in only (dashboard OAuth cannot be inferred)', () => {
  assert.equal(nineRouterEnabled({}), false);
  assert.equal(nineRouterEnabled({ LIBREPOOL_9ROUTER: '1' }), true);
  assert.equal(nineRouterEnabled({ LIBREPOOL_9ROUTER: '0' }), false);
  assert.equal(nineRouterEnabled({ LIBREPOOL_NO_9ROUTER: '1', LIBREPOOL_9ROUTER: '1' }), false);
});

test('maskLicenseKey never reveals the whole key', () => {
  const key = 'lp_abcdefghijklmnopqrstuvwxyz0123456789ABCD';
  const masked = maskLicenseKey(key);
  assert.ok(!masked.includes(key.slice(6, -4)));
  assert.equal(maskLicenseKey('short'), '(unset)');
  assert.equal(maskLicenseKey(''), '(unset)');
});

test('ensureKeypair generates once and never overwrites', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'librepool-devfull-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const privatePath = join(dir, 'dev-keys', 'signing-private.pem');

  const first = ensureKeypair(privatePath);
  assert.equal(first.generated, true);
  const privatePem = await readFile(privatePath, 'utf8');
  assert.match(privatePem, /BEGIN PRIVATE KEY/);
  if (process.platform !== 'win32') {
    assert.equal((await stat(privatePath)).mode & 0o777, 0o600);
  }
  // Public half really matches the private half.
  const derived = crypto.createPublicKey(
    crypto.createPrivateKey({ key: privatePem, format: 'pem' }),
  ).export({ type: 'spki', format: 'pem' }).toString();
  assert.equal(first.publicPem, derived);
  assert.equal(await readFile(join(dir, 'dev-keys', 'signing-public.pem'), 'utf8'), derived);

  const second = ensureKeypair(privatePath);
  assert.equal(second.generated, false);
  assert.equal(second.publicPem, first.publicPem);
  assert.equal(await readFile(privatePath, 'utf8'), privatePem);
});

test('ensureDevLicense issues, persists 0600, reuses, and reissues when invalid', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'librepool-devfull-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const licenseFile = join(dir, 'dev-keys', 'dev-license-key.txt');
  const valid = new Set();
  let issued = 0;
  const openStore = () => ({
    activate: (key) => ({ valid: valid.has(key) }),
    issue: () => {
      issued += 1;
      const key = `lp_test-key-${issued}-0123456789abcdef`;
      valid.add(key);
      return { key };
    },
    close: () => {},
  });

  const first = ensureDevLicense({ licenseFile, openStore });
  assert.equal(first.issued, true);
  assert.equal((await readFile(licenseFile, 'utf8')).trim(), first.key);
  if (process.platform !== 'win32') {
    assert.equal((await stat(licenseFile)).mode & 0o777, 0o600);
  }

  const second = ensureDevLicense({ licenseFile, openStore });
  assert.deepEqual(second, { key: first.key, issued: false });

  // DB reset / revocation: stored key no longer validates -> reissue.
  valid.clear();
  const third = ensureDevLicense({ licenseFile, openStore });
  assert.equal(third.issued, true);
  assert.notEqual(third.key, first.key);
  assert.equal((await readFile(licenseFile, 'utf8')).trim(), third.key);
});

test('mergeLicenseIntoConfig injects into a clean env', () => {
  const result = mergeLicenseIntoConfig({}, 'lp_dev');
  assert.equal(result.liveTier, true);
  assert.deepEqual(JSON.parse(result.envAdditions.FREEAPI_CONFIG_JSON), { license: 'lp_dev' });
  assert.deepEqual(result.warnings, []);
});

test('mergeLicenseIntoConfig merges around user config without clobbering it', () => {
  const env = { FREEAPI_CONFIG_JSON: JSON.stringify({ admin: { email: 'a@b.c' } }) };
  const result = mergeLicenseIntoConfig(env, 'lp_dev');
  assert.equal(result.liveTier, true);
  assert.deepEqual(JSON.parse(result.envAdditions.FREEAPI_CONFIG_JSON), {
    admin: { email: 'a@b.c' },
    license: 'lp_dev',
  });
});

test('mergeLicenseIntoConfig reaches the router when only LIBREPOOL_CONFIG_JSON is set', () => {
  const env = { LIBREPOOL_CONFIG_JSON: JSON.stringify({ admin: { email: 'a@b.c' } }) };
  const result = mergeLicenseIntoConfig(env, 'lp_dev');
  assert.equal(result.liveTier, true);
  // Mirror the router's LIBREPOOL-first resolution in readConfigFromEnv().
  const resolved = { ...env, ...result.envAdditions };
  const effective = JSON.parse(resolved.LIBREPOOL_CONFIG_JSON?.trim() || resolved.FREEAPI_CONFIG_JSON?.trim());
  assert.deepEqual(effective, { admin: { email: 'a@b.c' }, license: 'lp_dev' });
});

test('mergeLicenseIntoConfig lets a user license win', () => {
  const env = { LIBREPOOL_CONFIG_JSON: JSON.stringify({ license: 'lp_user' }) };
  const result = mergeLicenseIntoConfig(env, 'lp_dev');
  assert.equal(result.liveTier, false);
  // Surfaced under the name that wins the router's LIBREPOOL-first lookup.
  assert.deepEqual(JSON.parse(result.envAdditions.LIBREPOOL_CONFIG_JSON), { license: 'lp_user' });
  assert.match(result.warnings[0], /already has a license/);
});

test('mergeLicenseIntoConfig prefers LIBREPOOL_CONFIG_JSON when both inline configs are set', () => {
  const env = {
    LIBREPOOL_CONFIG_JSON: JSON.stringify({ admin: { email: 'libre@x' }, license: 'lp_libre' }),
    FREEAPI_CONFIG_JSON: JSON.stringify({ admin: { email: 'free@x' } }),
  };
  const result = mergeLicenseIntoConfig(env, 'lp_dev');
  // The router resolves LIBREPOOL first, so the user's license must win.
  assert.equal(result.liveTier, false);
  assert.match(result.warnings[0], /already has a license/);
  const resolved = { ...env, ...result.envAdditions };
  const effective = JSON.parse(resolved.LIBREPOOL_CONFIG_JSON?.trim() || resolved.FREEAPI_CONFIG_JSON?.trim());
  assert.deepEqual(effective, { admin: { email: 'libre@x' }, license: 'lp_libre' });
});

test('mergeLicenseIntoConfig merges into the LIBREPOOL config when both inline configs are set', () => {
  const env = {
    LIBREPOOL_CONFIG_JSON: JSON.stringify({ admin: { email: 'libre@x' } }),
    FREEAPI_CONFIG_JSON: JSON.stringify({ admin: { email: 'free@x' } }),
  };
  const result = mergeLicenseIntoConfig(env, 'lp_dev');
  assert.equal(result.liveTier, true);
  const resolved = { ...env, ...result.envAdditions };
  const effective = JSON.parse(resolved.LIBREPOOL_CONFIG_JSON?.trim() || resolved.FREEAPI_CONFIG_JSON?.trim());
  assert.deepEqual(effective, { admin: { email: 'libre@x' }, license: 'lp_dev' });
});

test('mergeLicenseIntoConfig warns about the LIBREPOOL config file when both paths are set', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'librepool-devfull-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const librePath = join(dir, 'libre.json');
  const freePath = join(dir, 'free.json');
  await writeFile(librePath, '{"admin":{"email":"libre@x"},"license":"lp_libre"}\n');
  await writeFile(freePath, '{"admin":{"email":"free@x"}}\n');
  const result = mergeLicenseIntoConfig(
    { LIBREPOOL_CONFIG_PATH: librePath, FREEAPI_CONFIG_PATH: freePath },
    'lp_dev',
  );
  assert.equal(result.liveTier, false);
  assert.deepEqual(result.envAdditions, {});
  // The router reads LIBREPOOL_CONFIG_PATH first; the warning must describe it.
  assert.match(result.warnings[0], /libre\.json/);
  assert.match(result.warnings[0], /already has a license/);
});

test('mergeLicenseIntoConfig warns instead of merging into broken JSON', () => {
  const result = mergeLicenseIntoConfig({ FREEAPI_CONFIG_JSON: '{nope' }, 'lp_dev');
  assert.equal(result.liveTier, false);
  assert.deepEqual(result.envAdditions, {});
  assert.match(result.warnings[0], /not valid JSON/);
});

test('mergeLicenseIntoConfig never rewrites a user config file', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'librepool-devfull-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const configPath = join(dir, 'config.json');
  await writeFile(configPath, '{"admin":{"email":"a@b.c"}}\n');
  const result = mergeLicenseIntoConfig({ FREEAPI_CONFIG_PATH: configPath }, 'lp_dev');
  assert.equal(result.liveTier, false);
  assert.deepEqual(result.envAdditions, {});
  assert.match(result.warnings[0], /left untouched/);
  assert.equal(await readFile(configPath, 'utf8'), '{"admin":{"email":"a@b.c"}}\n');
});

test('isLocalCatalogUrl recognises only this feed', () => {
  assert.equal(isLocalCatalogUrl('http://127.0.0.1:8080', 8080), true);
  assert.equal(isLocalCatalogUrl('http://localhost:8080/', 8080), true);
  // FQDN spellings that resolve to the same local feed: WHATWG URL keeps the
  // trailing dot, and 0.0.0.0 binds every interface including loopback.
  assert.equal(isLocalCatalogUrl('http://localhost.:8080', 8080), true);
  assert.equal(isLocalCatalogUrl('http://0.0.0.0:8080', 8080), true);
  assert.equal(isLocalCatalogUrl('http://[::1]:8080', 8080), true);
  assert.equal(isLocalCatalogUrl('http://localhost.:9999', 8080), false);
  assert.equal(isLocalCatalogUrl('http://0.0.0.0:9999', 8080), false);
  assert.equal(isLocalCatalogUrl('http://127.0.0.1:9999', 8080), false);
  assert.equal(isLocalCatalogUrl('https://api.librepool.com', 8080), false);
  assert.equal(isLocalCatalogUrl('not a url', 8080), false);
});

test('generated dev files are gitignored', () => {
  const gitignore = fs.readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  // catalog/dev-keys/ covers signing-*.pem and dev-license-key.txt;
  // *.db covers catalog/data/licenses.db (+ -wal/-shm sidecars).
  assert.match(gitignore, /^catalog\/dev-keys\/$/m);
  assert.match(gitignore, /^\*\.db$/m);
  assert.match(gitignore, /^\*\.db-wal$/m);
  assert.match(gitignore, /^\*\.db-shm$/m);
});

test('renderDailyRankingsPlist: label, script, 04:17 schedule, RunAtLoad, log paths', () => {
  const plist = renderDailyRankingsPlist({
    scriptPath: '/repo/scripts/daily-rankings.sh',
    workDir: '/repo',
    nodeBinDir: '/home/u/.nvm/versions/node/v24/bin',
    home: '/home/u',
    logPath: '/repo/catalog/data/daily-rankings.log',
  });
  assert.ok(plist.includes(DAILY_AGENT_LABEL));
  // Invoked via /bin/bash explicitly: that binary is the process that can be
  // granted Full Disk Access when the repo lives under ~/Downloads (TCC).
  assert.ok(plist.includes('<string>/bin/bash</string>'));
  assert.ok(plist.includes('<string>/repo/scripts/daily-rankings.sh</string>'));
  assert.ok(plist.includes('<string>/repo/catalog/data/daily-rankings.log</string>'));
  assert.ok(plist.includes('<integer>4</integer>'));
  assert.ok(plist.includes('<integer>17</integer>'));
  assert.ok(plist.includes('<key>RunAtLoad</key>'));
  assert.ok(plist.includes('<key>DAILY_RANKINGS_AGENT</key>'));
  assert.ok(plist.includes('/home/u/.nvm/versions/node/v24/bin'));
});

test('ensureDailyLaunchAgent: writes + bootstraps when missing, no-ops when current, warns on failure', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'daily-agent-'));
  try {
    const plistPath = join(dir, 'Library', 'LaunchAgents', `${DAILY_AGENT_LABEL}.plist`);
    const calls = [];
    let printStatus = 1;
    let bootstrapStatus = 0;
    const run = (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (args[0] === 'print') return { status: printStatus };
      if (args[0] === 'bootstrap') return { status: bootstrapStatus };
      return { status: 0 };
    };
    const first = ensureDailyLaunchAgent({ plistPath, content: 'PLIST1', uid: 501, platform: 'darwin', run });
    assert.equal(first.installed, true);
    assert.equal(first.changed, true);
    assert.equal(await readFile(plistPath, 'utf8'), 'PLIST1');
    assert.ok(calls.some((c) => c.startsWith('launchctl bootstrap gui/501 ')));

    // Unchanged + loaded: no write, no bootstrap.
    calls.length = 0;
    printStatus = 0;
    const second = ensureDailyLaunchAgent({ plistPath, content: 'PLIST1', uid: 501, platform: 'darwin', run });
    assert.equal(second.installed, true);
    assert.equal(second.changed, false);
    assert.ok(!calls.some((c) => c.includes('bootstrap')));

    // Bootstrap failure is a warning, not a throw.
    printStatus = 1;
    bootstrapStatus = 1;
    const third = ensureDailyLaunchAgent({ plistPath, content: 'PLIST2', uid: 501, platform: 'darwin', run });
    assert.equal(third.installed, false);
    assert.equal(third.warnings.length, 1);

    // Non-macOS: skipped entirely.
    assert.equal(ensureDailyLaunchAgent({ plistPath, content: 'X', uid: 501, platform: 'linux', run }).skipped, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
