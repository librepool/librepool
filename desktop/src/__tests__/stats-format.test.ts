import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formatTokens } from '../stats-format.js';

describe('desktop formatTokens', () => {
  it('promotes on the rounded boundary (#461)', () => {
    expect(formatTokens(999_950)).toBe('1.0M');
    expect(formatTokens(999_949)).toBe('999.9k');
    expect(formatTokens(1_500_000)).toBe('1.5M');
    expect(formatTokens(1500)).toBe('1.5k');
    expect(formatTokens(999)).toBe('999');
    expect(formatTokens(999_950_000)).toBe('1.0B');
  });
});

describe('desktop popover format', () => {
  it('promotes on the rounded boundary like stats.formatTokens (#461)', () => {
    const html = readFileSync(
      new URL('../../renderer/popover.html', import.meta.url),
      'utf8',
    );
    // Prettier wraps the ternary arrow body across lines, so match across
    // newlines up to the statement's terminating semicolon.
    const line = html.match(/const fmt = [\s\S]*?;/)?.[0];
    expect(line).toBeTruthy();
    const fmt = new Function(`${line}; return fmt;`)() as (n: number) => string;
    expect(fmt(999_950)).toBe('1.0M');
    expect(fmt(999_949)).toBe('999.9k');
    expect(fmt(999_950_000)).toBe('1.0B');
    expect(fmt(1500)).toBe('1.5k');
    expect(fmt(999)).toBe('999');
  });
});
