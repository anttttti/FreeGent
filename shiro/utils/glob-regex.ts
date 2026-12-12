// shiro/utils/glob-regex.ts — shell glob → RegExp for the commands that match names themselves (find, du, tar, zip).
// Backslash escapes the next character; [abc] / [!abc] are bracket classes. By default `*` and `?`
// match any character including `/` (tar, du, zip exclusion semantics, and find -name which sees a
// single path component); slashSpecial makes them stop at `/`. The whole name must match.

export function globToRegex(glob: string, { icase = false, slashSpecial = false }: { icase?: boolean; slashSpecial?: boolean } = {}): RegExp {
  const star = slashSpecial ? '[^/]*' : '[\\s\\S]*';
  const any = slashSpecial ? '[^/]' : '[\\s\\S]';
  // The pattern as pieces: a star (null), or the regex of the text between two stars.
  const parts: (string | null)[] = [];
  let seg = '';
  const flush = () => { if (seg) { parts.push(seg); seg = ''; } };
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '\\' && i + 1 < glob.length) { seg += glob[++i].replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&'); continue; }
    if (c === '*') { flush(); if (parts[parts.length - 1] !== null) parts.push(null); continue; }   // a run of stars is one star
    if (c === '?') { seg += any; continue; }
    if (c === '[') {
      const end = glob.indexOf(']', i + 2);
      if (end > 0) {
        let body = glob.slice(i + 1, end);
        if (body[0] === '!') body = '^' + body.slice(1);
        seg += '[' + body.replace(/\\/g, '\\\\') + ']';
        i = end;
        continue;
      }
    }
    seg += c.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&');
  }
  flush();
  // Every star but the last takes the first place where the text up to the next star matches, and keeps it (a lookahead and a back-reference stand in for an
  // atomic group). That is the same match as backtracking would find for a glob, and it stays linear: `*a*a*a*a*z` over 500 characters took 25 s as one regex.
  const last = parts.lastIndexOf(null);
  let re = '^', group = 0;
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k];
    if (p !== null) { re += p; continue; }
    const next = parts[k + 1];
    if (k === last || typeof next !== 'string') re += star;
    else { re += `(?=(${star.replace('*', '*?')}${next}))\\${++group}`; k++; }   // the back-reference takes the text and the segment after the star together
  }
  return new RegExp(re + '$', icase ? 'i' : '');
}
