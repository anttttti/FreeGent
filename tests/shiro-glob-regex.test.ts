import { describe, it, expect } from 'vitest';
import { globToRegex } from '../shiro/utils/glob-regex';

// The textbook glob matcher, by recursion: the reference the compiled regex must agree with.
function ref(g: string, s: string, slash: boolean): boolean {
  const m = (gi: number, si: number): boolean => {
    if (gi === g.length) return si === s.length;
    if (g[gi] === '*') { for (let k = si; k <= s.length; k++) { if (m(gi + 1, k)) return true; if (slash && s[k] === '/') break; } return false; }
    if (si >= s.length) return false;
    if (g[gi] === '?') return !(slash && s[si] === '/') && m(gi + 1, si + 1);
    return g[gi] === s[si] && m(gi + 1, si + 1);
  };
  return m(0, 0);
}
const all = (alphabet: string[], max: number): string[] => {
  let out = [''], layer = [''];
  for (let n = 0; n < max; n++) { layer = layer.flatMap(p => alphabet.map(c => p + c)); out = out.concat(layer); }
  return out;
};

describe('globToRegex', () => {
  it('agrees with a plain glob matcher on every glob of up to 4 characters over a * ? / and every name of up to 4 over a b /', () => {
    const globs = all(['a', '*', '?', '/'], 4), names = all(['a', 'b', '/'], 4);
    for (const slash of [false, true])
      for (const g of globs) { const re = globToRegex(g, { slashSpecial: slash }); for (const s of names) if (re.test(s) !== ref(g, s, slash)) expect.fail(`${g} vs ${s} (slashSpecial ${slash})`); }
  });
  it('does not blow up on several stars against a long name that cannot match (one regex took 25 s for four)', () => {
    const t = Date.now();
    expect([globToRegex('a*b*').test('aab'), globToRegex('a*b*').test('axb'), globToRegex('a*b*').test('axc'), globToRegex('*a*b').test('xaxxb'), globToRegex('*a*b').test('ba')]).toEqual([true, true, false, true, false]);   // two different literals between stars
    expect(globToRegex('*a*a*a*a*a*az').test('a'.repeat(2000))).toBe(false);
    expect(globToRegex('*a*a*a*a*a*a').test('a'.repeat(2000))).toBe(true);
    expect(Date.now() - t).toBeLessThan(1000);
  });
  it('keeps bracket classes, escapes and -iname case folding', () => {
    expect(globToRegex('[!a]*.t\\*t').test('b.t*t')).toBe(true);
    expect(globToRegex('[!a]*.t\\*t').test('a.t*t')).toBe(false);
    expect(globToRegex('*.TXT', { icase: true }).test('x.txt')).toBe(true);
  });
});
