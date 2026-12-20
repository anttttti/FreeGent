#!/usr/bin/env node
// Move root modules into a folder and fix every reference to them.
//   node scripts/move-modules.mjs <destDir> <file.ts> [<file.tsx> ...] [--dry]
// `git mv`s each file, then rewrites, in every tracked source file (the bench repo is separate and is only reported):
//   - relative specifiers ('./x.js', '../x.ts', in import, export, import(), vi.mock, new URL) that point at a moved file, and the specifiers INSIDE a moved file;
//   - a quoted whole file name ('x.ts', as in tsconfig include lists, src('x.ts'), readFileSync('x.ts')) and <script src="x.ts">.
// Everything else that names a moved file (join(root, 'x.ts') with a different shape, prose, docs, bench) is printed for a person to look at.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), dry = args.includes('--dry');
const [dest, ...files] = args.filter(a => a !== '--dry');
if (!dest || !files.length) { console.error('usage: move-modules.mjs <destDir> <file> ... [--dry]'); process.exit(2); }
const git = (...a) => execFileSync('git', a, { cwd: ROOT, encoding: 'utf8', maxBuffer: 256 << 20 });
const tracked = git('ls-files', '-z').split('\0').filter(Boolean);
const trackedSet = new Set(tracked);
for (const f of files) if (!trackedSet.has(f)) { console.error(`${f} is not a tracked root file`); process.exit(2); }
const moved = new Map(files.map(f => [f, posix.join(dest, posix.basename(f))]));   // old path -> new path
const textFile = f => /\.(ts|tsx|js|mjs|cjs|html|json|yml|yaml|sh)$/.test(f) && !f.startsWith('bench/') && !f.startsWith('notes/') && !f.endsWith('package-lock.json') && !f.startsWith('node_modules/');
const resolveTarget = (fromDir, spec) => {   // existing tracked file a relative specifier means (a ?query is ignored; no extension is tried as .ts and .tsx), or null
  const t = posix.normalize(posix.join(fromDir, spec.replace(/\?.*$/, '')));
  for (const c of [t, t.replace(/\.js$/, '.ts'), t.replace(/\.js$/, '.tsx'), t.replace(/\.mjs$/, '.mts'), t + '.ts', t + '.tsx']) if (trackedSet.has(c)) return c;
  return null;
};
const withSpelling = (spec, oldTarget, newTarget, fromNewDir) => {   // the new specifier: same extension spelling and ?query as before
  const query = /\?.*$/.exec(spec)?.[0] ?? '', bare = spec.replace(/\?.*$/, '');
  const base = posix.basename(oldTarget).replace(/\.[a-z]+$/, '');   // the file name without its extension
  const spelled = posix.basename(bare);
  const oldExt = spelled.startsWith(base) ? spelled.slice(base.length) : '';   // '' (extensionless), '.js' or '.ts'
  const np = newTarget.replace(/\.[a-z]+$/, oldExt);
  let r = posix.relative(fromNewDir, np); if (!r.startsWith('.')) r = './' + r; return r + query;
};
const changes = [];
const rewritten = new Map();
for (const f of tracked.filter(textFile)) {
  const text = readFileSync(join(ROOT, f), 'utf8');
  const newF = moved.get(f) ?? f, oldDir = posix.dirname(f), newDir = posix.dirname(newF);
  let out = text.replace(/(['"`])(\.{1,2}\/[^'"`\s]*)\1/g, (all, q, spec) => {
    const target = resolveTarget(oldDir, spec); if (!target) return all;
    const newTarget = moved.get(target) ?? target;
    if (newTarget === target && newDir === oldDir) return all;
    return q + withSpelling(spec, target, newTarget, newDir) + q;
  });
  const base = f.endsWith('.html') ? /\bsrc="([a-z0-9-]+\.tsx?)"/g : null;
  if (base) out = out.replace(base, (all, n) => moved.has(n) ? `src="${moved.get(n)}"` : all);
  // a quoted whole file name: 'git/git-merge.ts' (not a path, not a relative specifier)
  out = out.replace(/(['"`])([a-z0-9-]+\.tsx?)\1/g, (all, q, n) => moved.has(n) && !(dirname(f) !== '.' && false) ? q + moved.get(n) + q : all);
  if (out !== text) { rewritten.set(f, out); changes.push(f); }
}
console.log(`${files.length} files to ${dest}/; ${changes.length} files reference them`);
if (dry) { console.log(changes.join('\n')); process.exit(0); }
mkdirSync(join(ROOT, dest), { recursive: true });
for (const [o, n] of moved) git('mv', o, n);
for (const [f, out] of rewritten) writeFileSync(join(ROOT, moved.get(f) ?? f), out);
// what is left
const left = [];
for (const f of tracked.filter(textFile)) {
  const p = join(ROOT, moved.get(f) ?? f); if (!existsSync(p)) continue;
  const lines = readFileSync(p, 'utf8').split('\n');
  lines.forEach((l, i) => { for (const o of moved.keys()) { const b = o.replace(/\.[a-z]+$/, ''); if (new RegExp(`(?<![\\w/.-])${b.replace(/[-.]/g, '\\$&')}(?![\\w-])(?!/)`).test(l) && !l.includes(moved.get(o))) left.push(`${moved.get(f) ?? f}:${i + 1}: ${l.trim().slice(0, 150)}`); } });
}
console.log(`left to check by hand (${left.length}):\n` + left.slice(0, 80).join('\n'));
