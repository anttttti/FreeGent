// Why a name an owner puts on window must stay there (used by scripts/bridge-to-imports.mjs --drop).
// A name is kept when something other than a plain free-variable use in a root module still needs the global:
//   handler   an inline handler string calls it: onclick="name(…)" or data-onclick="name(…)", in any root .ts/.tsx/.html file, the owner's own template strings included
//   window    window.name / globalThis.name / self.name / ['name'] / 'name' in a string, in any root source (the owner too) or cf-worker, public, shiro, exec-sandbox
//   alias     name read through a local alias of window: const w = window as any; w.name?.()
//   bench     the bench repo's browser probes, sims and smoke tests name it (page.evaluate runs in the page, outside the module graph)
// Returns Map<name, string[]> of reasons; a name with no entry has none. Test stubs are the caller's job (it needs the test text).
import ts from 'typescript';
import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { moduleFiles } from './module-files.mjs';

const esc = n => n.replace(/[$.*+?^${}()|[\]\\]/g, '\\$&');
const rootFiles = root => moduleFiles(root, { html: true });
function walk(dir, exts, out = []) {
  if (!existsSync(dir)) return out;
  for (const f of readdirSync(dir)) {
    if (f === 'node_modules' || f === 'notes' || f === 'results' || f === 'logs') continue;
    const p = join(dir, f), s = statSync(p);
    if (s.isDirectory()) walk(p, exts, out); else if (exts.test(f)) out.push(p);
  }
  return out;
}
const WIN = /^(?:window|globalThis|self)$/;
const isWindowExpr = e => {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isNonNullExpression(e) || ts.isTypeAssertionExpression?.(e)) e = e.expression;
  // `window`, `globalThis`, `self`, and a jsdom/iframe window: `dom.window`, `doc.defaultView`.
  if (ts.isPropertyAccessExpression(e) && /^(?:window|defaultView|globalThis)$/.test(e.name.text)) return true;
  return ts.isIdentifier(e) && WIN.test(e.text);
};
// Names a file reads through an alias of window: `const w = window as any`, `let g = globalThis`, a destructured `const { x } = window`.
export function aliasReads(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const aliases = new Set(), read = new Set();
  const collect = n => {
    if (ts.isVariableDeclaration(n) && n.initializer && isWindowExpr(n.initializer)) {
      if (ts.isIdentifier(n.name)) aliases.add(n.name.text);
      else if (ts.isObjectBindingPattern(n.name)) for (const el of n.name.elements) read.add((el.propertyName ?? el.name).getText());
    }
    ts.forEachChild(n, collect);
  };
  collect(sf);
  const visit = n => {
    if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && aliases.has(n.expression.text)) read.add(n.name.text);
    else if (ts.isElementAccessExpression(n) && ts.isIdentifier(n.expression) && aliases.has(n.expression.text) && ts.isStringLiteralLike(n.argumentExpression)) read.add(n.argumentExpression.text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return read;
}

export function keepReasons(root, owner, names, { benchDir = join(root, 'bench') } = {}) {
  const why = new Map();
  const add = (n, r) => { const a = why.get(n) ?? []; if (!a.includes(r)) a.push(r); why.set(n, a); };
  const sources = rootFiles(root).map(f => [f, readFileSync(join(root, f), 'utf8')]);
  const others = ['cf-worker', 'public', 'shiro', 'exec-sandbox'].flatMap(d => walk(join(root, d), /\.(js|mjs|cjs|ts|html)$/)).map(p => [p.slice(root.length + 1), readFileSync(p, 'utf8')]);
  for (const n of names) {
    const e = esc(n);
    const handler = new RegExp(`\\bon\\w+\\s*=\\s*\\\\?["'][^"'\\n]*(?<![\\w$.])${e}\\s*\\(`);
    const win = new RegExp(`\\b(?:window|globalThis|self)\\b[^.\\n]{0,14}\\??\\.${e}\\b|\\b(?:window|globalThis|self)\\b\\s*(?:as any\\))?\\s*\\[\\s*['"]${e}['"]|['"\`]${e}['"\`]`);
    for (const [f, t] of [...sources, ...others]) {
      if (handler.test(t)) add(n, `handler in ${f}`);
      if (win.test(t)) add(n, `window access in ${f}`);
    }
  }
  for (const [f, t] of sources) {
    if (!/\.tsx?$/.test(f) || !/\b(?:window|globalThis|self|defaultView)\b/.test(t)) continue;
    const reads = aliasReads(f, t);
    for (const n of names) if (reads.has(n)) add(n, `alias read in ${f}`);
  }
  if (existsSync(benchDir)) {
    const probes = ['browser', 'sim', 'smoke', 'lib', 'scripts'].flatMap(d => walk(join(benchDir, d), /\.(mjs|js|cjs|ts|json|jsonl)$/)).map(p => [p.slice(benchDir.length + 1), readFileSync(p, 'utf8')]);
    for (const n of names) {
      // the bare name, or read off the global object (a probe inside page.evaluate writes window.name)
      const re = new RegExp(`(?<![\\w$.])${esc(n)}(?![\\w$])|\\b(?:window|globalThis|self)\\b(?: as any\\))?\\??\\.${esc(n)}(?![\\w$])`);
      const hit = probes.find(([, t]) => re.test(t));
      if (hit) add(n, `bench ${hit[0]}`);
    }
  }
  return why;
}
