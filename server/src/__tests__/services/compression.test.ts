import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@librepool/shared/types.js';
import { initDb } from '../../db/index.js';
import {
  DEFAULT_COMPRESSION_CONFIG,
  getCompressionConfig,
  parseCompressionDirective,
  resolveCompressionMode,
  setCompressionConfig,
} from '../../services/compression/config.js';
import { checkFidelity } from '../../services/compression/fidelity-gate.js';
import {
  extractProtectedValues,
  hasProtectedSpan,
  mergeProtectedSpans,
  scanProtectedSpans,
  transformUnprotectedText,
} from '../../services/compression/preservation.js';
import {
  compressRequest,
  _clearPrefixFreezeForTesting,
} from '../../services/compression/pipeline.js';
import {
  decodeJsonTables,
  encodeJsonTable,
} from '../../services/compression/engines/jsoncompact.js';
import { clearCompressionStats, getCompressionStats } from '../../services/compression/stats.js';
import { collapseRuns, ERROR_GUARD_RE, compiledRule } from '../../services/compression/engines/toolfilter.js';
import { BUILTIN_FILTERS } from '../../services/compression/engines/filter-definitions.js';
import type { CompressionConfig, CompressionMode } from '../../services/compression/types.js';
import goldenCorpus from '../fixtures/compression-golden.json';
import { computeCacheKey } from '../../services/cache.js';

function config(mode: CompressionMode, patch: Partial<CompressionConfig> = {}): CompressionConfig {
  return {
    ...DEFAULT_COMPRESSION_CONFIG,
    ...patch,
    mode,
    engines: Object.fromEntries(
      Object.entries(DEFAULT_COMPRESSION_CONFIG.engines).map(([id, value]) => [id, { ...value }]),
    ),
  };
}

function msg(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role, content, ...extra };
}

describe('toolfilter regex cache (#498)', () => {
  it('compiles a rule once and reuses it across messages', () => {
    const rule = BUILTIN_FILTERS.find(r => r.id === 'git-status')!;
    expect(compiledRule(rule)).toBe(compiledRule(rule));
  });
});

describe('compression configuration', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.LIBREPOOL_COMPRESSION;
    initDb(':memory:');
  });

  it('uses setting → env → off precedence and persists complete engine defaults', () => {
    process.env.LIBREPOOL_COMPRESSION = 'lossless';
    expect(getCompressionConfig().mode).toBe('lossless');
    const saved = setCompressionConfig({
      mode: 'standard',
      engines: { toolfilter: { enabled: true, intensity: 'aggressive' } },
    });
    expect(saved.mode).toBe('standard');
    expect(saved.engines.toolfilter.intensity).toBe('aggressive');
    expect(saved.engines.dedup.enabled).toBe(true);
  });

  it('treats global off as a master switch and only lets headers lower the mode', () => {
    expect(resolveCompressionMode(config('off'), parseCompressionDirective('aggressive'))).toBe('off');
    expect(resolveCompressionMode(config('aggressive'), parseCompressionDirective('lossless'))).toBe('lossless');
    expect(resolveCompressionMode(config('lossless'), parseCompressionDirective('aggressive'))).toBe('lossless');
    expect(resolveCompressionMode(config('standard'), parseCompressionDirective('off'))).toBe('off');
    expect(resolveCompressionMode(config('standard'), parseCompressionDirective('on'))).toBe('standard');
  });
});

