// #81: the server suite runs files in parallel. Each file must keep its own
// forked process and module graph — with shared isolation, proxy env vars and
// fetch stubs leak between files and hundreds of tests fail.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const packageJson = JSON.parse(
  readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
) as { scripts: Record<string, string> };
const vitestConfig = readFileSync(
  new URL('../../../vitest.config.ts', import.meta.url),
  'utf8',
);

describe('server vitest runner', () => {
  it('does not serialize test files', () => {
    for (const script of ['test', 'test:coverage', 'test:migrations']) {
      expect(packageJson.scripts[script]).toBeTypeOf('string');
      expect(packageJson.scripts[script]).not.toMatch(
        /--fileParallelism(?:=|\s+)false/,
      );
    }
  });

  it('keeps per-file isolation enabled', () => {
    expect(vitestConfig).not.toMatch(/\bisolate:\s*false/);
    expect(vitestConfig).toMatch(/\bisolate:\s*true/);
    expect(vitestConfig).not.toMatch(/\bfileParallelism:\s*false/);
  });
});
