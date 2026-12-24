import { transformUnprotectedText } from '../../services/compression/preservation.js';

const lite = (p: string) => p.replace(/[ \t]+$/gm, '').replace(/\n[ \t]*\n(?:[ \t]*\n)+/g, '\n\n');

it('fuzz literal chunks preserved through lite transform', () => {
  let seed = 42;
  const rand = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  const A = ['\uE000','\uE000','\uE000','\uE000','\uE000','a','b','0','z','q','\uE001','\uE001','x','9'];
  for (let i = 0; i < 100000; i++) {
    // literal chunk made only of PUA/base36/E001 so any collision shows up
    const len = 1 + rand(12);
    let literal = '';
    for (let j = 0; j < len; j++) literal += A[rand(A.length)];
    // 1-3 spans, sometimes adjacent to the literal
    const spanCount = 1 + rand(13);
    const spans = Array.from({ length: spanCount }, (_, k) => '\u0060c' + k.toString(36) + '\u0060').join(' ');
    const text = literal + (rand(2) ? ' ' : '') + spans;
    const out = transformUnprotectedText(text, lite);
    // Assert on every iteration so a single failure cannot be swallowed by a
    // truncated failure list (or only reachable through console output).
    expect(out, `${JSON.stringify(text)} -> ${JSON.stringify(out)}`).toContain(literal);
  }
});