describe('preservation and fidelity gate', () => {
  it('finds and merges overlapping protected spans idempotently', () => {
    const text = [
      'See https://example.com/api/v1 and /tmp/output.json.',
      '```ts',
      'const retries = 3;',
      '```',
      '@@ -1,3 +1,4 @@',
      'Error: failed at 42',
      '    at run (/app/index.js:10:2)',
    ].join('\n');
    const once = scanProtectedSpans(text);
    const twice = mergeProtectedSpans(once);
    expect(twice).toEqual(once);
    expect(extractProtectedValues(text, 'number')).toEqual(expect.arrayContaining(['3', '-1', '+1', '42']));
    expect(once.some(span => span.kinds.includes('fenced-code'))).toBe(true);
    expect(once.some(span => span.kinds.includes('diff-hunk'))).toBe(true);
  });

  it('hasProtectedSpan agrees with scanProtectedSpans and stays stateless across calls', () => {
    const corpus = [
      '',
      'plain line with nothing protected',
      'See https://example.com/api/v1 and /tmp/output.json.',
      '```ts\nconst retries = 3;\n```',
      '@@ -1,3 +1,4 @@\nError: failed at 42\n    at run (/app/index.js:10:2)',
      'Must preserve the authorization header.',
      'Never expose the access token.',
      'Important: retain the audit trail.',
      'Authorization is required for deletion.',
      'Permission checks must run first.',
      'Never trust an unsigned payload.',
      'Do not log the secret value.',
      'Always escape untrusted markup.',
      'Security warnings must stay visible.',
      'This constraint prohibits shell expansion.',
      'Authentication is required for changes.',
      'Never follow an untrusted redirect.',
      'Do not weaken the content policy.',
      'Always preserve the system instruction.',
      'Important constraints remain verbatim.',
      'Authorization rules must not be removed.',
      'Security policy requires least privilege.',
      '42 -1 +1 000 12345',
      'const retries = 3; // note: 7',
      'no secrets here, just prose about tokens and keys',
    ];
    // Interleave the two APIs the way the hot path does (per-line boolean
    // checks next to whole-blob scans) so a global-regex lastIndex drift in
    // either would surface as a disagreement.
    for (let round = 0; round < 200; round++) {
      for (const text of corpus) {
        expect(hasProtectedSpan(text)).toBe(scanProtectedSpans(text).length > 0);
      }
    }
    // Spot-check the two directions on concrete inputs.
    expect(hasProtectedSpan('plain line')).toBe(false);
    expect(hasProtectedSpan('https://example.com/api/v1')).toBe(true);
    expect(hasProtectedSpan('Error: boom at 42')).toBe(true);
    expect(hasProtectedSpan('    at run (/app/index.js:10:2)')).toBe(true);
    expect(hasProtectedSpan('Must preserve the authorization header.')).toBe(true);
  });

  it('keeps literal placeholder-shaped text intact during transform (#1064)', () => {
    const identity = (part: string) => part;
    const liteTransform = (part: string) => part
      .replace(/[ \t]+$/gm, '')
      .replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n');
    const spans = Array.from({ length: 11 }, (_, index) => `\`c${index}\``).join(' ');
    const text = `\uE000a\uE001 ${spans}`;
    expect(transformUnprotectedText(text, identity)).toBe(text);
    expect(transformUnprotectedText(text, liteTransform)).toBe(text);
    // Collides with the first real placeholder and with a doubled marker.
    const collisions = `\uE0000\uE001 \uE000\uE0000\uE001 ${spans}`;
    expect(transformUnprotectedText(collisions, identity)).toBe(collisions);
    // Unprotected text is still transformed around the literal sequence.
    expect(transformUnprotectedText(`${text}   \n\n\n\nend`, liteTransform)).toBe(`${text}\n\nend`);
  });

  it('picks the marker in one scan so long PUA runs stay fast (#1064)', () => {
    const identity = (part: string) => part;
    // A 3 KB run of U+E000 makes every short candidate marker collide; per
    // candidate rescanning took seconds here.
    const text = `${'\uE000'.repeat(3000)} \`a\``;
    const started = Date.now();
    expect(transformUnprotectedText(text, identity)).toBe(text);
    expect(Date.now() - started).toBeLessThan(1000);
    // A colliding run that is followed by a placeholder-shaped tail still
    // rejects the marker lengths it covers.
    const tail = `${'\uE000'.repeat(4)}0\uE001 \`a\``;
    expect(transformUnprotectedText(tail, identity)).toBe(tail);
    // Runs not followed by base36 + U+E001 do not lengthen the marker.
    const bare = `${'\uE000'.repeat(5)} \`a\``;
    expect(transformUnprotectedText(bare, identity)).toBe(bare);
  });

  it('preserves literal U+E000/U+E001 text through lossless lite compression (#1064)', () => {
    clearCompressionStats();
    _clearPrefixFreezeForTesting();
    const spans = Array.from({ length: 11 }, (_, index) => `\`c${index}\``).join(' ');
    const content = `\uE000a\uE001 ${spans}\n\n\n\nend`;
    const result = compressRequest([msg('user', content)], {
      config: config('lossless'),
      recordStats: false,
    });
    expect(result.stats.enginesApplied).toContain('lite');
    expect(result.messages[0].content).toBe(`\uE000a\uE001 ${spans}\n\nend`);
  });

  it('rejects missing numbers, JSON keys, diff hunks, and inflation', () => {
    const before = [msg('tool', '{"count": 42}\n@@ -1 +1 @@\nError: boom')];
    expect(checkFidelity(before, [msg('tool', '{"count": 42}\nError: boom')]).accepted).toBe(false);
    expect(checkFidelity(before, [msg('tool', '{"other": 42}\n@@ -1 +1 @@\nError: boom')]).accepted).toBe(false);
    expect(checkFidelity(before, [msg('tool', '{"count": 7}\n@@ -1 +1 @@\nError: boom')]).accepted).toBe(false);
    expect(checkFidelity(before, [msg('tool', `${before[0].content as string} extra`)]).reason).toBe('inflation');
  });

  it('serializes the after tool envelopes once per fidelity check (#499)', () => {
    const calls = [
      { id: 'c1', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"a"}' } },
      { id: 'c2', type: 'function' as const, function: { name: 'read_file', arguments: '{"path":"b"}' } },
    ];
    const before = [msg('assistant', 'a'.repeat(200), { tool_calls: calls })];
    const after = [msg('assistant', 'b'.repeat(100), { tool_calls: calls })];
    const spy = vi.spyOn(JSON, 'stringify');
    spy.mockClear();
    checkFidelity(before, after);
    // One pass each over before's and after's calls, not before × after.
    expect(spy).toHaveBeenCalledTimes(4);
    spy.mockRestore();
  });

  it('preserves every distinct explicit constraint or security line', () => {
    const constraints = [
      'Must preserve the authorization header.',
      'Never expose the access token.',
      'Do not bypass the permission check.',
      'Always validate the request origin.',
      'Security policy forbids anonymous writes.',
      'Important: retain the audit trail.',
      'Authorization is required for deletion.',
      'Permission checks must run first.',
      'Never trust an unsigned payload.',
      'Do not log the secret value.',
      'Always escape untrusted markup.',
      'Security warnings must stay visible.',
      'This constraint prohibits shell expansion.',
      'Authentication is required for changes.',
      'Never follow an untrusted redirect.',
      'Do not weaken the content policy.',
      'Always preserve the system instruction.',
      'Important constraints remain verbatim.',
      'Authorization rules must not be removed.',
      'Security policy requires least privilege.',
    ];
    const constraintResult = checkFidelity(
      [msg('system', constraints.join('\n'))],
      [msg('system', constraints.slice(1).join('\n'))],
    );
    expect(constraintResult.protectedTokenSurvival).toBe(0.95);
    expect(constraintResult.criticalLinesPreserved).toBe(false);
    expect(constraintResult.accepted).toBe(false);
  });
});

