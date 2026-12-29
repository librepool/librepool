#!/usr/bin/env node
/**
 * One-command local dev: catalog feed + router server + client.
 *
 *   npm run dev:full
 *
 * Plain `npm run dev` runs the router on its bundled baseline catalog and
 * polls the hosted feed (api.librepool.com) for updates. This script is for
 * working on LibrePool itself: it also runs the catalog feed service from
 * catalog/ against the repo seed, so the router syncs the LIVE (latest)
 * catalog from your working tree — new providers/models from the daily
 * catalog updates show up locally without waiting for a hosted feed.
 *
 * What it sets up, all local and gitignored:
 *   - catalog/dev-keys/signing-{private,public}.pem — a dev Ed25519 keypair,
 *     generated only if missing, never overwritten. The private key signs
 *     the local feed; the public half is handed to the router via
 *     CATALOG_PUBKEY so it trusts this feed instead of the pinned prod key.
 *   - ~/Library/LaunchAgents/com.librepool.rankings-daily.plist (macOS) —
 *     the daily intelligence-index refresh (AA + BenchLM + LLM Stats),
 *     installed or updated if changed, then left to launchd so it also runs
 *     when this dev stack is not up. Opt out: LIBREPOOL_NO_DAILY_AGENT=1.
 *   - Optional local-proxy sidecars (non-fatal, npx on first run):
 *     BlockRun ClawRouter (`clawrouter` lane, port 8402) when
 *     BLOCKRUN_API_KEY is set or LIBREPOOL_CLAWROUTER=1; 9Router (`9router`
 *     lane, port 20128) only on LIBREPOOL_9ROUTER=1. See
 *     docs/providers/local-proxies.md.
 *   - catalog/dev-keys/dev-license-key.txt (0600) — a dev license issued
 *     into the local license DB (catalog/data/licenses.db). Without a
 *     license the feed serves the 15-day monthly snapshot; the dev license
 *     is what unlocks the live tier locally. It is passed to the router via
 *     declarative config (FREEAPI_CONFIG_JSON), never printed in full.
 *
 * Existing user env wins where it matters: a user-set CATALOG_BASE_URL
 * pointing somewhere non-local is respected (the local feed still starts,
 * but the router keeps syncing from the user's URL and no dev license is
 * injected); a user-set CATALOG_PUBKEY is respected with a warning that it
 * must match the dev keypair; a user declarative config (FREEAPI_CONFIG_JSON
 * / LIBREPOOL_CONFIG_JSON) gets the dev license merged in only when it has
 * no license of its own, and a config FILE is never rewritten.
 *
 * The catalog service needs Node >= 22.13 (type stripping + node:sqlite);
 * the router/client alone run on Node >= 20.18 via `npm run dev`.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_ROOT = path.join(ROOT, 'catalog');
const MIN_CATALOG_NODE = [22, 13];

/** True when `version` (e.g. process.versions.node) can run catalog/. */
export function nodeSupportsCatalog(version) {
  const [major, minor] = version.split('.').map((n) => Number.parseInt(n, 10));
  if (Number.isNaN(major) || Number.isNaN(minor)) return false;
  return major > MIN_CATALOG_NODE[0]
    || (major === MIN_CATALOG_NODE[0] && minor >= MIN_CATALOG_NODE[1]);
}

/** Masked hint for logs: enough to recognise the key, never enough to use. */
export function maskLicenseKey(key) {
  if (!key || key.length <= 8) return '(unset)';
  return `${key.slice(0, 6)}…${key.slice(-4)}`;
}

/**
 * Ensure a dev Ed25519 keypair exists at `privateKeyPath` (public half next
 * to it as signing-public.pem when the private file uses the default name,
 * otherwise `<private>.pub.pem`). An existing private key is NEVER
 * overwritten — the public half is re-derived from it, and an existing
 * public file that disagrees is left alone with a warning (the derived
 * value is what the router gets). Returns { publicPem, generated, warnings }.
 */
