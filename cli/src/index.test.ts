import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { catalogs, claudeLaunchEnv, codexArgs, main, parseArgs, resolvePinnedModel, unsupportedNodeVersion } from './index.js';
import { UnknownModelError } from './models.js';
import { nodeSqliteOpener } from './opencode-credential.js';
import type { CatalogModel } from './types.js';

// OpenCode's database can only be updated where node:sqlite exists (Node 22.13+).
const sqlite = await nodeSqliteOpener();

describe('CLI arguments and launchers', () => {
  it('defaults to the gateway port when no URL is configured', () => {
    const previous = process.env.LIBREPOOL_URL;
    delete process.env.LIBREPOOL_URL;
    try {
      expect(parseArgs(['setup-generic']).options.url).toBe('http://localhost:3001');
    } finally {
      if (previous === undefined) delete process.env.LIBREPOOL_URL;
      else process.env.LIBREPOOL_URL = previous;
    }
  });

  it('parses setup options before or after the command', () => {
    expect(parseArgs([
      '--url',
      'http://localhost:3001/v1',
      'setup-codex',
      '--profile=work',
      '--dry-run',
    ])).toMatchObject({
      command: 'setup-codex',
      options: {
        url: 'http://localhost:3001/v1',
        profile: 'work',
        dryRun: true,
      },
    });
  });

  it('rejects profile names that can escape the intended config directory', () => {
    expect(() => parseArgs(['setup-codex', '--profile', '../../outside']))
      .toThrow('--profile must use only');
    expect(() => parseArgs(['setup-codex', '--profile', '..']))
      .toThrow('--profile must use only');
  });

  it('rejects a missing option value instead of consuming the next flag', () => {
    expect(() => parseArgs(['setup-codex', '--profile', '--dry-run']))
      .toThrow('--profile requires a value');
  });

  it('parses doctor --timeout, and rejects a value that is not milliseconds', () => {
    expect(parseArgs(['doctor', '--timeout', '30000']).options.timeoutMs).toBe(30_000);
    expect(parseArgs(['doctor', '--timeout=250']).options.timeoutMs).toBe(250);
    // Left undefined rather than defaulted here, so doctor.ts owns the default.
    expect(parseArgs(['doctor']).options.timeoutMs).toBeUndefined();
    // Rejected, not silently ignored: a typo quietly becoming the default is
    // exactly the quiet no-op this command exists to catch.
    expect(() => parseArgs(['doctor', '--timeout', '5s'])).toThrow('positive number of milliseconds');
    expect(() => parseArgs(['doctor', '--timeout', '0'])).toThrow('positive number of milliseconds');
    expect(parseArgs(['doctor', '--timeout', '2147483647']).options.timeoutMs).toBe(2147483647);
    expect(() => parseArgs(['doctor', '--timeout', '3000000000']))
      .toThrow('--timeout must be a positive integer of at most 2147483647 milliseconds');
  });

  it('still rejects a stray positional for commands that take none', async () => {
    // `doctor` is the only command with positional arguments, so parseArgs
    // collects them generically. The dispatcher has to reject them for every
    // other command BEFORE dispatch — checked after the setup-* branch, the
    // stray word would be silently ignored instead of erroring.
    await expect(main(['setup-claude', 'typo'])).rejects.toThrow('Unknown option: typo');
    // ...and doctor still takes them.
    expect(parseArgs(['doctor', 'claude']).options.args).toEqual(['claude']);
  });

  it('rejects unknown options for every command that does not launch an agent (#2180)', async () => {
    await expect(main(['setup-claude', '--yolo'])).rejects.toThrow('Unknown option: --yolo');
    await expect(main(['setup-codex', '--dry-run', '--sandbox', 'x'])).rejects.toThrow('Unknown option: --sandbox');
    await expect(main(['list', '--yolo'])).rejects.toThrow('Unknown option: --yolo');
    // doctor and keys take positionals, but a mistyped flag must not become one.
    await expect(main(['doctor', '--tiemout', '5000'])).rejects.toThrow('Unknown option: --tiemout');
    await expect(main(['keys', 'add', 'groq', '--kye', 'secret'])).rejects.toThrow('Unknown option: --kye');
    // A bare `--` ends this CLI's options; what follows is a positional.
    expect(parseArgs(['doctor', '--', 'claude']).options.args).toEqual(['claude']);
    await expect(main(['setup-claude', '--', 'x'])).rejects.toThrow('Unknown option: x');
  });

  it('keeps options after -- away from this CLI (#2180)', () => {
    const { options } = parseArgs(['launch', '--model', 'fast-coder', '--', '--model', 'x', '--help', '--dry-run']);
    expect(options.model).toBe('fast-coder');
    expect(options.dryRun).toBe(false);
    expect(options.args).toEqual(['--model', 'x', '--help', '--dry-run']);
  });

  it.skipIf(process.platform === 'win32')('passes extra arguments to the launched agent unchanged and in order (#2180)', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-passthrough-'));
    temporary.push(directory);
    // Fake agents: write each argument NUL-terminated so spaces, newlines and
    // shell metacharacters survive exactly as received.
    for (const command of ['codex', 'claude']) {
      const file = path.join(directory, command);
      fs.writeFileSync(file, '#!/bin/sh\nprintf \'%s\\0\' "$@" > "$LIBREPOOL_TEST_ARGV"\nexit 0\n');
      fs.chmodSync(file, 0o755);
    }
    const marker = path.join(directory, 'argv');
    const received = (): string[] => fs.readFileSync(marker, 'utf8').split('\0').slice(0, -1);
    const previousPath = process.env.PATH;
    const previousMarker = process.env.LIBREPOOL_TEST_ARGV;
    const previousFetch = globalThis.fetch;
    process.env.PATH = `${directory}${path.delimiter}${previousPath ?? ''}`;
    process.env.LIBREPOOL_TEST_ARGV = marker;
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: [{ id: 'test-model', available: true }],
    }), { headers: { 'Content-Type': 'application/json' } });
    const gateway = ['--url', 'http://127.0.0.1:3001', '--api-key', 'test-key'];
    const extras = [
      '--sandbox', 'workspace-write', '-c', 'a=b c', 'fix the tests; rm -rf $(whoami) && echo "hi"',
      '', '--yolo', '--yolo', 'line\nbreak',
    ];
    try {
      expect(await main(['launch-codex', ...gateway, ...extras])).toBe(0);
      expect(received()).toEqual([...codexArgs('http://127.0.0.1:3001', 'test-model'), ...extras]);

      expect(await main(['launch', ...extras.slice(0, 2), ...gateway, ...extras.slice(2)])).toBe(0);
      expect(received()).toEqual(extras);

      // After `--`, even this CLI's own flags reach the agent.
      expect(await main(['launch', ...gateway, '--', '--model', 'x', '--help', '-p', 'go'])).toBe(0);
      expect(received()).toEqual(['--model', 'x', '--help', '-p', 'go']);
    } finally {
      globalThis.fetch = previousFetch;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousMarker === undefined) delete process.env.LIBREPOOL_TEST_ARGV;
      else process.env.LIBREPOOL_TEST_ARGV = previousMarker;
    }
  });

  const models: CatalogModel[] = [
    { id: 'auto' },
    { id: 'fast-coder', available: true, context_window: 131072 },
    { id: 'reasoning-model', available: true, context_window: 262144 },
  ];
  const baseOptions = {
    url: 'http://localhost:3000',
    profile: 'default',
    dryRun: false,
  };
  const temporary: string[] = [];

  afterEach(() => {
    for (const directory of temporary.splice(0)) {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'win32')('launches Windows command shims for both agents', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-launch-'));
    temporary.push(directory);
    for (const command of ['codex', 'claude']) {
      fs.writeFileSync(path.join(directory, `${command}.cmd`),
        `@echo off\r\necho ${command} > "%LIBREPOOL_TEST_MARKER%"\r\nexit /b 17\r\n`);
    }
    const previousPath = process.env.PATH;
    const previousMarker = process.env.LIBREPOOL_TEST_MARKER;
    const previousFetch = globalThis.fetch;
    const marker = path.join(directory, 'launched.txt');
    process.env.PATH = `${directory};${process.env.SystemRoot}\\System32`;
    process.env.LIBREPOOL_TEST_MARKER = marker;
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: [{ id: 'test-model', available: true }],
    }), { headers: { 'Content-Type': 'application/json' } });
    try {
      for (const [command, agent] of [['launch-codex', 'codex'], ['launch', 'claude']]) {
        fs.rmSync(marker, { force: true });
        expect(await main([command, '--url', 'http://127.0.0.1:3001', '--api-key', 'test-key']))
          .toBe(17);
        expect(fs.readFileSync(marker, 'utf8').trim()).toBe(agent);
      }
    } finally {
      globalThis.fetch = previousFetch;
      if (previousPath === undefined) delete process.env.PATH;
      else process.env.PATH = previousPath;
      if (previousMarker === undefined) delete process.env.LIBREPOOL_TEST_MARKER;
      else process.env.LIBREPOOL_TEST_MARKER = previousMarker;
    }
  });

  it('uses --model for ANTHROPIC_MODEL and defaults to the first available model', () => {
    const explicit = claudeLaunchEnv(
      { ...baseOptions, model: 'reasoning-model' },
      'unified-key',
      models,
      {},
      '/home/tester',
    );
    expect(explicit.ANTHROPIC_MODEL).toBe('reasoning-model');
    expect(explicit.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('262144');

    const fallback = claudeLaunchEnv(baseOptions, 'unified-key', models, {}, '/home/tester');
    expect(fallback.ANTHROPIC_MODEL).toBe('fast-coder');
    expect(fallback.ANTHROPIC_AUTH_TOKEN).toBe('unified-key');
    expect(fallback.ANTHROPIC_BASE_URL).toBe('http://localhost:3000');
  });

  it('takes --context-window for setup-claude and launch only (#2122)', async () => {
    expect(parseArgs(['setup-claude', '--context-window', 'max']).options.contextWindow).toBe('max');
    expect(parseArgs(['launch', '--context-window=200k']).options.contextWindow).toBe(200_000);
    expect(() => parseArgs(['launch', '--context-window', 'huge'])).toThrow(/--context-window/);
    await expect(main(['setup-codex', '--context-window', 'max'])).rejects.toThrow(/only supported by setup-claude and launch/);
    const env = claudeLaunchEnv({ ...baseOptions, model: 'reasoning-model', contextWindow: 500_000 }, 'unified-key', models, {}, '/home/tester');
    expect(env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe('500000');
  });

  it('turns off auto mode server review unless the caller set it (#2011)', () => {
    const defaulted = claudeLaunchEnv(baseOptions, 'unified-key', models, {}, '/home/tester');
    expect(defaulted.CLAUDE_CODE_AUTO_MODE_SERVER).toBe('0');
    const empty = claudeLaunchEnv(baseOptions, 'unified-key', models, { CLAUDE_CODE_AUTO_MODE_SERVER: '' }, '/home/tester');
    expect(empty.CLAUDE_CODE_AUTO_MODE_SERVER).toBe('0');
    const explicit = claudeLaunchEnv(baseOptions, 'unified-key', models, { CLAUDE_CODE_AUTO_MODE_SERVER: '1' }, '/home/tester');
    expect(explicit.CLAUDE_CODE_AUTO_MODE_SERVER).toBe('1');
  });

  it('never uses the profile name as a model id', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(home);
    const profileDir = path.join(home, '.claude', 'profiles', 'work');
    fs.mkdirSync(profileDir, { recursive: true });
    const env = claudeLaunchEnv(
      { ...baseOptions, profile: 'work' },
      'unified-key',
      models,
      {},
      home,
    );
    expect(env.ANTHROPIC_MODEL).toBe('fast-coder');
    expect(env.CLAUDE_CONFIG_DIR).toBe(profileDir);
  });

  it('rejects a profile whose configuration directory does not exist', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(home);
    expect(() => claudeLaunchEnv(
      { ...baseOptions, profile: 'missing' },
      'unified-key',
      models,
      {},
      home,
    )).toThrow("librepool setup-claude --profile missing");
  });

  it('strips the user\'s real Anthropic credentials from the child environment', () => {
    const env = claudeLaunchEnv(baseOptions, 'unified-key', models, {
      ANTHROPIC_API_KEY: 'real-anthropic-key',
      ANTHROPIC_AUTH_TOKEN: 'real-anthropic-token',
      PATH: '/usr/bin',
    }, '/home/tester');
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe('unified-key');
    expect(env.PATH).toBe('/usr/bin');
    expect(JSON.stringify(env)).not.toContain('real-anthropic');
  });

  describe('resolvePinnedModel', () => {
    const available: CatalogModel[] = [{ id: 'auto' }, { id: 'fast-coder', available: true }];
    const full: CatalogModel[] = [...available, { id: 'benched', available: false }];

    function collect(): { warnings: string[]; warn: (message: string) => void } {
      const warnings: string[] = [];
      return { warnings, warn: message => { warnings.push(message); } };
    }

    it('is silent for an available pinned model', () => {
      const { warnings, warn } = collect();
      expect(resolvePinnedModel('fast-coder', { available, full }, warn)?.id).toBe('fast-coder');
      expect(warnings).toEqual([]);
    });

    it('warns but still resolves a registered-but-unavailable model', () => {
      const { warnings, warn } = collect();
      expect(resolvePinnedModel('benched', { available, full }, warn))
        .toMatchObject({ id: 'benched', unavailable: true });
      expect(warnings.join()).toContain('not currently available');
    });

    it('WARNS when the unfiltered roster could not be fetched', () => {
      // Silently degrading to the filtered roster would reinstate exactly the
      // ambiguity this pair of fetches removes: the user would see a quota
      // problem reported as a typo, with nothing saying the check was weaker.
      const { warnings, warn } = collect();
      resolvePinnedModel(
        'fast-coder',
        { available, full: available, degradedReason: 'HTTP 400' },
        warn,
      );
      expect(warnings.join()).toContain('could not fetch the unfiltered model catalog');
      expect(warnings.join()).toContain('HTTP 400');
    });

    it('still reports an id in neither roster as unknown, degraded or not', () => {
      const { warn } = collect();
      expect(() => resolvePinnedModel('nope', { available, full }, warn))
        .toThrow(UnknownModelError);
    });

    it('does nothing at all when no model was pinned', () => {
      // Nothing to warn about: the launcher picks from the filtered roster,
      // where there is no unknown-vs-unavailable ambiguity to lose.
      const { warnings, warn } = collect();
      expect(resolvePinnedModel(undefined, { available, full, degradedReason: 'x' }, warn))
        .toBeUndefined();
      expect(warnings).toEqual([]);
    });
  });

  it('passes a complete Responses provider to Codex', () => {
    const args = codexArgs('http://localhost:3001/v1/', 'coder');
    expect(args).toContain('model_provider="librepool"');
    expect(args).toContain('model="coder"');
    expect(args).toContain('model_providers.librepool.name="LibrePool"');
    expect(args).toContain(
      'model_providers.librepool.base_url="http://localhost:3001/v1"',
    );
    expect(args).toContain('model_providers.librepool.wire_api="responses"');
  });

  // #1283: on Node <17.4 the CLI died at module-load time with
  // ERR_UNKNOWN_BUILTIN_MODULE because `node:readline/promises` was imported
  // statically, so no command — not even --help — could run, let alone print
  // a readable reason. Two layers fix it: the readline import is now lazy
  // (only the interactive key prompt needs it), and this pure check turns an
  // old runtime into one clear sentence before main() runs.
  describe('unsupportedNodeVersion (#1283)', () => {
    it('accepts Node 20 and newer', () => {
      expect(unsupportedNodeVersion('20.18.0')).toBeNull();
      expect(unsupportedNodeVersion('22.5.1')).toBeNull();
      expect(unsupportedNodeVersion('26.9.0')).toBeNull();
    });

    it('rejects the older runtimes from the issue reports', () => {
      for (const version of ['12.22.12', '14.21.3', '16.20.2', '18.19.0', '19.9.0']) {
        const message = unsupportedNodeVersion(version);
        expect(message).toContain('Node.js 20 or newer');
        expect(message).toContain(version);
      }
    });

    it('says nothing when the runtime is unrecognised', () => {
      // A non-Node runtime (or a mocked process) must not be told it is
      // "old"; the failure, if any, should come from the code itself.
      expect(unsupportedNodeVersion(undefined)).toBeNull();
      expect(unsupportedNodeVersion('')).toBeNull();
      expect(unsupportedNodeVersion('nightly')).toBeNull();
    });
  });

  describe('catalog error bodies (#353)', () => {
    it('truncates an oversized catalog error body without reading the whole stream', async () => {
      const chunk = new TextEncoder().encode('E'.repeat(1024));
      let pulls = 0;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          pulls += 1;
          if (pulls >= 200) {
            controller.close();
            return;
          }
          controller.enqueue(chunk);
        },
        cancel() {
          cancelled = true;
        },
      });
      const previousFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response(stream, { status: 500 })) as unknown as typeof fetch;
      try {
        const err = await catalogs('http://127.0.0.1:3001', 'test-key').catch(error => error);
        expect(err).toBeInstanceOf(Error);
        expect(err.message).toBe(`Catalog request failed (HTTP 500): ${'E'.repeat(200)}`);
        expect(cancelled).toBe(true);
        expect(pulls).toBeLessThan(10);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    it('keeps an error body within the cap unchanged', async () => {
      const previousFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response('quota exceeded', { status: 429 })) as unknown as typeof fetch;
      try {
        await expect(catalogs('http://127.0.0.1:3001', 'test-key'))
          .rejects.toThrow('Catalog request failed (HTTP 429): quota exceeded');
      } finally {
        globalThis.fetch = previousFetch;
      }
    });

    it('propagates an abort while reading a catalog error body untouched', async () => {
      const abort = new DOMException('The operation was aborted', 'AbortError');
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(abort);
        },
      });
      const previousFetch = globalThis.fetch;
      globalThis.fetch = (async () => new Response(stream, { status: 500 })) as unknown as typeof fetch;
      try {
        await expect(catalogs('http://127.0.0.1:3001', 'test-key')).rejects.toBe(abort);
      } finally {
        globalThis.fetch = previousFetch;
      }
    });
  });

  it('classifies a non-JSON catalog success body with the gateway hint (#101)', async () => {
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response('<!doctype html><html>not the gateway</html>', {
      status: 200,
      headers: { 'Content-Type': 'text/html' },
    })) as unknown as typeof fetch;
    try {
      const err = await catalogs('http://127.0.0.1:3001/v1', 'test-key').catch(error => error);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(SyntaxError);
      expect(err.message).toContain('http://127.0.0.1:3001');
      expect(err.message).toMatch(/--url/);
      expect(err.message).not.toContain('<html');
    } finally {
      globalThis.fetch = previousFetch;
    }
  });

  it('ships every compiled CLI source module in package.json files', () => {
    const cliRoot = path.resolve(import.meta.dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(cliRoot, 'package.json'), 'utf8')) as {
      files: string[];
    };
    const modules = fs.readdirSync(path.join(cliRoot, 'src'))
      .filter(name => name.endsWith('.ts') && !name.endsWith('.test.ts'))
      .map(name => name.slice(0, -3));
    for (const mod of modules) {
      expect(pkg.files).toContain(`dist/${mod}.js`);
      expect(pkg.files).toContain(`dist/${mod}.d.ts`);
    }
  });

  it('writes the real context window for a pinned-but-unavailable model (#44)', async () => {
    // The full catalog knows pinned-model's window (32000); the available
    // roster omits it (out of quota). setup passes only `available` as
    // `models`, so primaryModel falls back to {id} and contextWindow()
    // invents 128000. The pinned entry must be appended (available:false)
    // so the real figure is written.
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(home);
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) vi.stubEnv(name, '');
    const previousFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async (input: any) => {
      const url = String(input);
      calls += 1;
      const full = !url.includes('available=true');
      const data = full
        ? [{ id: 'auto' }, { id: 'pinned-model', available: false, context_window: 32000 }]
        : [{ id: 'auto' }, { id: 'other-model', available: true, context_window: 131072 }];
      return new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } });
    };
    const writes: string[] = [];
    const out = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: any) => { writes.push(String(chunk)); return true; }) as any;
    try {
      await main(['setup-codex', '--url', 'http://127.0.0.1:3001', '--api-key', 'test-key', '--model', 'pinned-model', '--dry-run']);
    } finally {
      process.stdout.write = out;
      globalThis.fetch = previousFetch;
      vi.unstubAllEnvs();
    }
    expect(calls).toBeGreaterThan(0);
    expect(writes.join('')).toContain('model_context_window = 32000');
  });

  it('caps the catalog response body and reports a contextual gateway error (#189)', async () => {
    let pulls = 0;
    let cancelled = false;
    const chunk = new Uint8Array(1024 * 1024).fill(120);
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (pulls >= 20) { controller.close(); return; }
        pulls += 1;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(stream, {
      headers: { 'Content-Type': 'application/json' },
    });
    try {
      await expect(main([
        'setup-codex', '--url', 'http://127.0.0.1:3001', '--api-key', 'test-key', '--dry-run',
      ])).rejects.toThrow(/LibrePool gateway at http:\/\/127\.0\.0\.1:3001.*--url/);
    } finally {
      globalThis.fetch = previousFetch;
    }
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThan(15);
  });

  it.skipIf(!sqlite)('keeps the default OpenCode key in its database when setting up a named profile', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-oc-'));
    temporary.push(home);
    for (const name of ['HOME', 'USERPROFILE']) vi.stubEnv(name, home);
    for (const name of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME']) vi.stubEnv(name, '');
    const dbPath = path.join(home, '.local', 'share', 'opencode', 'opencode.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const seed = sqlite!(dbPath);
    seed.exec('CREATE TABLE credential (id TEXT PRIMARY KEY, integration_id TEXT, value TEXT, time_updated INTEGER)');
    for (const id of ['librepool', 'librepool-work']) {
      seed.prepare('INSERT INTO credential (id, integration_id, value) VALUES (?, ?, ?)')
        .run(id, id, JSON.stringify({ type: 'key', key: 'old' }));
    }
    seed.close();
    const previousFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      data: [{ id: 'test-model', available: true }],
    }), { headers: { 'Content-Type': 'application/json' } });
    try {
      await main(['setup-opencode', '--url', 'http://127.0.0.1:3001', '--api-key', 'work-key', '--profile', 'work']);
    } finally {
      globalThis.fetch = previousFetch;
      vi.unstubAllEnvs();
    }
    const db = sqlite!(dbPath);
    const rows = db.prepare('SELECT id, value FROM credential ORDER BY id').all() as Array<{ id: string; value: string }>;
    db.close();
    expect(rows.map(row => [row.id, JSON.parse(row.value).key]))
      .toEqual([['librepool', 'old'], ['librepool-work', 'work-key']]);
  });
});