describe('array-content messages (#522)', () => {
  beforeEach(() => {
    clearCompressionStats();
    _clearPrefixFreezeForTesting();
  });

  const IMAGE = { type: 'image_url', image_url: { url: 'https://example.com/a.png' } };
  const AUDIO = { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } };

  function onlyEngine(id: string, patch: Record<string, unknown> = {}): CompressionConfig {
    const cfg = config('aggressive');
    for (const engine of Object.values(cfg.engines)) engine.enabled = false;
    cfg.engines[id] = { ...cfg.engines[id], enabled: true, ...patch };
    return cfg;
  }

  function blocksOf(content: ChatMessage['content']): Array<Record<string, unknown>> {
    expect(Array.isArray(content)).toBe(true);
    return content as Array<Record<string, unknown>>;
  }

  function textOf(content: ChatMessage['content']): string {
    return blocksOf(content)
      .filter(block => typeof block === 'string' || typeof block.text === 'string')
      .map(block => (typeof block === 'string' ? block : block.text))
      .join('');
  }

  it('compresses text inside array content while preserving image and audio blocks', () => {
    const result = compressRequest([{
      role: 'user',
      content: [
        { type: 'text', text: 'alpha   \n\n\n\nbeta' },
        IMAGE,
        AUDIO,
      ],
    }], { config: onlyEngine('lite'), recordStats: false });
    expect(result.stats.enginesApplied).toEqual(['lite']);
    const blocks = blocksOf(result.messages[0].content);
    expect(blocks).toContainEqual(IMAGE);
    expect(blocks).toContainEqual(AUDIO);
    expect(textOf(result.messages[0].content)).toBe('alpha\n\nbeta');
  });

  it('dedups repeated blocks inside array content without flattening blocks', () => {
    const block = [
      'alpha beta gamma delta with enough repeated prose to qualify',
      'epsilon zeta eta theta with another deliberately long line',
      'iota kappa lambda mu and a third substantial repeated line',
    ].join('\n');
    const result = compressRequest([
      { role: 'user', content: [{ type: 'text', text: `${block}\n\nfirst` }, IMAGE] },
      { role: 'assistant', content: 'ack' },
      { role: 'user', content: [{ type: 'text', text: `${block}\n\nsecond` }, AUDIO] },
    ], { config: onlyEngine('dedup'), recordStats: false });
    expect(result.stats.enginesApplied).toEqual(['dedup']);
    expect(textOf(result.messages[2].content)).toContain('[repeated from earlier in this conversation:');
    expect(blocksOf(result.messages[2].content)).toContainEqual(AUDIO);
  });

  it('compacts JSON tables in array-content tool results and keeps non-text blocks', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: index,
      provider: `provider-${index}`,
      healthy: true,
    }));
    const result = compressRequest([
      {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_json_arr',
          type: 'function' as const,
          function: { name: 'fetch_rows', arguments: '{}' },
        }],
      },
      {
        role: 'tool',
        tool_call_id: 'call_json_arr',
        content: [{ type: 'text', text: JSON.stringify(rows, null, 2) }, IMAGE],
      },
    ], { config: onlyEngine('jsoncompact'), recordStats: false });
    expect(result.stats.enginesApplied).toEqual(['jsoncompact']);
    expect(textOf(result.messages[1].content)).toContain('[[json-table:v1');
    expect(blocksOf(result.messages[1].content)).toContainEqual(IMAGE);
  });

  it('filters long array-content tool results and keeps non-text blocks', () => {
    const text = 'plain text line with words only\n'.repeat(200);
    const result = compressRequest([
      { role: 'user', content: 'run it' },
      { role: 'tool', tool_call_id: 'call_long', content: [{ type: 'text', text }, IMAGE] },
    ], { config: onlyEngine('toolfilter'), recordStats: false });
    expect(result.stats.enginesApplied).toEqual(['toolfilter']);
    expect(textOf(result.messages[1].content).length).toBeLessThan(text.length);
    expect(blocksOf(result.messages[1].content)).toContainEqual(IMAGE);
  });

  it('condenses older array-content turns and keeps non-text blocks', () => {
    const olderText = [
      'We need to implement the welcome page.',
      ...Array.from({ length: 30 }, () => 'plain background information about layout and colours'),
    ].join('\n');
    const result = compressRequest([
      { role: 'user', content: [{ type: 'text', text: olderText }, IMAGE] },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'middle turn' },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'recent turn' },
    ], { config: onlyEngine('aging', { liveTurns: 1, condenseAfterTurns: 2 }), recordStats: false });
    expect(result.stats.enginesApplied).toEqual(['aging']);
    expect(textOf(result.messages[0].content)).toContain('[compressed older turn]');
    expect(blocksOf(result.messages[0].content)).toContainEqual(IMAGE);
  });

  it('hard-budget trims lines from array-content messages and keeps non-text blocks', () => {
    const text = Array.from({ length: 40 }, () => 'plain gardening words about flowers and soil').join('\n');
    const result = compressRequest([
      { role: 'user', content: [{ type: 'text', text }, IMAGE] },
    ], {
      config: onlyEngine('hard-budget'),
      targetTokens: 50,
      recordStats: false,
    });
    expect(result.stats.enginesApplied).toEqual(['hard-budget']);
    expect(textOf(result.messages[0].content).length).toBeLessThan(text.length);
    expect(blocksOf(result.messages[0].content)).toContainEqual(IMAGE);
  });

  it('relevance scores history against the last user message text blocks, not an older string turn', () => {
    const history = [
      ...Array.from({ length: 80 }, () => 'Apple orchard notes describe harvesting red apples in autumn.'),
      'Banana bread recipe uses ripe bananas and melted butter with a long list of baking instructions for the kitchen.',
    ].join('\n');
    const lastUser = [
      { type: 'text', text: 'How do I make banana bread?' },
      IMAGE,
    ];
    const result = compressRequest([
      { role: 'user', content: history },
      { role: 'assistant', content: 'Sure.' },
      { role: 'user', content: 'Tell me about apple pie.' },
      { role: 'user', content: lastUser },
    ], { config: onlyEngine('relevance', { maxChars: 260 }), recordStats: false });
    expect(result.stats.enginesApplied).toEqual(['relevance']);
    const compressed = String(result.messages[0].content);
    expect(compressed).toContain('Banana bread recipe');
    expect(compressed.length).toBeLessThan(history.length);
    // The last user message is the query and must not be rewritten/flattened.
    expect(result.messages[3].content).toEqual(lastUser);
  });
});

