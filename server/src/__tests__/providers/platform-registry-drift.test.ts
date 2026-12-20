import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getAllProviders } from '../../providers/index.js';

// The Platform union, keys PLATFORMS allowlist and registered adapters are
// declared in three places that the source comments say must agree (#257).
function parseUnionPlatforms(): string[] {
  const lines = readFileSync(new URL('../../../../shared/types.ts', import.meta.url), 'utf8').split('\n');
  const start = lines.findIndex(line => line.startsWith('export type Platform ='));
  expect(start).toBeGreaterThanOrEqual(0);
  const values: string[] = [];
  let terminated = false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith(';') || line.startsWith('export ')) {
      terminated = line.startsWith(';');
      break;
    }
    const match = /^\s*\|\s*'([^']+)'(;?)\s*$/.exec(line);
    if (match) {
      values.push(match[1]!);
      if (match[2] === ';') {
        terminated = true;
        break;
      }
    }
  }
  expect(terminated, 'Platform union must end with a semicolon').toBe(true);
  if (!terminated) throw new Error('Platform union closing semicolon not found');
  return values;
}

function parseKeysPlatforms(): string[] {
  const source = readFileSync(new URL('../../routes/keys.ts', import.meta.url), 'utf8');
  const block = /const PLATFORMS = \[([\s\S]*?)\]\s*as const/.exec(source);
  expect(block).not.toBeNull();
  return [...block![1]!.matchAll(/'([^']+)'/g)].map(match => match[1]!);
}

describe('platform registries agree (#257)', () => {
  it('has no duplicate or dead entries in the Platform union', () => {
    const union = parseUnionPlatforms();
    expect(new Set(union).size).toBe(union.length);
    expect(union).not.toContain('sambanova');
  });

  it('has no duplicate entries in the keys allowlist', () => {
    const platforms = parseKeysPlatforms();
    expect(new Set(platforms).size).toBe(platforms.length);
  });

  it('matches the registered adapter platforms as sets', () => {
    const union = new Set(parseUnionPlatforms());
    const allowlist = new Set(parseKeysPlatforms());
    const registered = new Set(getAllProviders().map(provider => provider.platform));
    expect([...union].sort()).toEqual([...registered].sort());
    expect([...allowlist].sort()).toEqual([...registered].sort());
  });
});
