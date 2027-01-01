import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@librepool/shared/types.js';
import { DEFAULT_COMPRESSION_CONFIG } from '../../../services/compression/config.js';
import { compressRequest } from '../../../services/compression/pipeline.js';
import type { CompressionConfig } from '../../../services/compression/types.js';

function toolfilterConfig(trustProjectFilters: boolean): CompressionConfig {
  return {
    ...DEFAULT_COMPRESSION_CONFIG,
    mode: 'aggressive',
    engines: Object.fromEntries(
      Object.entries(DEFAULT_COMPRESSION_CONFIG.engines).map(([id, value]) => [
        id,
        { ...value, enabled: id === 'toolfilter' },
      ]),
    ),
    trustProjectFilters,
    prefixFreeze: false,
  };
}

function toolMessages(marker: string, dropPrefix: string): ChatMessage[] {
  return [
    {
      role: 'assistant',
      content: '',
      tool_calls: [
        { id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{}' } },
      ],
    },
    {
      role: 'tool',
      tool_call_id: 'call_1',
      content: [
        marker,
        `${dropPrefix} first payload line`,
        'keep this line of output',
        `${dropPrefix} second payload line`,
        `${dropPrefix} third payload line`,
      ].join('\n'),
    },
  ];
}

function rule(id: string, marker: string, dropPrefix: string): string {
  return JSON.stringify({
    id,
    detect: { toolNames: ['bash'], content: [`^${marker}$`] },
    dropLines: [{ pattern: `^${dropPrefix}` }],
  });
}

// Rule with invalid keepLines regex - should be treated as having no keep filter
function ruleWithBadKeepLines(id: string, marker: string): string {
  return JSON.stringify({
    id,
    detect: { toolNames: ['bash'], content: [`^${marker}$`] },
    keepLines: ['(unclosed'],  // Invalid regex - unclosed character class
  });
}

// Rule with invalid dropLines pattern - drop pattern is invalid
function ruleWithBadDropPattern(id: string, marker: string): string {
  return JSON.stringify({
    id,
    detect: { toolNames: ['bash'], content: [`^${marker}$`] },
    dropLines: [{ pattern: '(unclosed' }],
  });
}

// Rule with invalid dropLines.unless pattern - pattern valid, unless invalid
function ruleWithBadDropUnless(id: string, marker: string): string {
  return JSON.stringify({
    id,
    detect: { toolNames: ['bash'], content: [`^${marker}$`] },
    dropLines: [{ pattern: '^DROP', unless: '(unclosed' }],
  });
}

function outputOf(messages: ChatMessage[]): string {
  return String(messages[1].content);
}

describe('custom compression filters reload', () => {
  const originalCwd = process.cwd();
  const originalHome = process.env.HOME;
  let root = '';
  let home = '';

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-filters-'));
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'librepool-home-'));
    process.env.HOME = home;
    process.chdir(root);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('reloads a user filter file after an edit without a restart and skips reads when unchanged', () => {
    const dir = path.join(home, '.librepool', 'filters');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'custom.json');
    fs.writeFileSync(file, rule('custom-alpha', 'ALPHA_START', 'ALPHA_DROP'));

    const readSpy = vi.spyOn(fs, 'readFileSync');
    const first = compressRequest(toolMessages('ALPHA_START', 'ALPHA_DROP'), {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    expect(outputOf(first.messages)).toContain('ALPHA_START');
    expect(outputOf(first.messages)).not.toContain('ALPHA_DROP');

    readSpy.mockClear();
    const unchanged = compressRequest(toolMessages('ALPHA_START', 'ALPHA_DROP'), {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    expect(outputOf(unchanged.messages)).not.toContain('ALPHA_DROP');
    expect(readSpy.mock.calls.some(([target]) => String(target).includes(home))).toBe(false);

    fs.writeFileSync(file, rule('custom-beta', 'BETA_START', 'BETA_DROP'));
    const second = compressRequest(toolMessages('BETA_START', 'BETA_DROP'), {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    expect(outputOf(second.messages)).toContain('BETA_START');
    expect(outputOf(second.messages)).not.toContain('BETA_DROP');
    expect(readSpy.mock.calls.some(([target]) => String(target).includes(home))).toBe(true);
  });

  it('reloads the project filter file when trusted and it changes', () => {
    const file = path.join(root, '.librepool', 'filters.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, rule('project-gamma', 'GAMMA_START', 'GAMMA_DROP'));

    const first = compressRequest(toolMessages('GAMMA_START', 'GAMMA_DROP'), {
      config: toolfilterConfig(true),
      recordStats: false,
    });
    expect(outputOf(first.messages)).toContain('GAMMA_START');
    expect(outputOf(first.messages)).not.toContain('GAMMA_DROP');

    fs.writeFileSync(file, rule('project-delta', 'DELTA_START', 'DELTA_DROP'));
    const second = compressRequest(toolMessages('DELTA_START', 'DELTA_DROP'), {
      config: toolfilterConfig(true),
      recordStats: false,
    });
    expect(outputOf(second.messages)).toContain('DELTA_START');
    expect(outputOf(second.messages)).not.toContain('DELTA_DROP');
  });

  it('rejects custom rules with invalid regexes and preserves content', () => {
    // Issue #1066: invalid keepLines regex should not drop all content
    const dir = path.join(home, '.librepool', 'filters');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'bad-keep.json');
    fs.writeFileSync(file, ruleWithBadKeepLines('bad-keep', 'BASH_RESULT'));

    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function' as const, function: { name: 'bash', arguments: '{}' } },
        ],
      },
      {
        role: 'tool' as const,
        tool_call_id: 'call_1',
        content: [
          'BASH_RESULT',
          ...Array.from({ length: 30 }, (_, i) => `This is output line ${i}`),
        ].join('\n'),
      },
    ];

    const result = compressRequest(messages, {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    expect(outputOf(result.messages)).not.toBe('');
    expect(outputOf(result.messages)).toContain('BASH_RESULT');
    expect(outputOf(result.messages)).toContain('This is output line');
  });

  it('rejects custom rules with invalid dropLines pattern', () => {
    // Invalid dropLines.pattern should cause rule to be rejected entirely
    const dir = path.join(home, '.librepool', 'filters');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'bad-drop.json');
    fs.writeFileSync(file, ruleWithBadDropPattern('bad-drop', 'DROP_RESULT'));

    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function' as const, function: { name: 'bash', arguments: '{}' } },
        ],
      },
      {
        role: 'tool' as const,
        tool_call_id: 'call_1',
        content: [
          'DROP_RESULT',
          'DROP first payload line',
          'keep this line of output',
        ].join('\n'),
      },
    ];

    const result = compressRequest(messages, {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    // Without the fix (or with invalid regex rejected), the rule is not applied
    // and content passes through unchanged
    expect(outputOf(result.messages)).toContain('DROP_RESULT');
    expect(outputOf(result.messages)).toContain('DROP first payload line');
    expect(outputOf(result.messages)).toContain('keep this line of output');
  });

  it('rejects custom rules with invalid dropLines.unless pattern', () => {
    // Invalid dropLines.unless should cause rule to be rejected entirely
    const dir = path.join(home, '.librepool', 'filters');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'bad-drop-unless.json');
    fs.writeFileSync(file, ruleWithBadDropUnless('bad-drop-unless', 'UNLESS_RESULT'));

    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function' as const, function: { name: 'bash', arguments: '{}' } },
        ],
      },
      {
        role: 'tool' as const,
        tool_call_id: 'call_1',
        content: [
          'UNLESS_RESULT',
          'DROP first payload line',
          'keep this line of output',
        ].join('\n'),
      },
    ];

    const result = compressRequest(messages, {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    // Without the fix (or with invalid regex rejected), the rule is not applied
    // and content passes through unchanged
    expect(outputOf(result.messages)).toContain('UNLESS_RESULT');
    expect(outputOf(result.messages)).toContain('DROP first payload line');
    expect(outputOf(result.messages)).toContain('keep this line of output');
  });

  it('rejects custom rules with invalid dropLines when pattern is invalid (does not validate unless)', () => {
    // When dropLines.pattern is invalid, dropLines.unless is not validated due to short-circuit.
    // This is correct behavior: rule is rejected anyway, no need to check unless.
    const dir = path.join(home, '.librepool', 'filters');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'both-invalid.json');
    // Both pattern and unless are invalid regexes, but pattern is checked first
    // If pattern were valid, the rule would be rejected due to invalid unless
    fs.writeFileSync(file, JSON.stringify({
      id: 'both-invalid',
      detect: { toolNames: ['bash'], content: ['^BOTH_INVALID$'] },
      dropLines: [{ pattern: '(unclosed', unless: '(also-unclosed' }],
    }));

    const messages = [
      {
        role: 'assistant' as const,
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function' as const, function: { name: 'bash', arguments: '{}' } },
        ],
      },
      {
        role: 'tool' as const,
        tool_call_id: 'call_1',
        content: ['BOTH_INVALID', 'some output'].join('\n'),
      },
    ];

    const result = compressRequest(messages, {
      config: toolfilterConfig(false),
      recordStats: false,
    });
    // Rule is rejected due to invalid pattern, content passes through
    expect(outputOf(result.messages)).toContain('BOTH_INVALID');
    expect(outputOf(result.messages)).toContain('some output');
  });
});