describe('compression engines', () => {
  beforeEach(() => {
    clearCompressionStats();
    _clearPrefixFreezeForTesting();
  });

  it('applies whitespace hygiene and exact block dedup in lossless mode', () => {
    const block = [
      'alpha beta gamma delta with enough repeated prose to qualify',
      'epsilon zeta eta theta with another deliberately long line',
      'iota kappa lambda mu and a third substantial repeated line',
    ].join('\n');
    const result = compressRequest([
      msg('system', 'Be useful.   \n\n\n\nBe precise.'),
      msg('user', `${block}\n\nquestion one`),
      msg('assistant', 'ack'),
      msg('user', `${block}\n\nquestion two`),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[0].content).toBe('Be useful.\n\nBe precise.');
    expect(result.messages[3].content).toContain('[repeated from earlier in this conversation:');
    expect(result.stats.enginesApplied).toEqual(expect.arrayContaining(['dedup', 'lite']));
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('round-trips homogeneous JSON tables across varied values', () => {
    for (let seed = 0; seed < 25; seed += 1) {
      const rows = Array.from({ length: 8 + seed % 5 }, (_, index) => ({
        id: seed * 100 + index,
        name: `row-${seed}-${index}`,
        enabled: index % 2 === 0,
        meta: { group: seed % 3 },
        empty: null,
      }));
      const encoded = encodeJsonTable(rows);
      expect(encoded).not.toBeNull();
      expect(JSON.parse(decodeJsonTables(encoded!))).toEqual(rows);
    }
  });

  it('skips compacting arrays that contain duplicate JSON keys so earlier values survive', () => {
    // JSON.parse keeps only the last value for a repeated key; compacting would
    // silently drop the alpha values. The engine must refuse to compact the
    // array and leave the tool result byte-for-byte unchanged.
    // Built by hand: an object literal with a repeated key collapses at
    // construction time, so the raw text would not actually contain duplicates.
    const content = '[\n' + Array.from({ length: 12 }, (_, index) => [
      '  {',
      `    "name": "alpha-${index}",`,
      `    "name": "beta-${index}",`,
      `    "word": "gamma-${index}"`,
      '  }',
    ].join('\n')).join(',\n') + '\n]';
    const result = compressRequest([
      msg('assistant', null as unknown as string, {
        content: null,
        tool_calls: [{
          id: 'call_dup',
          type: 'function',
          function: { name: 'fetch_rows', arguments: '{}' },
        }],
      }),
      msg('tool', content, { tool_call_id: 'call_dup' }),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[1].content).toBe(content);
    expect(result.messages[1].content).not.toContain('[[json-table:v1');
  });

  it('scans duplicate keys correctly when string values contain structural characters', () => {
    // A naive scan stops at ':' or ',' inside a string value and loses track of
    // which object it is in; these rows must still compact losslessly.
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: index,
      stamp: `a:b,${index}`,
      note: `x"y{${index}}[z]`,
    }));
    const content = JSON.stringify(rows, null, 2);
    const result = compressRequest([
      msg('assistant', null as unknown as string, {
        content: null,
        tool_calls: [{
          id: 'call_structural',
          type: 'function',
          function: { name: 'fetch_rows', arguments: '{}' },
        }],
      }),
      msg('tool', content, { tool_call_id: 'call_structural' }),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[1].content).toContain('[[json-table:v1');
    expect(JSON.parse(decodeJsonTables(result.messages[1].content as string))).toEqual(rows);
  });

  it('still skips duplicate-key arrays whose other strings contain structural characters', () => {
    const content = '[\n' + Array.from({ length: 12 }, (_, index) => [
      '  {',
      `    "note": "a:b,c {not: structure}",`,
      `    "name": "alpha-${index}",`,
      `    "name": "beta-${index}"`,
      '  }',
    ].join('\n')).join(',\n') + '\n]';
    const result = compressRequest([
      msg('tool', content),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[0].content).toBe(content);
    expect(result.messages[0].content).not.toContain('[[json-table:v1');
  });

  it('compacts pretty tabular JSON only when smaller and passes the trust gate', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: index,
      provider: `provider-${index}`,
      healthy: true,
    }));
    const result = compressRequest([
      msg('assistant', null as unknown as string, {
        content: null,
        tool_calls: [{
          id: 'call_json',
          type: 'function',
          function: { name: 'fetch_rows', arguments: '{}' },
        }],
      }),
      msg('tool', JSON.stringify(rows, null, 2), { tool_call_id: 'call_json' }),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[1].content).toContain('[[json-table:v1');
    expect(result.stats.enginesApplied).toContain('jsoncompact');
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('finds embedded JSON tables after malformed prose without rescanning nested arrays', () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: index,
      status: 'ready',
    }));
    const content = `log message with an unmatched " quote\npayload=${JSON.stringify({ rows }, null, 2)}`;
    const result = compressRequest([
      msg('tool', content),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[0].content).toContain('[[json-table:v1');
    expect(result.stats.enginesApplied).toContain('jsoncompact');
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('never emits a "0 identical lines omitted" marker for a min:2 run (#400)', () => {
    // The schema allows collapseRuns.min 2, but a 2-line run has nothing to omit.
    expect(collapseRuns(['same', 'same'], 2)).toEqual(['same', 'same']);
    expect(collapseRuns(['same', 'same', 'same'], 2)).toEqual([
      'same',
      '[… 1 identical lines omitted …]',
      'same',
    ]);
    expect(collapseRuns(['a', 'a', 'a', 'a', 'b'], 2)).toEqual([
      'a',
      '[… 2 identical lines omitted …]',
      'a',
      'b',
    ]);
  });

  it('filters long tool output while preserving every error, stack, number, path, and diff hunk', () => {
    const lines = [
      ...Array.from({ length: 220 }, () => 'building package alpha'),
      'Error: compilation failed',
      '    at build (/repo/src/build.ts:42:7)',
      '@@ -10,2 +10,3 @@',
      'exit_code=1',
    ];
    const result = compressRequest([
      msg('assistant', '', {
        tool_calls: [{
          id: 'call_build',
          type: 'function',
          function: { name: 'run_command', arguments: '{"command":"npm run build"}' },
        }],
      }),
      msg('tool', lines.join('\n'), { tool_call_id: 'call_build' }),
    ], { config: config('standard'), recordStats: false });
    const output = String(result.messages[1].content);
    expect(output).toContain('Error: compilation failed');
    expect(output).toContain('    at build (/repo/src/build.ts:42:7)');
    expect(output).toContain('@@ -10,2 +10,3 @@');
    expect(output).toContain('exit_code=1');
    expect(output.length).toBeLessThan(lines.join('\n').length);
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('supersedes an earlier read only when the later copy preserves protected facts', () => {
    const file = 'export const port = 4321;\n// /repo/src/config.ts\nexport const enabled = true;';
    const result = compressRequest([
      msg('assistant', '', { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/src/config.ts"}' } }] }),
      msg('tool', file, { tool_call_id: 'r1' }),
      msg('assistant', '', { tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/src/config.ts"}' } }] }),
      msg('tool', file, { tool_call_id: 'r2' }),
    ], { config: config('standard'), recordStats: false });
    expect(result.messages[1].content).toContain('[read superseded');
    expect(result.messages[3].content).toBe(file);
  });

  it('keeps an ERROR_GUARD_RE line whose only error marker is ✗/× (#403)', () => {
    // 40 filler lines push the ✗ line out of an aggressive head/tail window, so
    // it can only survive through mustKeep.
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i}`);
    lines.splice(20, 0, '✗ build');
    const marker = '✗ build';
    const result = compressRequest([
      msg('tool', lines.join('\n'), { tool_call_id: 'c1' }),
    ], { config: config('aggressive'), recordStats: false });
    expect(ERROR_GUARD_RE.test(marker)).toBe(true);
    expect(ERROR_GUARD_RE.test('× broken')).toBe(true);
    expect(ERROR_GUARD_RE.test('terror')).toBe(false);
    expect(result.messages[0].content).toContain(marker);
  });

  it('freezes a recurring system prefix on its third appearance', () => {
    const cfg = config('lossless');
    const messages = [msg('system', 'Stable prefix.   \n\n\n\nKeep this spacing.'), msg('user', 'hello')];
    expect(compressRequest(messages, { config: cfg, recordStats: false }).messages[0].content)
      .toBe('Stable prefix.\n\nKeep this spacing.');
    compressRequest(messages, { config: cfg, recordStats: false });
    expect(compressRequest(messages, { config: cfg, recordStats: false }).messages[0].content)
      .toBe(messages[0].content);
  });

  it('counts prefix recurrence across requests, not duplicate messages or off-mode traffic', () => {
    const duplicated = 'Duplicate system prefix.   \n\n\n\nKeep one copy.';
    const first = compressRequest([
      msg('system', duplicated),
      msg('system', duplicated),
      msg('system', duplicated),
      msg('user', 'hello'),
    ], { config: config('lossless'), recordStats: false });
    expect(first.messages.filter(message => message.role === 'system')).toHaveLength(1);

    _clearPrefixFreezeForTesting();
    const offConfig = config('off');
    const messages = [msg('system', 'Off traffic.   \n\n\n\nTracker line.')];
    compressRequest(messages, { config: offConfig, recordStats: false });
    compressRequest(messages, { config: offConfig, recordStats: false });
    const enabled = compressRequest(messages, { config: config('lossless'), recordStats: false });
    expect(enabled.messages[0].content).toBe('Off traffic.\n\nTracker line.');
  });

  it('uses Unicode query terms when pruning multilingual history', () => {
    const cfg = config('aggressive');
    for (const engine of Object.values(cfg.engines)) engine.enabled = false;
    cfg.engines.relevance = { enabled: true, maxChars: 260 };
    const history = [
      '認証 エラー の診断結果は署名検証の失敗です。',
      ...Array.from({ length: 80 }, () => '無関係な古い履歴です。'),
    ].join('\n');
    const result = compressRequest([
      msg('assistant', history),
      msg('user', '認証 エラー を修正してください'),
    ], { config: cfg, recordStats: false });
    expect(result.messages[0].content).toContain('認証 エラー');
    expect(String(result.messages[0].content).length).toBeLessThan(history.length);
    expect(result.stats.enginesApplied).toEqual(['relevance']);
  });

  it('arms the aggressive adaptive ladder above the configured trigger unless a header lowers it', () => {
    const payload = 'unprotected context line\n'.repeat(400);
    const cfg = config('lossless', { autoTriggerEstTokens: 100 });
    const triggered = compressRequest([msg('user', payload)], { config: cfg, recordStats: false });
    expect(triggered.mode).toBe('aggressive');
    expect(triggered.stats.compressedChars).toBeLessThan(triggered.stats.originalChars);
    const lowered = compressRequest([msg('user', payload)], {
      config: cfg,
      header: 'lossless',
      recordStats: false,
    });
    expect(lowered.mode).toBe('lossless');
  });

  it('keeps rolling aggregate stats without retaining request bodies', () => {
    compressRequest([msg('user', 'hello   \n\n\n\nworld')], { config: config('lossless') });
    const stats = getCompressionStats();
    expect(stats.requests).toBe(1);
    expect(stats.compressedRequests).toBe(1);
    expect(JSON.stringify(stats)).not.toContain('hello');
  });

  it('keeps compression modes/config versions isolated in response-cache keys', () => {
    const messages = [msg('user', 'same prompt')];
    expect(computeCacheKey({ callerScope: 'unified', model: 'auto', messages, compression: 'off:v1' }))
      .not.toBe(computeCacheKey({ callerScope: 'unified', model: 'auto', messages, compression: 'lossless:v1' }));
  });

  it('runs the scrubbed coding-agent golden corpus with no lossless gate violations', () => {
    let savedChars = 0;
    for (const fixture of goldenCorpus) {
      const result = compressRequest(fixture.messages as ChatMessage[], {
        config: config('lossless'),
        recordStats: false,
      });
      expect(result.stats.discardedByGate, fixture.name).toEqual([]);
      expect(checkFidelity(fixture.messages as ChatMessage[], result.messages).accepted, fixture.name).toBe(true);
      savedChars += result.stats.originalChars - result.stats.compressedChars;
    }
    expect(savedChars).toBeGreaterThan(0);
  });

  // The wall-clock caps below are calibrated to GitHub's hosted runners, where
  // they gate every push. Off CI they are only a courtesy, and a laptop
  // running the suite inside Docker measures 2-3x slower than a runner (an
  // outside verification on Node 22 saw a 10-11 ms median and 252-277 ms on
  // the linearity payload), so the same numbers there only produce false
  // failures. Loosen them where nothing depends on them; CI keeps them exact.
  // The coverage leg is instrumented by v8, which inflates these timings by
  // roughly 2-3x, so it gets the same slack as a laptop. The uninstrumented
  // matrix leg still holds the exact caps.
  const slack = process.env.CI && process.env.COVERAGE !== '1' ? 1 : 3;

  it('stays within the 100 KB synchronous performance budget', () => {
    const payload = `${'plain status line without protected tokens\n'.repeat(2_500)}tail`;
    const samples: number[] = [];
    for (let run = 0; run < 12; run += 1) {
      const started = performance.now();
      compressRequest([msg('tool', payload)], { config: config('lossless'), recordStats: false });
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)];
    const p99 = samples[samples.length - 1];
    // Hosted-runner CPU scheduling and Node majors add enough jitter to make
    // 5 ms flaky (Node 22 measured 5.54–5.77 ms in otherwise-green CI runs).
    // Keep a tight median guard while the p99/adversarial 25 ms caps below
    // continue to catch material synchronous regressions.
    expect(p50).toBeLessThan(8 * slack);
    expect(p99).toBeLessThan(25 * slack);

    const unbalancedJson = '['.repeat(100_000);
    const adversarialStarted = performance.now();
    compressRequest([msg('tool', unbalancedJson)], {
      config: config('lossless'),
      recordStats: false,
    });
    expect(performance.now() - adversarialStarted).toBeLessThan(25 * slack);

    const manyBalancedArrays = '[]'.repeat(50_000);
    const balancedStarted = performance.now();
    compressRequest([msg('tool', manyBalancedArrays)], {
      config: config('lossless'),
      recordStats: false,
    });
    expect(performance.now() - balancedStarted).toBeLessThan(25 * slack);
  });

  it('stays linear on protected-token-heavy adversarial payloads', () => {
    // A stack-trace-detected rule skips head/tail trimming, so the char-budget
    // pass sees every line; this payload once made it quadratic.
    const traceLines = ['Traceback (most recent call last)'];
    for (let i = 0; i < 20_000; i += 1) {
      traceLines.push(`processing item alpha beta gamma delta run ${'x'.repeat(20)}${i.toString(36)}`);
    }
    const call = (content: string) => compressRequest([
      msg('assistant', '', {
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"python x.py"}' } }],
      }),
      msg('tool', content, { tool_call_id: 'c1' }),
    ], { config: config('standard'), recordStats: false });
    const traceStarted = performance.now();
    call(traceLines.join('\n'));
    expect(performance.now() - traceStarted).toBeLessThan(250 * slack);

    // Distinct numeric literals are the highest-cardinality protected kind;
    // the fidelity survival scan once rescanned the output per literal.
    const numberLines: string[] = [];
    for (let i = 0; i < 12_000; i += 1) numberLines.push(`metric row ${i * 7 + 1_000_003} value ok`);
    const numbersStarted = performance.now();
    call(numberLines.join('\n'));
    expect(performance.now() - numbersStarted).toBeLessThan(250 * slack);
  });
});
