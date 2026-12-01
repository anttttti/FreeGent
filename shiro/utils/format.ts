// shiro/utils/format.ts — C printf number formatting shared by awk and od.

// JS rounds an exact tie up (2.25.toFixed(1) is "2.3", (2.5).toExponential(0) is "3e+0"); glibc, and so bash, awk and od, round it to even ("2.2", "2e+00").
// A tie is only possible for a number whose exact binary expansion ends in 5 and zeros, which toFixed/toExponential print in full (they are exact, not shortest).
const _TAIL = 30;
function _evenOnTie(n: number, up: string, longer: string, tailAt: number): string {
  if (longer.slice(tailAt) !== '5' + '0'.repeat(_TAIL - 1)) return up;
  const kept = longer.slice(0, tailAt);
  const d = kept.replace(/\.$/, '').replace(/e.*$/, '');
  return /[02468]$/.test(d) ? kept.replace(/\.$/, '') : up;
}
/** C's %.{prec}f: ties go to even, as glibc does. */
export function fmtFixed(n: number, prec: number): string {
  if (Number.isFinite(n) && Math.abs(n) >= 1e21) return BigInt(n).toString() + (prec ? '.' + '0'.repeat(prec) : '');   // toFixed switches to exponent form here; every such double is an integer
  const up = n.toFixed(prec);
  if (!Number.isFinite(n) || prec + _TAIL > 100) return up;
  const long = Math.abs(n).toFixed(prec + _TAIL);
  const out = _evenOnTie(n, up.replace('-', ''), long, long.length - _TAIL);
  return (n < 0 ? '-' : '') + out;
}

/** C's %e with the given digits after the point (exponent at least two digits). */
export function fmtExp(n: number, prec: number, upper = false): string {
  let s = n.toExponential(prec);
  if (Number.isFinite(n) && prec + _TAIL <= 100) {
    const long = Math.abs(n).toExponential(prec + _TAIL), e = long.indexOf('e');
    const mant = _evenOnTie(n, Math.abs(n).toExponential(prec).replace(/e.*$/, ''), long.slice(0, e), e - _TAIL);
    if (mant !== Math.abs(n).toExponential(prec).replace(/e.*$/, '')) s = (n < 0 ? '-' : '') + mant + long.slice(e);
  }
  s = s.replace(/e([+-])(\d)$/, 'e$10$2');
  return upper ? s.toUpperCase() : s;
}

/** C's %g with `prec` significant digits; alt = the '#' flag (keep trailing zeros), upper = %G. */
export function fmtG(n: number, prec: number, alt = false, upper = false): string {
  if (!Number.isFinite(n)) {
    const s = Number.isNaN(n) ? 'nan' : n < 0 ? '-inf' : 'inf';
    return upper ? s.toUpperCase() : s;
  }
  if (n === 0) return alt ? (0).toFixed(Math.max(prec - 1, 0)) : Object.is(n, -0) ? '-0' : '0';
  const p = prec === 0 ? 1 : prec;
  const exp = parseInt(n.toExponential(p - 1).split('e')[1], 10);
  let s: string;
  if (exp < -4 || exp >= p) {
    s = fmtExp(n, p - 1, upper);
    if (!alt) s = s.replace(/\.?0+(e)/i, '$1');
  } else {
    s = fmtFixed(n, Math.max(p - 1 - exp, 0));
    if (!alt && s.includes('.')) s = s.replace(/\.?0+$/, '');
  }
  return s;
}