export function ensureKeypair(privateKeyPath) {
  const warnings = [];
  const dir = path.dirname(privateKeyPath);
  const publicKeyPath = path.basename(privateKeyPath) === 'signing-private.pem'
    ? path.join(dir, 'signing-public.pem')
    : `${privateKeyPath}.pub.pem`;
  fs.mkdirSync(dir, { recursive: true });

  if (fs.existsSync(privateKeyPath)) {
    const privatePem = fs.readFileSync(privateKeyPath, 'utf8');
    const publicPem = crypto.createPublicKey(
      crypto.createPrivateKey({ key: privatePem, format: 'pem' }),
    ).export({ type: 'spki', format: 'pem' }).toString();
    if (fs.existsSync(publicKeyPath)) {
      const onDisk = fs.readFileSync(publicKeyPath, 'utf8');
      if (onDisk.trim() !== publicPem.trim()) {
        warnings.push(
          `${publicKeyPath} does not match the private key; leaving it untouched ` +
          'and handing the router the derived public key.',
        );
      }
    } else {
      fs.writeFileSync(publicKeyPath, publicPem, { mode: 0o644 });
    }
    return { publicPem, generated: false, warnings };
  }

  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  // 'wx': fail rather than overwrite if another process created it first.
  fs.writeFileSync(privateKeyPath, privatePem, { mode: 0o600, flag: 'wx' });
  fs.writeFileSync(publicKeyPath, publicPem, { mode: 0o644 });
  return { publicPem, generated: true, warnings };
}

/**
 * Ensure a valid dev license exists. The plaintext key persists in
 * `licenseFile` (0600, gitignored); it is reused while it still validates
 * against the local license DB, and a fresh one is issued (and the file
 * rewritten) when the file is missing or the stored key no longer
 * validates (DB reset, expiry, revocation). `openStore` is injected so
 * tests can fake the store; production passes the real LicenseStore.
 */
export function ensureDevLicense({ licenseFile, openStore }) {
  const store = openStore();
  try {
    let existing = null;
    try {
      existing = fs.readFileSync(licenseFile, 'utf8').trim() || null;
    } catch { /* missing file: issue below */ }
    if (existing && store.activate(existing).valid) {
      return { key: existing, issued: false };
    }
    // Long expiry: this is a local dev credential, reissued automatically
    // if it ever stops validating, so annual rotation would be pure churn.
    const expiresAt = new Date(Date.now() + 10 * 365 * 24 * 60 * 60 * 1000).toISOString();
    const { key } = store.issue({ expiresAt });
    fs.mkdirSync(path.dirname(licenseFile), { recursive: true });
    fs.writeFileSync(licenseFile, `${key}\n`, { mode: 0o600 });
    fs.chmodSync(licenseFile, 0o600);
    return { key, issued: true };
  } finally {
    store.close?.();
  }
}

/**
 * Decide how the dev license reaches the router without clobbering user
 * config. Pure: takes the env map + license key, returns the env additions
 * for the router child, whether live tier should result, and warnings.
 * The router reads LIBREPOOL_CONFIG_JSON first, then the legacy
 * FREEAPI_CONFIG_JSON alias (server/src/services/declarative-config.ts), so
 * merged JSON must be written under the name that wins: LIBREPOOL when the
 * operator set it, otherwise FREEAPI.
 */
export function mergeLicenseIntoConfig(env, licenseKey) {
  const warnings = [];
  // Mirror readConfigFromEnv(): LIBREPOOL_* wins over the FREEAPI alias, so a
  // config set under both names must be read (and written back) by the name
  // the router actually resolves.
  const libreInline = env.LIBREPOOL_CONFIG_JSON?.trim();
  const inline = libreInline || env.FREEAPI_CONFIG_JSON?.trim();
  if (inline) {
    const configEnvName = libreInline ? 'LIBREPOOL_CONFIG_JSON' : 'FREEAPI_CONFIG_JSON';
    let parsed;
    try {
      parsed = JSON.parse(inline);
    } catch {
      warnings.push(
        'Your FREEAPI_CONFIG_JSON/LIBREPOOL_CONFIG_JSON is not valid JSON, so the dev ' +
        'license was not merged in; the router will sync the monthly snapshot. Fix the ' +
        'JSON or add a "license" field with the key from catalog/dev-keys/dev-license-key.txt.',
      );
      return { envAdditions: {}, liveTier: false, warnings };
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnings.push(
        'Your declarative config JSON is not an object, so the dev license was not merged ' +
        'in; the router will sync the monthly snapshot.',
      );
      return { envAdditions: {}, liveTier: false, warnings };
    }
    if (typeof parsed.license === 'string' && parsed.license.trim()) {
      warnings.push(
        'Your declarative config already has a license; it wins over the local dev ' +
        'license, so live tier depends on that key validating against the local feed.',
      );
      // Surface it under the same name so the effective config stays the
      // user's; LIBREPOOL_CONFIG_JSON would otherwise shadow a FREEAPI copy.
      const envAdditions = env[configEnvName]?.trim()
        ? { [configEnvName]: inline }
        : {};
      return { envAdditions, liveTier: false, warnings };
    }
    return {
      envAdditions: { [configEnvName]: JSON.stringify({ ...parsed, license: licenseKey }) },
      liveTier: true,
      warnings,
    };
  }

  const configPath = env.LIBREPOOL_CONFIG_PATH?.trim() || env.FREEAPI_CONFIG_PATH?.trim();
  if (configPath) {
    let hasLicense = false;
    try {
      const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      hasLicense = typeof parsed?.license === 'string' && parsed.license.trim().length > 0;
    } catch { /* unreadable config: the router will report it; just warn below */ }
    warnings.push(hasLicense
      ? `Your declarative config file (${configPath}) already has a license; it wins over ` +
        'the local dev license, so live tier depends on that key validating against the local feed.'
      : `Your declarative config file (${configPath}) was left untouched, so the dev license ` +
        'was not injected and the router will sync the monthly snapshot. Add ' +
        '"license": "<key from catalog/dev-keys/dev-license-key.txt>" to it for the live tier.');
    return { envAdditions: {}, liveTier: false, warnings };
  }

  return {
    envAdditions: { FREEAPI_CONFIG_JSON: JSON.stringify({ license: licenseKey }) },
    liveTier: true,
    warnings,
  };
}

