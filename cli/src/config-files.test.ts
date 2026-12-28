import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'jsonc-parser';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { applyGeneratedFile, applyGeneratedFiles, printDryRunDiff, renderFile } from './config-files.js';

const temporary: string[] = [];

afterEach(() => {
  for (const directory of temporary.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

describe('safe config writes', () => {
  it('writes a fresh env file without a leading blank line', () => {
    const rendered = renderFile({ path: '/unused', format: 'env', content: 'LIBREPOOL_API_KEY=k\n' }, '');
    expect(rendered).toBe('LIBREPOOL_API_KEY=k\n');
    expect(renderFile({ path: '/unused', format: 'env', content: 'LIBREPOOL_API_KEY=k\n' }, rendered)).toBe(rendered);
  });

  it('appends a new env key without leaving a blank line before it', () => {
    const merged = renderFile(
      { path: '/unused/.env', format: 'env', content: 'LIBREPOOL_API_KEY=k\n' },
      'DEEPSEEK_API_KEY=sk-keep\n',
    );
    expect(merged).toBe('DEEPSEEK_API_KEY=sk-keep\nLIBREPOOL_API_KEY=k\n');
  });

  // #640: mergeEnv matched the literal text before `=`, so `export KEY=...` or
  // spaced keys got a duplicate assignment appended instead of replaced.
  it.each([
    ['export KEY=old', 'export LIBREPOOL_API_KEY=old', 'export LIBREPOOL_API_KEY=new'],
    ['spaced KEY = old', 'LIBREPOOL_API_KEY = old', 'LIBREPOOL_API_KEY=new'],
    ['leading whitespace', '  LIBREPOOL_API_KEY=old', 'LIBREPOOL_API_KEY=new'],
    ['export with spaced key', 'export  LIBREPOOL_API_KEY = old', 'export LIBREPOOL_API_KEY=new'],
  ])('replaces an existing env line written as %s in place', (_label, line, expected) => {
    const merged = renderFile(
      { path: '/unused/.env', format: 'env', content: 'LIBREPOOL_API_KEY=new\n' },
      `${line}\nOTHER=keep\n`,
    );
    expect(merged).toBe(`${expected}\nOTHER=keep\n`);
    expect(merged.match(/LIBREPOOL_API_KEY/g)).toHaveLength(1);
    expect(merged).not.toContain('old');
  });

  it('merges keyed JSON arrays per owner instead of replacing them (ZCode)', () => {
    const existing = JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [
          { providerId: 'local', providerName: 'Mine' },
          { providerId: 'librepool', providerName: 'Old' },
        ] },
        modelConfigRules: {
          providerModelRules: [{ providerId: 'local', modelId: 'm' }, { providerId: 'librepool', modelId: 'gone' }],
          manualProviderModelRules: [{ providerId: 'librepool', modelId: 'fast' }, { providerId: 'local', modelId: 'x' }],
        },
        providerOrder: ['local', 'librepool'],
      },
    }, null, 2);
    const file = {
      path: '/unused/provider_config.json',
      format: 'json' as const,
      arrays: {
        'config.providerConfigRules.providerRules': { ownedBy: { providerId: 'librepool' } },
        'config.modelConfigRules.providerModelRules': { ownedBy: { providerId: 'librepool' } },
        'config.modelConfigRules.manualProviderModelRules': { ownedBy: { providerId: 'librepool' } },
        'config.providerOrder': { union: true as const },
      },
      value: {
        config: {
          providerConfigRules: { providerRules: [{ providerId: 'librepool', providerName: 'LibrePool' }] },
          modelConfigRules: {
            providerModelRules: [{ providerId: 'librepool', modelId: 'fast' }],
            manualProviderModelRules: [],
          },
          providerOrder: ['librepool'],
        },
      },
    };
    const once = renderFile(file, existing);
    const merged = parse(once).config;
    expect(merged.providerConfigRules.providerRules).toEqual([
      { providerId: 'local', providerName: 'Mine' },
      { providerId: 'librepool', providerName: 'LibrePool' },
    ]);
    expect(merged.modelConfigRules.providerModelRules).toEqual([
      { providerId: 'local', modelId: 'm' },
      { providerId: 'librepool', modelId: 'fast' },
    ]);
    expect(merged.modelConfigRules.manualProviderModelRules).toEqual([{ providerId: 'local', modelId: 'x' }]);
    expect(merged.providerOrder).toEqual(['local', 'librepool']);
    expect(renderFile(file, once)).toBe(once);
  });

  it('renders a fresh Continue config idempotently', () => {
    const generated = [
      '# librepool:start',
      'name: LibrePool',
      'version: 1.0.0',
      'schema: v1',
      'models:',
      '  - name: LibrePool',
      '    provider: openai',
      '    model: coder',
      '# librepool:end',
      '',
    ].join('\n');
    const first = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    });
    const second = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    }, first);
    expect(second).toBe(first);
    expect(first).not.toContain('librepool:start');
    expect(first.match(/^models:$/gm)).toHaveLength(1);
  });

  it('deep-merges JSONC and retains inline and leading comments', () => {
    const existing = [
      '// user configuration',
      '{',
      '  // keep the chosen theme',
      '  "theme": "dark",',
      '  "provider": {',
      '    /* keep the unrelated provider */',
      '    "other": true,',
      '  },',
      '}',
      '',
    ].join('\n');
    const rendered = renderFile({
      path: '/unused',
      format: 'json',
      value: { provider: { librepool: true } },
    }, existing);
    expect(rendered).toContain('// user configuration');
    expect(rendered).toContain('// keep the chosen theme');
    expect(rendered).toContain('/* keep the unrelated provider */');
    expect(parse(rendered)).toEqual({
      theme: 'dark',
      provider: { other: true, librepool: true },
    });
  });

  it('merges Continue into an existing config without replacing other models', () => {
    const existing = [
      '# personal config',
      'name: Personal',
      'version: 2.0.0',
      'schema: v1',
      'models:',
      '  - name: Existing',
      '    provider: ollama',
      '    model: qwen',
      'rules:',
      '  - Keep this rule',
      '',
    ].join('\n');
    const generated = [
      '# librepool:start',
      'name: LibrePool',
      'version: 1.0.0',
      'schema: v1',
      'models:',
      '  - name: LibrePool',
      '    provider: openai',
      '    model: coder',
      '# librepool:end',
      '',
    ].join('\n');
    const first = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    }, existing);
    const second = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    }, first);
    expect(second).toBe(first);
    expect(first).toContain('# personal config');
    expect(first).toContain('name: Personal');
    expect(first).toContain('  - name: Existing');
    expect(first).toContain('  - name: LibrePool');
    expect(first).toContain('rules:\n  - Keep this rule');
    expect(first.match(/^models:$/gm)).toHaveLength(1);
  });

  it('upgrades a previously marked Continue block without leaving duplicate keys', () => {
    const existing = [
      'name: Personal',
      'version: 2.0.0',
      'schema: v1',
      'models:',
      '  - name: Existing',
      '    provider: ollama',
      '    model: qwen',
      '# librepool:start',
      'models:',
      '  - name: LibrePool',
      '    provider: openai',
      '    model: old',
      '# librepool:end',
      '',
    ].join('\n');
    const generated = [
      '# librepool:start',
      'name: LibrePool',
      'version: 1.0.0',
      'schema: v1',
      'models:',
      '  - name: LibrePool',
      '    provider: openai',
      '    model: current',
      '# librepool:end',
      '',
    ].join('\n');
    const rendered = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    }, existing);
    expect(rendered.match(/^name:/gm)).toHaveLength(1);
    expect(rendered.match(/^version:/gm)).toHaveLength(1);
    expect(rendered.match(/^schema:/gm)).toHaveLength(1);
    expect(rendered.match(/^models:/gm)).toHaveLength(1);
    expect(rendered).toContain('  - name: Existing');
    expect(rendered).toContain('    model: current');
    expect(rendered).not.toContain('    model: old');
  });

  const continueFile = {
    path: '/unused',
    format: 'yaml' as const,
    content: [
      '# librepool:start',
      'name: LibrePool',
      'version: 1.0.0',
      'schema: v1',
      'models:',
      '  - name: LibrePool',
      '    provider: openai',
      '    model: coder',
      '    apiKey: ${{ secrets.LIBREPOOL_API_KEY }}',
      '# librepool:end',
      '',
    ].join('\n'),
  };

  it.each(['[]', '[ ] # none yet', '~'])('fills a Continue model list written as `%s`', (empty) => {
    const existing = `name: Personal\nversion: 2.0.0\nschema: v1\nmodels: ${empty}\nrules:\n  - Keep this rule\n`;
    const first = renderFile(continueFile, existing);
    const config = parseYaml(first);
    expect(config.models.map((model: { name: string }) => model.name)).toEqual(['LibrePool']);
    expect(config.rules).toEqual(['Keep this rule']);
    expect(renderFile(continueFile, first)).toBe(first);
  });

  it('matches the indentation of a Continue model list written at column 0', () => {
    const existing = [
      'name: Personal',
      'version: 2.0.0',
      'schema: v1',
      'models:',
      '- name: Existing',
      '  provider: ollama',
      '  roles:',
      '  - chat',
      '- name: LibrePool',
      '  provider: openai',
      '  model: old',
      'rules:',
      '- Keep this rule',
      '',
    ].join('\n');
    const first = renderFile(continueFile, existing);
    const config = parseYaml(first);
    expect(config.models).toHaveLength(2);
    expect(config.models[0]).toEqual({ name: 'Existing', provider: 'ollama', roles: ['chat'] });
    expect(config.models[1]).toMatchObject({ name: 'LibrePool', model: 'coder' });
    expect(config.rules).toEqual(['Keep this rule']);
    expect(renderFile(continueFile, first)).toBe(first);
  });

  it('refuses to write a Continue config the merge would break', () => {
    const existing = 'name: Personal\nmodels: [{ name: Existing }]\n';
    expect(() => renderFile(continueFile, existing)).toThrow(/cannot be merged safely/);
  });

  it('replaces generated YAML scalar keys without creating duplicates', () => {
    const existing = '# user config\nGOOSE_PROVIDER: old\nGOOSE_MODEL: old\nkeep: true\n';
    const generated = [
      '# librepool:start',
      'GOOSE_PROVIDER: librepool',
      'GOOSE_MODEL: coder',
      '# librepool:end',
      '',
    ].join('\n');
    const first = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    }, existing);
    const second = renderFile({
      path: '/unused',
      format: 'yaml',
      content: generated,
    }, first);
    expect(second).toBe(first);
    expect(first).toContain('# user config');
    expect(first).toContain('keep: true');
    expect(first.match(/^GOOSE_PROVIDER:/gm)).toHaveLength(1);
    expect(first.match(/^GOOSE_MODEL:/gm)).toHaveLength(1);
  });

  it('deep-merges structured YAML and retains sibling routes and comments', () => {
    // DeepSeek Harness keeps every provider under one `llm-pi-ai.providers`
    // dict. The marked-block YAML merge removes whole top-level keys it
    // re-emits, which here would delete the user's other providers; the
    // structured merge must touch only the path it sets.
    const existing = [
      '# my settings',
      'llm-pi-ai:',
      '  providers:',
      '    anthropic:',
      '      # keep me',
      '      apiKeyEnv: ANTHROPIC_API_KEY',
      '    librepool:',
      '      baseURL: http://old:1/v1',
      '      models:',
      '        - id: stale',
      'agent-default-model:',
      '  provider: anthropic',
      '  model: claude-sonnet-4-5',
      '  reasoningEffort: high',
      'other: { a: 1 }',
      '',
    ].join('\n');
    const file = {
      path: '/tmp/settings.yaml',
      format: 'yaml' as const,
      value: {
        'llm-pi-ai': {
          providers: {
            librepool: {
              baseURL: 'http://localhost:3001/v1',
              models: [{ id: 'auto' }],
            },
          },
        },
        'agent-default-model': {
          provider: 'librepool',
          model: 'auto',
          reasoningEffort: undefined,
        },
      },
    };
    const once = renderFile(file, existing);
    expect(once).toContain('# my settings');
    expect(once).toContain('# keep me');
    expect(once).toContain('apiKeyEnv: ANTHROPIC_API_KEY');
    expect(once).toContain('baseURL: http://localhost:3001/v1');
    expect(once).not.toContain('http://old:1/v1');
    expect(once).not.toContain('stale');
    expect(once).toContain('provider: librepool');
    expect(once).not.toContain('reasoningEffort');
    expect(once).toContain('other: { a: 1 }');
    expect(renderFile(file, once)).toBe(once);
  });

  it('renders structured YAML from an empty or comment-only document', () => {
    const file = {
      path: '/tmp/settings.yaml',
      format: 'yaml' as const,
      value: { a: { b: [1, 2] }, c: undefined },
    };
    expect(renderFile(file, '')).toBe('a:\n  b:\n    - 1\n    - 2\n');
    expect(renderFile(file, '# only a comment\n')).toContain('a:\n  b:\n    - 1\n    - 2\n');
  });

  it('refuses to merge structured YAML into a document it cannot parse', () => {
    const file = {
      path: '/tmp/settings.yaml',
      format: 'yaml' as const,
      value: { a: 1 },
    };
    expect(() => renderFile(file, 'a: [1, 2\n')).toThrow(/cannot be parsed/);
    expect(() => renderFile(file, '- just\n- a list\n')).toThrow(/not a mapping/);
  });

  it('replaces conflicting Codex TOML settings and retains unrelated tables', () => {
    const existing = [
      '# personal config',
      'model = "old"',
      'model_provider = "old"',
      '',
      '[model_providers.librepool]',
      'name = "Old"',
      'base_url = "https://old.invalid/v1"',
      '',
      '[mcp_servers.personal]',
      'command = "keep-me"',
      '',
    ].join('\n');
    const generated = [
      '# librepool:start',
      'model = "coder"',
      'model_provider = "librepool"',
      '',
      '[model_providers.librepool]',
      'name = "LibrePool"',
      'base_url = "http://localhost:3000/v1"',
      '# librepool:end',
      '',
    ].join('\n');
    const first = renderFile({
      path: '/unused',
      format: 'toml',
      content: generated,
    }, existing);
    const second = renderFile({
      path: '/unused',
      format: 'toml',
      content: generated,
    }, first);
    expect(second).toBe(first);
    expect(first).toContain('# personal config');
    expect(first).toContain('[mcp_servers.personal]\ncommand = "keep-me"');
    expect(first.match(/^model =/gm)).toHaveLength(1);
    expect(first.match(/^\[model_providers\.librepool\]$/gm)).toHaveLength(1);
  });

  it('keeps what a user added to the LibrePool provider table when setup runs again', () => {
    const existing = [
      'model = "old"',
      '',
      '[model_providers.librepool]',
      'name = "Old"',
      '"base_url" = "https://old.invalid/v1"',
      '# my gateway',
      'model_catalog_url = "x"',
      'query_params = [',
      '  "a",',
      ']',
      '',
      '# my servers',
      '[mcp_servers.personal]',
      'command = "keep-me"',
      '',
    ].join('\n');
    const file = {
      path: '/unused',
      format: 'toml' as const,
      content: [
        '# librepool:start',
        '[model_providers.librepool]',
        'name = "LibrePool"',
        'base_url = "http://localhost:3000/v1"',
        '',
        '[profiles.work]',
        'model_provider = "librepool"',
        '# librepool:end',
        '',
      ].join('\n'),
    };
    const first = renderFile(file, existing);
    const table = first.split('[model_providers.librepool]\n')[1].split('\n[')[0];
    expect(table).toContain('# my gateway\nmodel_catalog_url = "x"\nquery_params = [\n  "a",\n]');
    expect(table).toContain('base_url = "http://localhost:3000/v1"');
    expect(first).not.toContain('old.invalid');
    expect(first).not.toContain('name = "Old"');
    expect(first).toContain('[mcp_servers.personal]\ncommand = "keep-me"');
    expect(first).toContain('# my servers');
    expect(renderFile(file, first)).toBe(first);
  });

  it('keeps a user\'s multi-line TOML values whole, whatever their lines look like', () => {
    const rootValue = ['developer_instructions = """', 'model = "inside a string"', '"""'].join('\n');
    const userValues = [
      'env_key_instructions = """',
      'name = not a key',
      '[not.a.table]',
      '# not a comment',
      'an escaped \\""" does not close it',
      '"""',
      'nested = [',
      '["a"]',
      ']',
      "windows_path = '''C:\\'''",
    ].join('\n');
    const existing = [
      rootValue,
      '',
      '[model_providers.librepool]',
      userValues,
      'name = "Old"',
      '',
      '[mcp_servers.personal]',
      'command = "keep-me"',
      '',
    ].join('\n');
    const file = {
      path: '/unused',
      format: 'toml' as const,
      content: [
        '# librepool:start',
        'model = "coder"',
        '',
        '[model_providers.librepool]',
        'name = "LibrePool"',
        '# librepool:end',
        '',
      ].join('\n'),
    };
    const first = renderFile(file, existing);
    expect(first).toContain(rootValue);
    expect(first).toContain(`name = "LibrePool"\n${userValues}\n`);
    expect(first).toContain('\n\n[mcp_servers.personal]\ncommand = "keep-me"');
    expect(first).toContain('model = "coder"');
    expect(first).not.toContain('name = "Old"');
    expect(renderFile(file, first)).toBe(first);
  });

  it.each([
    '[model_providers.librepool] # mine',
    '  [ model_providers . librepool ]',
    '[model_providers."librepool"]',
  ])('recognises the LibrePool table written as `%s`', (header) => {
    const file = {
      path: '/unused',
      format: 'toml' as const,
      content: '# librepool:start\n[model_providers.librepool]\nname = "LibrePool"\n# librepool:end\n',
    };
    const merged = renderFile(file, `[mcp_servers.personal]\ncommand = "keep-me"\n\n${header}\nname = "Old"\nkept = 1\n`);
    expect(merged.match(/model_providers/g)).toHaveLength(1);
    expect(merged).toContain('name = "LibrePool"\nkept = 1\n');
    expect(merged).not.toContain('name = "Old"');
  });

  it('finds a [[providers]] entry\'s name after a multi-line array', () => {
    const generated = '[[providers]]\nname = "librepool"\nbase_url = "http://localhost:3000/v1"\n';
    const existing = '[[providers]]\nstops = [\n  ["a"]\n]\nname = "librepool"\nbase_url = "https://old.invalid"\n';
    const merged = renderFile({ path: '/unused', format: 'toml', content: generated }, existing);
    expect(merged.match(/^\[\[providers\]\]$/gm)).toHaveLength(1);
    expect(merged).not.toContain('old.invalid');
  });

  it('keeps generated root TOML keys in the root region when the file ends in a table', () => {
    const existing = [
      '# personal config',
      'sandbox_mode = "workspace-write"',
      '',
      '[mcp_servers.personal]',
      'command = "keep-me"',
      'args = ["--serve"]',
      '',
    ].join('\n');
    const generated = [
      '# librepool:start',
      'model = "coder"',
      'model_provider = "librepool"',
      '',
      '[model_providers.librepool]',
      'name = "LibrePool"',
      'base_url = "http://localhost:3000/v1"',
      '# librepool:end',
      '',
    ].join('\n');
    const first = renderFile({
      path: '/unused',
      format: 'toml',
      content: generated,
    }, existing);
    const second = renderFile({
      path: '/unused',
      format: 'toml',
      content: generated,
    }, first);
    expect(second).toBe(first);

    // Root-level keys must appear BEFORE the first table header, otherwise
    // TOML assigns them to that table.
    const lines = first.split('\n');
    const firstHeader = lines.findIndex(line => /^\[[^\]]+\]$/.test(line));
    const modelLine = lines.findIndex(line => line === 'model = "coder"');
    const providerLine = lines.findIndex(line => line === 'model_provider = "librepool"');
    expect(firstHeader).toBeGreaterThan(-1);
    expect(modelLine).toBeGreaterThan(-1);
    expect(modelLine).toBeLessThan(firstHeader);
    expect(providerLine).toBeGreaterThan(-1);
    expect(providerLine).toBeLessThan(firstHeader);
    expect(first).toContain('sandbox_mode = "workspace-write"');
    expect(first).toContain('[mcp_servers.personal]\ncommand = "keep-me"\nargs = ["--serve"]');
    expect(first).toContain('[model_providers.librepool]');
  });

  it('only strips root TOML keys that the generated root region sets', () => {
    const existing = [
      'name = "my personal codex"',
      'model = "old"',
      '',
      '[mcp_servers.personal]',
      'command = "keep-me"',
      '',
    ].join('\n');
    const generated = [
      '# librepool:start',
      'model = "coder"',
      '',
      '[model_providers.librepool]',
      'name = "LibrePool"',
      '# librepool:end',
      '',
    ].join('\n');
    const first = renderFile({
      path: '/unused',
      format: 'toml',
      content: generated,
    }, existing);
    // The generated TABLE sets `name`, but the user's ROOT-level `name` is a
    // different key and must survive.
    expect(first).toContain('name = "my personal codex"');
    expect(first.match(/^model =/gm)).toHaveLength(1);
    expect(first).toContain('model = "coder"');
  });

  it('does not write any file when a later file in the batch fails to merge', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const good = path.join(directory, 'good.json');
    const bad = path.join(directory, 'bad.json');
    fs.writeFileSync(bad, '{ this is not json');
    expect(() => applyGeneratedFiles([
      { path: good, format: 'json', value: { enabled: true } },
      { path: bad, format: 'json', value: { enabled: true } },
    ], false)).toThrow('cannot be parsed safely');
    expect(fs.existsSync(good)).toBe(false);
    expect(fs.readFileSync(bad, 'utf8')).toBe('{ this is not json');
  });

  it('merges an AtomCode config: root key above existing tables, other providers kept', () => {
    // A user with a DeepSeek provider already configured runs setup-atomcode:
    // `default_provider` must land in the root region (a key appended after
    // `[providers.deepseek]` would become that table's key), the deepseek
    // table must survive, and a stale `[providers.librepool]` is replaced.
    const existing = [
      'default_provider = "deepseek"',
      'auto_update = true',
      '',
      '[providers.deepseek]',
      'type = "openai"',
      'api_key = "sk-keep"',
      'model = "deepseek-chat"',
      '',
      '[providers.librepool]',
      'type = "openai"',
      'model = "stale-model"',
      '',
    ].join('\n');
    const generated = [
      'default_provider = "librepool"',
      '',
      '[providers.librepool]',
      'type = "openai"',
      'base_url = "http://localhost:3000/v1"',
      'api_key = "librepool-test-key"',
      'model = "fast-coder"',
      'context_window = 131072',
    ].join('\n');
    const merged = renderFile({ path: '/unused', format: 'toml', content: generated }, existing);
    const lines = merged.split('\n');
    const firstTable = lines.findIndex(line => line.startsWith('['));
    expect(lines.slice(0, firstTable)).toContain('default_provider = "librepool"');
    expect(lines.slice(0, firstTable)).toContain('auto_update = true');
    expect(merged.match(/^default_provider =/gm)).toHaveLength(1);
    expect(merged).toContain('[providers.deepseek]\ntype = "openai"\napi_key = "sk-keep"');
    expect(merged.match(/^\[providers\.librepool\]$/gm)).toHaveLength(1);
    expect(merged).not.toContain('stale-model');
    expect(merged).toContain('context_window = 131072');
    expect(renderFile({ path: '/unused', format: 'toml', content: generated }, merged)).toBe(merged);
  });

  it('merges a Reasonix config: replaces only the [[providers]] entry with the same name', () => {
    // Reasonix keeps every endpoint as a `[[providers]]` array entry. A rerun
    // must swap the stale librepool entry (and its sub-table) for the new one
    // and leave the deepseek entry, the [desktop] table and root keys alone.
    const existing = [
      'config_version = 1',
      'default_model = "deepseek/deepseek-flash"',
      '',
      '[desktop]',
      'provider_access = ["deepseek"]',
      '',
      '[[providers]]',
      'name        = "deepseek"',
      'kind        = "openai"',
      'api_key_env = "DEEPSEEK_API_KEY"',
      '',
      '[[providers]]',
      "name = 'librepool'",
      'base_url = "http://stale:9/v1"',
      '',
      '[providers.model_overrides]',
      'stale = { context_window = 1 }',
      '',
      '[[plugins]]',
      'name = "librepool"',
      'command = "keep-me"',
      '',
    ].join('\n');
    const generated = [
      'default_model = "librepool/auto"',
      '',
      '[[providers]]',
      'name = "librepool"',
      'kind = "openai"',
      'base_url = "http://localhost:3001/v1"',
      'models = ["auto"]',
    ].join('\n');
    const merged = renderFile({ path: '/unused', format: 'toml', content: generated }, existing);
    const lines = merged.split('\n');
    const firstTable = lines.findIndex(line => line.startsWith('['));
    expect(lines.slice(0, firstTable)).toContain('default_model = "librepool/auto"');
    expect(lines.slice(0, firstTable)).toContain('config_version = 1');
    expect(merged.match(/^default_model =/gm)).toHaveLength(1);
    expect(merged).toContain('[desktop]\nprovider_access = ["deepseek"]');
    expect(merged).toContain('name        = "deepseek"\nkind        = "openai"');
    expect(merged).toContain('[[plugins]]\nname = "librepool"\ncommand = "keep-me"');
    expect(merged.match(/^\[\[providers\]\]$/gm)).toHaveLength(2);
    expect(merged).not.toContain('stale');
    expect(merged).toContain('base_url = "http://localhost:3001/v1"');
    expect(renderFile({ path: '/unused', format: 'toml', content: generated }, merged)).toBe(merged);
  });

  it('creates a timestamped backup before replacing a real file', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const target = path.join(directory, 'config.toml');
    fs.writeFileSync(target, 'user_setting = true\n');
    const result = applyGeneratedFile({
      path: target,
      format: 'toml',
      content: '# librepool:start\nmodel = "auto"\n# librepool:end\n',
    }, false);
    expect(result.backupPath).toBeTruthy();
    expect(fs.readFileSync(result.backupPath!, 'utf8')).toBe('user_setting = true\n');
    expect(fs.readFileSync(target, 'utf8')).toContain('user_setting = true');
    expect(fs.readFileSync(target, 'utf8')).toContain('model = "auto"');
  });

  it('merges Cordis profile overlays by id and keeps other providers and comments', () => {
    const file = { format: 'yaml-entries' as const, path: 'cordis.patch.yml',
      value: { 'llm-pi-ai': { providers: { librepool: { apiKeyEnv: 'LIBREPOOL_API_KEY' } } } } };
    const existing = '# user overlay\n- id: llm-pi-ai\n  config:\n    providers:\n      existing: {apiKeyEnv: KEEP}\n- id: hmr\n  disabled: true\n';
    const rendered = renderFile(file, existing);
    expect(rendered).toContain('# user overlay');
    expect(rendered).toContain('KEEP');
    expect(rendered).toContain('disabled: true');
    expect(rendered).toContain('LIBREPOOL_API_KEY');
    expect(renderFile(file, rendered)).toBe(rendered);
    expect(() => renderFile(file, 'other: mapping')).toThrow('Expected a YAML patch sequence');
  });

  it('restores earlier files if a later replacement fails, and a retry succeeds', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const files = ['existing', 'new', 'locked'].map(name => ({
      path: path.join(directory, name), format: 'env' as const, sensitive: true, content: 'KEY=new\n',
    }));
    fs.writeFileSync(files[0].path, 'KEY=old\n');
    const renameSync = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === files[2].path) throw new Error('file locked');
      renameSync(from, to);
    });
    // A fresh copy destination is created under the process umask on some
    // platforms; strip the mode after copying to reproduce that (#664).
    const copyFileSync = fs.copyFileSync;
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      copyFileSync(from, to, mode);
      if (String(to).includes('.librepool-')) fs.chmodSync(to, 0o644);
    });
    try {
      expect(() => applyGeneratedFiles(files, false)).toThrow('file locked');
    } finally { rename.mockRestore(); copy.mockRestore(); }
    expect(fs.readFileSync(files[0].path, 'utf8')).toBe('KEY=old\n');
    // The restore must keep the sensitive file's 0600 mode instead of letting
    // the rollback copy produce a world-readable file (#664).
    expect(fs.statSync(files[0].path).mode & 0o777).toBe(0o600);
    expect(fs.existsSync(files[1].path)).toBe(false);
    expect(fs.existsSync(files[2].path)).toBe(false);
    expect(fs.readdirSync(directory).some(file => file.endsWith('.tmp'))).toBe(false);
    expect(applyGeneratedFiles(files, false).every(file => file.changed)).toBe(true);
  });

  it('keeps the original error and restores the rest when one rollback destination is unreadable (#277)', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const unreadable = path.join(directory, 'unreadable');
    const healthy = path.join(directory, 'healthy');
    const locked = path.join(directory, 'locked');
    const files = [unreadable, healthy, locked].map(name => ({
      path: name, format: 'env' as const, content: 'KEY=new\n',
    }));
    for (const file of files) fs.writeFileSync(file.path, 'KEY=old\n');
    const unreadableReal = fs.realpathSync(unreadable);
    const lockedReal = fs.realpathSync(locked);

    const renameSync = fs.renameSync;
    const readFileSync = fs.readFileSync;
    let commitFailed = false;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === lockedReal) {
        commitFailed = true;
        throw Object.assign(new Error('file locked'), { code: 'EBUSY' });
      }
      renameSync(from, to);
    });
    const read = vi.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (commitFailed && file === unreadableReal) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
      return (readFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);
    let thrown: unknown;
    try {
      applyGeneratedFiles(files, false);
    } catch (error) {
      thrown = error;
    } finally {
      rename.mockRestore();
      read.mockRestore();
    }

    expect(thrown).toBeInstanceOf(Error);
    const message = (thrown as Error).message;
    expect(message).toContain('file locked');
    expect(message).toContain(unreadable);
    expect(message).toContain('backup kept at');
    // The healthy file was still restored after the unreadable entry.
    expect(fs.readFileSync(healthy, 'utf8')).toBe('KEY=old\n');
    expect(fs.readFileSync(locked, 'utf8')).toBe('KEY=old\n');
    // The unreadable destination's backup remains available for recovery.
    const backups = fs.readdirSync(directory).filter(file => path.join(directory, file).startsWith(unreadable + '.backup-'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(directory, backups[0]!), 'utf8')).toBe('KEY=old\n');
  });

  it('continues rollback after a restore operation itself fails (#277)', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const first = path.join(directory, 'first');
    const second = path.join(directory, 'second');
    const locked = path.join(directory, 'locked');
    const files = [first, second, locked].map(name => ({
      path: name, format: 'env' as const, content: 'KEY=new\n',
    }));
    for (const file of files) fs.writeFileSync(file.path, 'KEY=old\n');
    const lockedReal = fs.realpathSync(locked);

    const copyFileSync = fs.copyFileSync;
    let commitFailed = false;
    const renameSync = fs.renameSync;
    const rename = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === lockedReal) {
        commitFailed = true;
        throw new Error('file locked');
      }
      renameSync(from, to);
    });
    const copy = vi.spyOn(fs, 'copyFileSync').mockImplementation((from, to, mode) => {
      if (commitFailed && String(from).startsWith(second + '.backup-')) throw new Error('backup unreadable');
      return copyFileSync(from, to, mode);
    });
    let thrown: unknown;
    try {
      applyGeneratedFiles(files, false);
    } catch (error) {
      thrown = error;
    } finally {
      rename.mockRestore();
      copy.mockRestore();
    }

    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain('file locked');
    expect((thrown as Error).message).toContain(second);
    expect((thrown as Error).message).toContain('backup unreadable');
    // The first file is restored even though restoring the second failed.
    expect(fs.readFileSync(first, 'utf8')).toBe('KEY=old\n');
    expect(fs.readFileSync(locked, 'utf8')).toBe('KEY=old\n');
  });

  // #1203: a dotfiles setup links first and lets the tool create the target, so
  // a dangling symlink must be followed instead of being replaced by a file.
  it('writes through a dangling relative symlink and keeps the link', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const target = path.join(directory, 'dotfiles', 'nested', 'config.toml');
    const link = path.join(directory, 'config.toml');
    fs.symlinkSync(path.join('dotfiles', 'nested', 'config.toml'), link);
    const result = applyGeneratedFile({ path: link, format: 'toml', content: 'model = "x"\n' }, false);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(link)).toBe(path.join('dotfiles', 'nested', 'config.toml'));
    expect(fs.readFileSync(target, 'utf8')).toBe('model = "x"\n');
    expect(result.changed).toBe(true);
    expect(result.previous).toBe('');
  });

  it('writes through a symlink whose target already exists', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const target = path.join(directory, 'dotfiles', 'config.toml');
    const link = path.join(directory, 'config.toml');
    fs.mkdirSync(path.dirname(target));
    fs.writeFileSync(target, 'model = "old"\n');
    fs.symlinkSync(target, link);
    applyGeneratedFile({ path: link, format: 'toml', content: 'model = "new"\n' }, false);
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toContain('model = "new"');
  });

  it('does not write in dry-run mode', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-cli-'));
    temporary.push(directory);
    const target = path.join(directory, 'new.json');
    const result = applyGeneratedFile({
      path: target,
      format: 'json',
      value: { enabled: true },
    }, true);
    expect(result.changed).toBe(true);
    expect(fs.existsSync(target)).toBe(false);
  });

  // #1204: a BOM is not document content, but every parser here read it as one
  // (jsonc-parser rejected the JSON, the line-based YAML merges duplicated the
  // first key because it no longer started with `key:`).
  describe('existing files that start with a UTF-8 BOM', () => {
    const bom = '\uFEFF';

    it('merges JSON without rejecting the file or keeping the BOM', () => {
      const file = { path: '/unused/settings.json', format: 'json' as const, value: { key: 'new' } };
      const merged = renderFile(file, `${bom}{\n  "key": "old",\n  "keep": true\n}\n`);
      expect(merged).toBe('{\n  "key": "new",\n  "keep": true\n}\n');
      expect(renderFile(file, merged)).toBe(merged);
    });

    it('merges a marked YAML block without duplicating its first key', () => {
      const file = {
        path: '/unused/config.yaml',
        format: 'yaml' as const,
        content: '# librepool:start\nGOOSE_PROVIDER: librepool\n# librepool:end\n',
      };
      const merged = renderFile(file, `${bom}GOOSE_PROVIDER: old\nkeep: true\n`);
      expect(merged).not.toContain(bom);
      expect(merged.match(/^GOOSE_PROVIDER:/gm)).toHaveLength(1);
      expect(merged).toContain('GOOSE_PROVIDER: librepool');
      expect(merged).toContain('keep: true');
      expect(renderFile(file, merged)).toBe(merged);
    });

    it('merges a Continue YAML list without duplicating the header keys', () => {
      const existing = `${bom}name: Personal\nversion: 2.0.0\nschema: v1\nmodels: []\nrules:\n  - Keep this rule\n`;
      const merged = renderFile(continueFile, existing);
      expect(merged).not.toContain(bom);
      expect(merged.match(/^name:/gm)).toHaveLength(1);
      expect(merged.match(/^models:/gm)).toHaveLength(1);
      const config = parseYaml(merged);
      expect(config.name).toBe('Personal');
      expect(config.models.map((model: { name: string }) => model.name)).toEqual(['LibrePool']);
      expect(renderFile(continueFile, merged)).toBe(merged);
    });

    it('merges structured YAML and TOML', () => {
      const yamlFile = {
        path: '/unused/settings.yaml',
        format: 'yaml' as const,
        value: { 'llm-pi-ai': { providers: { librepool: { baseURL: 'http://localhost:3001/v1' } } } },
      };
      const yaml = renderFile(yamlFile, `${bom}# mine\nllm-pi-ai:\n  other: 1\n`);
      expect(yaml).not.toContain(bom);
      expect(yaml).toContain('# mine');
      expect(yaml).toContain('other: 1');
      expect(yaml).toContain('baseURL: http://localhost:3001/v1');
      expect(renderFile(yamlFile, yaml)).toBe(yaml);

      const tomlFile = {
        path: '/unused/config.toml',
        format: 'toml' as const,
        content: '[model_providers.librepool]\nname = "LibrePool"\n',
      };
      const toml = renderFile(tomlFile, `${bom}model = "old"\n\n[model_providers.librepool]\nname = "Old"\n`);
      expect(toml).not.toContain(bom);
      expect(toml.match(/^\[model_providers\.librepool\]$/gm)).toHaveLength(1);
      expect(toml).toContain('name = "LibrePool"');
      expect(toml).not.toContain('name = "Old"');
      expect(renderFile(tomlFile, toml)).toBe(toml);
    });
  });
});

describe('printDryRunDiff (#481)', () => {
  const result = (previous: string, rendered: string) => ({
    path: '/unused/settings.json', changed: previous !== rendered, previous, rendered,
  });

  it('shows only the appended lines when the old file is a prefix', () => {
    expect(printDryRunDiff(result('a\nb', 'a\nb\nc'))).toBe(
      '--- /unused/settings.json\n+++ /unused/settings.json\n@@ line 3 @@\n+c',
    );
  });

  it('shows the removed lines when text is deleted at the end', () => {
    expect(printDryRunDiff(result('a\nb\nc', 'a\nb'))).toBe(
      '--- /unused/settings.json\n+++ /unused/settings.json\n@@ line 3 @@\n-c',
    );
  });

  it('renders no -/+ lines for identical files', () => {
    expect(printDryRunDiff(result('a\nb', 'a\nb'))).toBe(
      '--- /unused/settings.json\n+++ /unused/settings.json\n@@ line 3 @@',
    );
  });
});
