#!/usr/bin/env node
// Turn the window-bridge uses of one module into imports (step 5b of the 2026-12-15 plan).
//   node scripts/bridge-to-imports.mjs <owner.ts> [--drop]
// For every other source file that uses a name `owner` puts on window as a free variable, an `import { name } from './owner.js'` is added (merged into an existing
// import of that module). With --drop, a name that no test, string, `window.x` access or data-on* attribute still needs is taken off the owner's Object.assign(window, …),
// off globals.d.ts and off the manifest. Check the result with `npm run typecheck`, `npm run probe:headless` and the tests.
import ts from 'typescript';
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const owner = process.argv[2], drop = process.argv.includes('--drop');
if (!owner) { console.error('usage: bridge-to-imports.mjs <owner.ts> [--drop]'); process.exit(2); }
const manifest = JSON.parse(readFileSync(join(ROOT, 'scripts/boot-manifest.json'), 'utf8'));
const read = f => readFileSync(join(ROOT, f), 'utf8');
// Only a name the owner declares at its top level can be imported: it gets an `export` there. The others (a property of an object, a value assigned in the bridge) stay bridged.
const declRe = n => new RegExp(`^(?:export )?(?:async )?(?:function\\*? |const |let |var |class )${n.replace(/\$/g, '\\$')}\\b`, 'm');
// A name a test replaces (W.name = vi.fn(), vi.spyOn(window, 'name'), delete W.name) must stay a free variable: an import would run the real function past the stub.
const testFiles = ['tests', 'tests/code-review'].flatMap(d => { try { return readdirSync(join(ROOT, d)).filter(f => /\.(ts|js|mjs)$/.test(f)).map(f => `${d}/${f}`); } catch { return []; } });
const testText = testFiles.map(read).join('\n');
const stubbed = n => new RegExp(`\\.${n.replace(/\$/g, '\\$')}\\s*=(?!=)|(?:spyOn|stubGlobal|defineProperty)\\([^)]*['"\`]${n.replace(/\$/g, '\\$')}['"\`]|delete\\s+\\w+\\.${n.replace(/\$/g, '\\$')}\\b|\\b${n.replace(/\$/g, '\\$')}\\s*:\\s*(?:vi\\.fn|async|\\()`).test(testText);
const names = (manifest.bridge[owner] ?? []).filter(n => declRe(n).test(read(owner)) && !stubbed(n));
if (!names.length) { console.error(`${owner}: nothing to convert`); process.exit(0); }
{
  let t = read(owner), changed = false;
  for (const n of names) { if (new RegExp(`^export\\s*\\{[^}]*\\b${n.replace(/\$/g, '\\$')}\\b`, 'm').test(t)) continue; const re = new RegExp(`^((?:async )?(?:function\\*? |const |let |var |class )${n.replace(/\$/g, '\\$')}\\b)`, 'm'); if (re.test(t)) { t = t.replace(re, 'export $1'); changed = true; } }
  if (changed) writeFileSync(join(ROOT, owner), t);
}
const sources = readdirSync(ROOT).filter(f => /\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts') && f !== owner);

function freeUses(file, text) {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const declared = new Set(), used = new Set();
  const visit = n => {
    if (ts.isIdentifier(n)) {
      const p = n.parent, id = n.text;
      if (!names.includes(id)) { ts.forEachChild(n, visit); return; }
      if (ts.isPropertyAccessExpression(p) && p.name === n) return;
      if (ts.isPropertyAssignment(p) && p.name === n) return;
      if ((ts.isVariableDeclaration(p) || ts.isFunctionDeclaration(p) || ts.isParameter(p) || ts.isBindingElement(p) || ts.isClassDeclaration(p) || ts.isImportSpecifier(p) || ts.isMethodDeclaration(p) || ts.isPropertySignature(p) || ts.isPropertyDeclaration(p)) && p.name === n) { declared.add(id); return; }
      if (ts.isTypeReferenceNode(p)) return;
      used.add(id);
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return [...used].filter(n => !declared.has(n));
}

const ownerBase = './' + owner.replace(/\.tsx?$/, '.js');
const touched = [];
for (const f of sources) {
  let text = read(f);
  const need = freeUses(f, text);
  if (!need.length) continue;
  const re = new RegExp(`^import \\{([^}]*)\\} from '${ownerBase.replace(/[./]/g, '\\$&')}';$`, 'm');
  const m = re.exec(text);
  if (m) {
    const have = m[1].split(',').map(s => s.trim()).filter(Boolean);
    const all = [...new Set([...have, ...need])];
    if (all.length === have.length) continue;
    text = text.replace(re, `import { ${all.join(', ')} } from '${ownerBase}';`);
  } else {
    const firstImport = text.search(/^import /m);
    const line = `import { ${need.join(', ')} } from '${ownerBase}';\n`;
    text = firstImport >= 0 ? text.slice(0, firstImport) + line + text.slice(firstImport) : line + text;
  }
  writeFileSync(join(ROOT, f), text); touched.push(`${f}: ${need.join(', ')}`);
}
console.log(touched.length ? touched.join('\n') : 'no source file needed an import');

if (drop) {
  const tests = testFiles.filter(f => !f.endsWith('test-bridge.js'));
  const sourcesAndHtml = [...readdirSync(ROOT).filter(f => /\.(ts|tsx|html)$/.test(f) && !f.endsWith('.d.ts')), 'cf-worker/worker.js'];
  const esc = n => n.replace(/\$/g, '\\$');
  // A test that boots a real headless run (a fixture script, a subprocess) reads the global the module put on window: it cannot be given one by tests/setup.js.
  const usedByFixtures = n => new RegExp(`\\b(?:globalThis|window)\\b[^.\\n]{0,14}\\??\\.${esc(n)}\\b`).test(testText);
  const usedByOther0 = n => sourcesAndHtml.some(f => f !== owner && new RegExp(`\\b(?:window|globalThis)\\b[^.\\n]{0,14}\\??\\.${esc(n)}\\b|['"\`]${esc(n)}['"\`]|data-on\\w+="[^"]*\\b${esc(n)}\\(`).test(read(f)));
  const usedByOther = n => usedByOther0(n) || usedByFixtures(n);
  const usedByTests = n => tests.some(f => new RegExp(`(?<![\\w$])${esc(n)}(?![\\w$])`).test(read(f)));   // any mention: W.name, g.name, (window as any).name, a bare name
  const inSetup = manifest.tests.includes(owner);   // only a module the test setup already loads can hand its names to the tests without loading more
  const gone = names.filter(n => !usedByOther(n) && (!usedByTests(n) || inSetup));
  if (gone.length) {
    let t = read(owner);
    t = t.replace(/^Object\.assign\(window,\s*\{([\s\S]*?)\}\s*\);?/gm, (all, body) => {
      const kept = body.split(',').map(s => s.trim()).filter(s => s && !gone.includes(s.split(':')[0].trim()));
      return kept.length ? `Object.assign(window, { ${kept.join(', ')} });` : '';
    });
    writeFileSync(join(ROOT, owner), t);
    let d = read('globals.d.ts');
    for (const n of gone) d = d.replace(new RegExp(`^\\s*var ${esc(n)}:[^\\n]*\\n`, 'm'), '');
    writeFileSync(join(ROOT, 'globals.d.ts'), d);
    // Names only the tests use as globals: handed to them by tests/test-bridge.js (written here, loaded by tests/setup.js), no longer put on window by the module.
    const bridgeFile = join(ROOT, 'tests/test-bridge.json');
    let map = {}; try { map = JSON.parse(readFileSync(bridgeFile, 'utf8')); } catch {}
    const forTests = gone.filter(usedByTests);
    if (forTests.length) map[owner] = [...new Set([...(map[owner] ?? []), ...forTests])].sort();
    writeFileSync(bridgeFile, JSON.stringify(map, null, 1) + '\n');
    const code = ['// Generated by scripts/bridge-to-imports.mjs from tests/test-bridge.json: the names the tests use as globals that their module no longer puts on window.',
      ...Object.entries(map).flatMap(([mod, ns], i) => [`const _m${i} = await import('../${mod}');`, `Object.assign(window, { ${ns.map(n => `${n}: _m${i}.${n}`).join(', ')} });`])];
    writeFileSync(join(ROOT, 'tests/test-bridge.js'), code.join('\n') + '\n');
    const setup = read('tests/setup.js');
    if (!setup.includes("import('./test-bridge.js')")) writeFileSync(join(ROOT, 'tests/setup.js'), setup.replace("installBenchPolicy();", "installBenchPolicy();\n// The test-only globals of modules that no longer bridge them (scripts/bridge-to-imports.mjs).\nawait import('./test-bridge.js');"));
  }
  console.log(`bridge names dropped: ${gone.join(', ') || 'none'}; kept: ${names.filter(n => !gone.includes(n)).join(', ') || 'none'}`);
}