/** True when a user CATALOG_BASE_URL already points at this local feed. */
export function isLocalCatalogUrl(url, port) {
  try {
    const parsed = new URL(url);
    // Mirror the host guard's normalization (server/src/lib/url-guard.ts):
    // strip a trailing dot (`localhost.` is the same FQDN) and count 0.0.0.0
    // as loopback, since the dev feed bound to it still serves this machine.
    const host = parsed.hostname.replace(/\.$/, '');
    const loopback = ['127.0.0.1', '0.0.0.0', 'localhost', '::1', '[::1]'].includes(host);
    const urlPort = parsed.port ? Number(parsed.port) : (parsed.protocol === 'https:' ? 443 : 80);
    return loopback && urlPort === port;
  } catch {
    return false;
  }
}

export const DAILY_AGENT_LABEL = 'com.librepool.rankings-daily';

function escapeXml(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * Render the daily-rankings LaunchAgent plist: runs scripts/daily-rankings.sh
 * (AA + BenchLM + LLM Stats refresh) daily at 04:17, with RunAtLoad catch-up
 * when the machine was off at 04:17. Paths are absolute (launchd has no cwd
 * or PATH to speak of beyond what the plist declares).
 */
export function renderDailyRankingsPlist({ scriptPath, workDir, nodeBinDir, home, logPath }) {
  const pathEnv = [nodeBinDir, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']
    .filter(Boolean)
    .join(':');
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${DAILY_AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>${escapeXml(scriptPath)}</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${escapeXml(workDir)}</string>
  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>4</integer>
    <key>Minute</key>
    <integer>17</integer>
  </dict>
  <key>StandardOutPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>StandardErrorPath</key>
  <string>${escapeXml(logPath)}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>${escapeXml(pathEnv)}</string>
    <key>HOME</key>
    <string>${escapeXml(home)}</string>
    <key>DAILY_RANKINGS_AGENT</key>
    <string>1</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
</dict>
</plist>
`;
}

/**
 * Ensure the daily-rankings LaunchAgent is installed and loaded (macOS
 * only; a no-op elsewhere). Writes the plist only when its content changed
 * and (re)bootstraps only then or when not loaded — a plain terminal is
 * needed for bootstrap inside some supervised environments, so launchctl
 * failures come back as warnings, never throws. `run(cmd, args)` returns
 * { status } and is injected for tests.
 */
export function ensureDailyLaunchAgent({ plistPath, content, uid, platform, run }) {
  const warnings = [];
  if (platform !== 'darwin') return { installed: false, skipped: true, changed: false, warnings };
  fs.mkdirSync(path.dirname(plistPath), { recursive: true });
  let changed = true;
  try {
    changed = fs.readFileSync(plistPath, 'utf8') !== content;
  } catch { /* missing: changed stays true */ }
  if (changed) fs.writeFileSync(plistPath, content, { mode: 0o644 });
  const target = `gui/${uid}/${DAILY_AGENT_LABEL}`;
  const loaded = run('launchctl', ['print', target]).status === 0;
  if (loaded && changed) {
    run('launchctl', ['bootout', target]);
  }
  if (!loaded || changed) {
    const res = run('launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
    if (res.status !== 0) {
      warnings.push(
        `could not load the daily rankings agent (${plistPath}); install it from a plain ` +
        `terminal with: launchctl bootstrap gui/${uid} ${plistPath}`,
      );
      return { installed: false, skipped: false, changed, warnings };
    }
  }
  return { installed: true, skipped: false, changed, warnings };
}

/** Repo-relative when inside the repo, absolute otherwise (temp smoke dirs). */
function displayPath(p) {
  const relative = path.relative(ROOT, p);
  return relative.startsWith('..') ? p : relative;
}

function log(message) {
  console.log(`[dev:full] ${message}`);
}

function warn(message) {
  console.warn(`[dev:full] WARNING: ${message}`);
}

function resolveFromCatalog(value, fallback) {
  const raw = value?.trim() || fallback;
  return path.isAbsolute(raw) ? raw : path.join(CATALOG_ROOT, raw);
}

/**
 * Whether dev:full should also start the local BlockRun ClawRouter proxy
 * (http://127.0.0.1:8402/v1 — the `clawrouter` platform lane). Opt in with
 * LIBREPOOL_CLAWROUTER=1 (x402 wallet mode needs no account key), opt out
 * with LIBREPOOL_CLAWROUTER=0/off or LIBREPOOL_NO_CLAWROUTER=1; by default
 * it follows BLOCKRUN_API_KEY presence, since that is the setup where the
 * proxy's paid routes work too. Pure: callers pass the resolved key check.
 */
export function clawRouterEnabled(env, hasBlockrunKey) {
  if (env.LIBREPOOL_NO_CLAWROUTER === '1') return false;
  const flag = env.LIBREPOOL_CLAWROUTER?.trim().toLowerCase();
  if (flag === '0' || flag === 'off' || flag === 'false') return false;
  if (flag === '1' || flag === 'on' || flag === 'true') return true;
  return hasBlockrunKey;
}

/**
 * Whether dev:full should also start the local 9Router proxy
 * (http://127.0.0.1:20128/v1 — the `9router` platform lane). Unlike
 * ClawRouter there is no key-in-env signal: 9Router connects providers via
 * its dashboard OAuth/API-key UI, so it is explicit opt-in only
 * (LIBREPOOL_9ROUTER=1), and LIBREPOOL_NO_9ROUTER=1 always wins.
 */
export function nineRouterEnabled(env) {
  if (env.LIBREPOOL_NO_9ROUTER === '1') return false;
  const flag = env.LIBREPOOL_9ROUTER?.trim().toLowerCase();
  return flag === '1' || flag === 'on' || flag === 'true';
}

/** BLOCKRUN_API_KEY from the env, else from root .env text, else null.
 *  Tolerates an `export ` prefix, leading whitespace, spaces around `=`,
 *  and quoted values; last assignment wins (dotenv semantics), and an
 *  explicitly empty value (`KEY=""`) counts as unset. */
export function blockrunKeyFrom(env, dotEnvText = '') {
  if (env.BLOCKRUN_API_KEY?.trim()) return env.BLOCKRUN_API_KEY.trim();
  const re = /^\s*(?:export\s+)?BLOCKRUN_API_KEY[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\S+)|)/gm;
  let value = null;
  for (const match of dotEnvText.matchAll(re)) {
    const v = match[1] ?? match[2] ?? match[3];
    value = v ? v : null;
  }
  return value;
}

/** Copy named vars from env when set (sidecar-specific passthroughs). */
export function pickEnvKeys(env, keys) {
  const picked = {};
  // Empty/whitespace values are dropped: they resolve relative to cwd or
  // blank out a default inside the proxy instead of meaning "unset".
  for (const key of keys) if (env[key]?.trim()) picked[key] = env[key];
  return picked;
}

/** The operator's own proxy/registry config every sidecar may need (npx
 *  registry mirrors, outbound proxies — URLs may embed credentials, which
 *  is exactly why mirroring them is opt-in via the operator's env). Other
 *  secrets are never passed through this list; each proxy's own credential
 *  vars are named explicitly at its call site. */
export const SIDECAR_PASSTHROUGH_KEYS = [
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'no_proxy',
  'npm_config_registry',
];

/** Minimal env for sidecar children: the proxies hold the operator's own
 *  credentials, so dev:full must not spray its whole shell env (e.g.
 *  ENCRYPTION_KEY, ranking-API keys) into a downloaded process. */
export function sidecarEnv(env, extra = {}) {
  const picked = {
    PATH: env.PATH, HOME: env.HOME, TMPDIR: env.TMPDIR, LANG: env.LANG,
    ...(process.platform === 'win32'
      ? { SystemRoot: env.SystemRoot, APPDATA: env.APPDATA, USERPROFILE: env.USERPROFILE, TEMP: env.TEMP, TMP: env.TMP }
      : {}),
  };
  for (const key of Object.keys(picked)) if (picked[key] === undefined) delete picked[key];
  return { ...picked, ...extra };
}

/** Pinned sidecar packages: `npx -y <pkg>@latest` would execute whatever
 *  was published that morning. Bump deliberately, like any dependency. */
export const CLAWROUTER_PACKAGE = '@blockrun/xclawrouter@0.12.196';
export const NINE_ROUTER_PACKAGE = '9router@0.6.1';

const children = new Map();
let shuttingDown = false;

/** Bounded, non-fatal readiness poll for a sidecar's /models (first-run npx
 *  downloads can take a while). Any HTTP response counts as up (a proxy may
 *  legitimately 401 an unauthenticated poll); bails early — silently, the
 *  exit handler already warned — if the child has exited or we're shutting
 *  down. Logs ready/timeout; never throws. */
export async function waitForSidecarReady(name, url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (shuttingDown || !children.has(name)) return false;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2_000) });
      res.body?.cancel().catch(() => {});
      log(`${name} ready at ${url}`);
      return true;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  warn(`${name} did not answer at ${url} within ${timeoutMs / 1000}s (first-run download may still be in progress); continuing — the lane will work once it is up.`);
  return false;
}

function readRootDotEnv() {
  try {
    return fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  } catch {
    return '';
  }
}

function hasEncryptionKey(env) {
  if (env.ENCRYPTION_KEY?.trim()) return true;
  try {
    return /^ENCRYPTION_KEY=\S+/m.test(fs.readFileSync(path.join(ROOT, '.env'), 'utf8'));
  } catch {
    return false;
  }
}

async function waitForHealthz(port, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/healthz`, {
        signal: AbortSignal.timeout(2_000),
      });
      if (res.ok) return await res.json().catch(() => ({}));
      lastError = new Error(`HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(
    `catalog feed did not answer /healthz on port ${port} within ${timeoutMs / 1000}s ` +
    `(${lastError?.message ?? 'no response'}). Is another process using that port? ` +
    'Set CATALOG_PORT to a free port and retry.',
  );
}

function prefixLines(name, stream, target) {
  let buffered = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buffered += chunk;
    const lines = buffered.split('\n');
    buffered = lines.pop() ?? '';
    for (const line of lines) target.write(`[${name}] ${line}\n`);
  });
  stream.on('end', () => {
    if (buffered) target.write(`[${name}] ${buffered}\n`);
  });
}

function startChild(name, command, args, { cwd, env, fatal = true }) {
  const child = spawn(command, args, {
    cwd,
    env,
    // Own process group on POSIX so Ctrl+C cleanup can kill npm's
    // grandchildren (tsx/vite) too, not just the npm wrapper.
    detached: process.platform !== 'win32',
    shell: process.platform === 'win32',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.set(name, child);
  prefixLines(name, child.stdout, process.stdout);
  prefixLines(name, child.stderr, process.stderr);
  child.on('error', (err) => {
    if (!shuttingDown) {
      if (!fatal) warn(`${name} failed to start: ${err.message} — continuing without it.`);
      else {
        console.error(`[dev:full] ${name} failed to start: ${err.message}`);
        void shutdown(1);
      }
    }
  });
  child.on('exit', (code, signal) => {
    children.delete(name);
    if (!shuttingDown) {
      if (!fatal) warn(`${name} exited (${signal ?? `code ${code}`}); continuing without it.`);
      else {
        console.error(
          `[dev:full] ${name} exited (${signal ?? `code ${code}`}); stopping the rest.`,
        );
        void shutdown(code ?? 1);
      }
    }
  });
  return child;
}

function killChild(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      process.kill(-child.pid, 'SIGTERM');
    }
  } catch {
    try { child.kill('SIGTERM'); } catch { /* already gone */ }
  }
}

async function shutdown(exitCode) {
  if (shuttingDown) return;
  shuttingDown = true;
  const running = [...children.values()];
  for (const child of running) killChild(child);
  // Give children a moment to exit on SIGTERM, then force-kill survivors.
  const deadline = Date.now() + 5_000;
  while (children.size > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  for (const child of children.values()) {
    try {
      if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      else child.kill('SIGKILL');
    } catch { /* already gone */ }
  }
  process.exit(exitCode);
}

/** Fill `env` from a dotenv file, without ever overwriting a var the
 *  environment already set — an explicit `CATALOG_PORT=8081 npm run
 *  dev:full` must keep winning over the file. Pure, so precedence is
 *  testable without touching process.env. Returns a new object; `env`
 *  itself is never mutated. */
export function envFromDotEnv(env, dotEnvText) {
  const merged = { ...env };
  if (!dotEnvText) return merged;
  for (const [key, value] of Object.entries(parseEnv(dotEnvText))) {
    if (merged[key] === undefined) merged[key] = value;
  }
  return merged;
}

async function main() {
  if (!nodeSupportsCatalog(process.versions.node)) {
    console.error(
      `[dev:full] Node ${process.versions.node} is too old for the catalog feed ` +
      `(needs >= ${MIN_CATALOG_NODE.join('.')} for type stripping + node:sqlite). ` +
      'Upgrade Node, or use `npm run dev` for router + client on the bundled baseline catalog.',
    );
    process.exit(1);
  }

  const env = envFromDotEnv(process.env, readRootDotEnv());
  // Root .env is the documented place for operator config, but this script's
  // only env source was the shell, so a CATALOG_* var set there never reached
  // the catalog child nor this port check. Merge it in before any env.* read.
  // catalog/ is not a root workspace (workspaces: shared/server/client/cli),
  // so a root `npm install` never installs its one dependency (stripe) and
  // the feed dies on import. Fail fast with the exact fix instead.
  if (!fs.existsSync(path.join(CATALOG_ROOT, 'node_modules', 'stripe'))) {
    console.error(
      '[dev:full] catalog dependencies are not installed (missing catalog/node_modules/stripe). ' +
      'Run: npm install --prefix catalog',
    );
    process.exit(1);
  }

  const catalogPort = Number(env.CATALOG_PORT ?? 8080);
  if (!Number.isInteger(catalogPort) || catalogPort < 1 || catalogPort > 65535) {
    console.error(`[dev:full] CATALOG_PORT=${env.CATALOG_PORT} is not a valid port.`);
    process.exit(1);
  }

  // --- Signing keypair -----------------------------------------------------
  const inlinePrivatePem = env.CATALOG_SIGNING_PRIVATE_KEY_PEM?.trim();
  const privateKeyPath = resolveFromCatalog(
    env.CATALOG_SIGNING_KEY_PATH, './dev-keys/signing-private.pem',
  );
  const devKeysDir = path.dirname(privateKeyPath);
  let publicPem;
  if (inlinePrivatePem) {
    publicPem = crypto.createPublicKey(
      crypto.createPrivateKey({ key: inlinePrivatePem.replace(/\\n/g, '\n'), format: 'pem' }),
    ).export({ type: 'spki', format: 'pem' }).toString();
    log('using CATALOG_SIGNING_PRIVATE_KEY_PEM from the environment for the local feed.');
  } else {
    const result = ensureKeypair(privateKeyPath);
    publicPem = result.publicPem;
    for (const warning of result.warnings) warn(warning);
    log(result.generated
      ? `generated a dev signing keypair in ${displayPath(devKeysDir)}/ (gitignored).`
      : `using the existing dev signing keypair in ${displayPath(devKeysDir)}/.`);
  }

  // --- Dev license ---------------------------------------------------------
  const licenseDbPath = resolveFromCatalog(
    env.CATALOG_LICENSE_DB_PATH, './data/licenses.db',
  );
  const licenseFile = path.join(devKeysDir, 'dev-license-key.txt');
  const { LicenseStore } = await import(
    pathToFileURL(path.join(CATALOG_ROOT, 'src', 'license-store.ts')).href
  );
  const license = ensureDevLicense({
    licenseFile,
    openStore: () => new LicenseStore(licenseDbPath),
  });
  log(license.issued
    ? `issued a dev license (${maskLicenseKey(license.key)}), stored in ` +
      `${displayPath(licenseFile)} (gitignored, 0600).`
    : `reusing the dev license (${maskLicenseKey(license.key)}) from ` +
      `${displayPath(licenseFile)}.`);

  // --- Daily rankings LaunchAgent (macOS) ----------------------------------
  // Installed once, then owned by launchd: refreshes the intelligence index
  // daily at 04:17 whether or not `dev:full` is running. Opt out with
  // LIBREPOOL_NO_DAILY_AGENT=1. Never blocks dev startup.
  if (env.LIBREPOOL_NO_DAILY_AGENT === '1') {
    log('daily rankings agent disabled (LIBREPOOL_NO_DAILY_AGENT=1).');
  } else if (process.platform === 'darwin') {
    try {
      const agent = ensureDailyLaunchAgent({
        plistPath: path.join(env.HOME ?? os.homedir(), 'Library', 'LaunchAgents', `${DAILY_AGENT_LABEL}.plist`),
        content: renderDailyRankingsPlist({
          scriptPath: path.join(ROOT, 'scripts', 'daily-rankings.sh'),
          workDir: ROOT,
          nodeBinDir: path.dirname(process.execPath),
          home: env.HOME ?? os.homedir(),
          logPath: path.join(CATALOG_ROOT, 'data', 'daily-rankings.log'),
        }),
        uid: typeof process.getuid === 'function' ? process.getuid() : 501,
        platform: process.platform,
        run: (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' }),
      });
      for (const warning of agent.warnings) warn(warning);
      if (agent.installed) {
        log(agent.changed
          ? `installed the daily rankings agent (${DAILY_AGENT_LABEL}, daily 04:17; log: catalog/data/daily-rankings.log).`
          : `daily rankings agent already installed (${DAILY_AGENT_LABEL}).`);
      }
    } catch (err) {
      warn(`daily rankings agent setup failed (${err instanceof Error ? err.message : err}); continuing without it.`);
    }
  }

  // --- Router env ----------------------------------------------------------
  const userBaseUrl = env.CATALOG_BASE_URL?.trim();
  const routerEnv = { ...env };
  let liveTier = false;
  if (userBaseUrl && !isLocalCatalogUrl(userBaseUrl, catalogPort)) {
    warn(
      `CATALOG_BASE_URL is set to ${userBaseUrl}; respecting it — the router will sync ` +
      'from there, not from the local feed, and no dev license was injected.',
    );
  } else {
    if (!userBaseUrl) routerEnv.CATALOG_BASE_URL = `http://127.0.0.1:${catalogPort}`;
    if (env.CATALOG_PUBKEY?.trim()) {
      warn(
        'CATALOG_PUBKEY is set in your environment; respecting it. It must match the ' +
        'dev keypair above or catalog sync will fail signature verification.',
      );
    } else {
      routerEnv.CATALOG_PUBKEY = publicPem;
    }
    const merged = mergeLicenseIntoConfig(env, license.key);
    Object.assign(routerEnv, merged.envAdditions);
    liveTier = merged.liveTier;
    for (const warning of merged.warnings) warn(warning);
  }

  if (!hasEncryptionKey(env)) {
    warn(
      'ENCRYPTION_KEY is not set (env or root .env). The dev server will auto-generate ' +
      'one next to its database; set ENCRYPTION_KEY in .env before importing real ' +
      'provider keys so they stay decryptable across setups.',
    );
  }

  // --- Processes -----------------------------------------------------------
  process.on('SIGINT', () => void shutdown(0));
  process.on('SIGTERM', () => void shutdown(0));

  const catalogEnv = {
    ...env,
    CATALOG_PORT: String(catalogPort),
    CATALOG_HOST: env.CATALOG_HOST ?? '127.0.0.1',
    CATALOG_LICENSE_DB_PATH: licenseDbPath,
    ...(inlinePrivatePem ? {} : { CATALOG_SIGNING_KEY_PATH: privateKeyPath }),
  };
  startChild('catalog', process.execPath, [path.join(CATALOG_ROOT, 'src', 'index.ts')], {
    cwd: CATALOG_ROOT,
    env: catalogEnv,
  });

  // Router first sync happens ~10s after boot; having the feed up before
  // the router starts makes the live catalog apply on the first attempt.
  const health = await waitForHealthz(catalogPort).catch(async (err) => {
    console.error(`[dev:full] ${err.message}`);
    await shutdown(1);
  });
  log(
    `catalog feed up on http://127.0.0.1:${catalogPort} ` +
    `(seed v${health?.version ?? 'unknown'}${liveTier ? ', live tier via dev license' : ''}).`,
  );

  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  startChild('server', npm, ['run', 'dev', '-w', 'server'], { cwd: ROOT, env: routerEnv });
  startChild('client', npm, ['run', 'dev', '-w', 'client'], { cwd: ROOT, env: routerEnv });
  log('starting router + client; open http://localhost:5173 when Vite is ready. Ctrl+C stops all three.');

  // --- BlockRun ClawRouter sidecar (optional, non-fatal) -------------------
  // The `clawrouter` lane targets a local ClawRouter proxy; dev:full can run
  // it via npx (one-time download) so the blockrun/auto + free/* aliases work
  // in dev without a separate terminal. Enabled by LIBREPOOL_CLAWROUTER=1 or
  // when BLOCKRUN_API_KEY is set (env or root .env); LIBREPOOL_NO_CLAWROUTER=1
  // / LIBREPOOL_CLAWROUTER=0 turns it off. A clawrouter failure never stops
  // the router/client/catalog stack.
  const sidecarReady = [];
  const blockrunKey = blockrunKeyFrom(env, readRootDotEnv());
  if (clawRouterEnabled(env, blockrunKey !== null)) {
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    // Port is pinned to the lane's hardcoded 8402: honoring
    // BLOCKRUN_PROXY_PORT here would silently desync proxy and lane.
    startChild('clawrouter', npx, ['-y', CLAWROUTER_PACKAGE], {
      cwd: ROOT,
      // The proxy's own documented config, incl. its wallet key (same trust
      // class as BLOCKRUN_API_KEY): dropping these would silently substitute
      // a fresh auto-generated wallet for the operator's funded one.
      env: sidecarEnv(env, {
        ...pickEnvKeys(env, [
          'BLOCKRUN_WALLET_KEY', 'BLOCKRUN_API_BASE_URL', 'CLAWROUTER_SOLANA_RPC_URL', 'CLAWROUTER_DISABLED',
          ...SIDECAR_PASSTHROUGH_KEYS,
        ]),
        ...(blockrunKey ? { BLOCKRUN_API_KEY: blockrunKey } : {}),
      }),
      fatal: false,
    });
    log(
      'starting ClawRouter proxy on http://127.0.0.1:8402/v1 (non-fatal sidecar; ' +
      'add a ClawRouter key row with value x402 on the Keys page to use blockrun/auto + free/*).',
    );
    sidecarReady.push(waitForSidecarReady('clawrouter', 'http://127.0.0.1:8402/v1/models'));
  }

  // --- 9Router sidecar (opt-in, non-fatal) ---------------------------------
  // Same shape as the ClawRouter sidecar: `npx -y 9router` (one-time
  // download), dashboard/API keys are configured in 9Router's own UI at
  // http://localhost:20128/dashboard — dev:full cannot do that step for you.
  // Enabled only via LIBREPOOL_9ROUTER=1; failures never stop the stack.
  // `--skip-update` is load-bearing here: sidecars spawn with stdin ignored
  // (non-TTY), and 9Router's default menu loop exits on stdin EOF right after
  // binding ("Exiting...", code 0). With --skip-update on a non-TTY it falls
  // back to headless tray mode and stays up (cli.js trayMode gate, verified
  // live). `--host 127.0.0.1` keeps it loopback-only (its default binds 0.0.0.0).
  if (nineRouterEnabled(env)) {
    const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
    startChild('9router', npx, ['-y', NINE_ROUTER_PACKAGE, '--skip-update', '--no-browser', '--host', '127.0.0.1', '--port', '20128'], {
      cwd: ROOT,
      // DATA_DIR chooses where 9Router keeps its DB/config; dropping it
      // would start the sidecar against a different instance than the
      // operator's standalone `9router`.
      env: sidecarEnv(env, pickEnvKeys(env, ['DATA_DIR', ...SIDECAR_PASSTHROUGH_KEYS])),
      fatal: false,
    });
    log(
      'starting 9Router proxy on http://127.0.0.1:20128/v1 (non-fatal sidecar; ' +
      'connect providers + copy your dashboard API key at http://localhost:20128/dashboard, ' +
      'then add it as a 9Router key on the Keys page).',
    );
    sidecarReady.push(waitForSidecarReady('9router', 'http://127.0.0.1:20128/v1/models'));
  }

  // Readiness polls run concurrently and never block the stack: server and
  // client above are already up as children regardless of main() returning.
  if (sidecarReady.length) await Promise.allSettled(sidecarReady);
}

const isMain = process.argv[1]
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  main().catch((err) => {
    console.error(`[dev:full] ${err instanceof Error ? err.message : err}`);
    void shutdown(1);
  });
}
