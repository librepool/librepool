import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { getAllProviders } from '../../providers/index.js';
import { OpenAICompatProvider } from '../../providers/openai-compat.js';

// The providers docs state how many platforms exist and how the registry is
// split (#298). Derive those numbers from the same sources the docs point at
// so adding or removing a provider cannot silently make the headline stale.
function parseUnionPlatforms(): string[] {
  const lines = readFileSync(new URL('../../../../shared/types.ts', import.meta.url), 'utf8').split('\n');
  const start = lines.findIndex(line => line.startsWith('export type Platform ='));
  expect(start).toBeGreaterThanOrEqual(0);
  const values: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith(';') || line.startsWith('export ')) break;
    const match = /^\s*\|\s*'([^']+)'(;?)\s*$/.exec(line);
    if (match) {
      values.push(match[1]!);
      if (match[2] === ';') break;
    }
  }
  expect(values.length).toBeGreaterThan(0);
  // The docs state the count of unique union members; deduplicate so a
  // repeated member line cannot inflate the pinned figure.
  return [...new Set(values)];
}

const enPlatforms = () => readFileSync(new URL('../../../../docs/en/providers/01-supported-platforms.md', import.meta.url), 'utf8');
const zhPlatforms = () => readFileSync(new URL('../../../../docs/zh-cn/providers/01-supported-platforms.md', import.meta.url), 'utf8');
const enAdding = () => readFileSync(new URL('../../../../docs/en/providers/03-adding-a-new-provider.md', import.meta.url), 'utf8');
const zhAdding = () => readFileSync(new URL('../../../../docs/zh-cn/providers/03-adding-a-new-provider.md', import.meta.url), 'utf8');

describe('providers docs counts match the registry (#298)', () => {
  const providers = getAllProviders();
  const union = parseUnionPlatforms();
  const builtIn = providers.filter(provider => provider.platform !== 'custom');
  const direct = providers.filter(provider => provider.constructor === OpenAICompatProvider);
  const directBuiltIn = builtIn.filter(provider => provider.constructor === OpenAICompatProvider);
  const dedicated = providers.length - direct.length;
  const keyless = providers.filter(provider => provider.keyless).map(provider => provider.platform).sort();

  it('states the counted union, registry, adapter-kind and keyless figures in both languages', () => {
    for (const [locale, doc] of [['en', enPlatforms()], ['zh-cn', zhPlatforms()]] as const) {
      expect(doc).toContain(union.length === providers.length
        ? (locale === 'en' ? `**${union.length} unique members**` : `**${union.length} 个唯一成员**`)
        : '__platform-union-mismatch__');
      expect(doc).toContain(locale === 'en'
        ? `${builtIn.length} built-in platforms`
        : `${builtIn.length} 个内置平台`);
      expect(doc).toContain(locale === 'en'
        ? `**${providers.length} entries**`
        : `**${providers.length} 个条目**`);
      expect(doc).toContain(locale === 'en'
        ? `${direct.length} direct \`new OpenAICompatProvider({...})\``
        : `${direct.length} 个直接 \`new OpenAICompatProvider({...})\``);
      expect(doc).toContain(locale === 'en'
        ? `${directBuiltIn.length} built-in`
        : `${directBuiltIn.length} 个内置`);
      expect(doc).toContain(locale === 'en'
        ? `**${dedicated} use dedicated adapter classes**`
        : `**${dedicated} 个使用专属适配器类**`);
      expect(doc).toContain(locale === 'en'
        ? `${dedicated} dedicated-class registrations`
        : `${dedicated} 个专属适配器类注册`);
      expect(doc).toContain(locale === 'en'
        ? `${keyless.length} keyless platforms`
        : `${keyless.length} 个免密钥平台`);
      for (const platform of keyless) expect(doc).toContain(`\`${platform}\``);
    }
  });

  it('drops the stale headline counts from both languages', () => {
    for (const doc of [enPlatforms(), zhPlatforms()]) {
      for (const stale of [
        '107 members', '107 个成员',
        '105 built-in', '105 个内置平台',
        '106 entries', '106 个条目',
        '70 use a dedicated', '70 个使用专属适配器类',
        '35 ride', '35 个直接搭载',
      ]) expect(doc).not.toContain(stale);
    }
  });

  it('keeps the adding-a-provider intro count in step in both languages', () => {
    const en = enAdding();
    const zh = zhAdding();
    // The example names three direct adapters (groq, cerebras, openrouter);
    // the rest of the direct built-in set is "and N others".
    const exampleOthers = directBuiltIn.length - 3;
    expect(en).toContain(`${builtIn.length} built-in platforms`);
    expect(zh).toContain(`${builtIn.length} 个内置平台`);
    expect(en).toContain(`and ${exampleOthers} others do`);
    expect(zh).toContain(`以及另外 ${exampleOthers} 家`);
    expect(en).not.toContain('105 built-in');
    expect(zh).not.toContain('105 个内置平台');
    expect(en).not.toContain('~32 others');
    expect(zh).not.toContain('约 32 家');
  });
});
