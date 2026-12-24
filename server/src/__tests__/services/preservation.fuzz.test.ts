import { transformUnprotectedText } from '../../services/compression/preservation.js';

function restoreIsIdentity(text: string): { ok: boolean; out: string } {
  const out = transformUnprotectedText(text, part => part);
  return { ok: out === text, out };
}

const ALPHABET = ['\uE000', '\uE000', '\uE000', 'a', '0', 'z', '\uE001', '`', 'x', ' ', '\n', '9'];

describe('fuzz', () => {
  it('identity transform round-trips random PUA text', () => {
    let seed = 123456789;
    const rand = (n: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed % n;
    };
    const failures: string[] = [];
    for (let i = 0; i < 20000; i++) {
      const len = 1 + rand(24);
      let text = '';
      for (let j = 0; j < len; j++) text += ALPHABET[rand(ALPHABET.length)];
      const { ok, out } = restoreIsIdentity(text);
      if (!ok && failures.length < 5) {
        failures.push(`${JSON.stringify(text)} -> ${JSON.stringify(out)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it('reviewer case: lone literal placeholder-shaped text and one span', () => {
    const text = '\uE000a\uE001 `x`';
    expect(transformUnprotectedText(text, part => part)).toBe(text);
  });
});
