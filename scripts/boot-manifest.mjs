#!/usr/bin/env node
// The module boot lists and the window bridge, written down once (scripts/boot-manifest.json) and checked against the three lists that load modules by hand:
// index.html (browser), headless-runner.ts (headless/TUI) and tests/setup.js (tests), and against the names modules put on `window`.
//   node scripts/boot-manifest.mjs --check   fail when a list or the bridge differs from the manifest (tests/boot-manifest.test.ts runs this)
//   node scripts/boot-manifest.mjs --write   regenerate the manifest after adding a module or a bridged name on purpose
// The three lists are intentionally different subsets (the browser app, what a headless run needs, what most tests need): the manifest records which target loads which module and in what order.
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = f => readFileSync(join(ROOT, f), 'utf8');
const norm = f => f.replace(/^\.\//, '').replace(/^\.\.\//, '').replace(/\.js$/, '.ts');

// Words that can appear in the value of a bridged entry (an inline function) and are not names.
const KEYWORDS = new Set('async await const let var for while if else return function new typeof void delete in of try catch finally throw switch case break continue default do class extends this null true false undefined yield'.split(' '));

export function currentLists() {
  const browser = [...read('index.html').matchAll(/<script type="module" src="([^"]+)"/g)].map(m => norm(m[1]));
  const headless = [...read('headless-runner.ts').matchAll(/^import ['"]\.\/([^'"]+)['"];/gm)].map(m => norm(m[1]));
  const tests = [...read('tests/setup.js').matchAll(/^\s*await import\(['"]\.\.\/([^'"]+)['"]\)/gm)].map(m => norm(m[1]));
  // Names a module puts on window at its top level (`Object.assign(window, { a, b })`), by file.
  const bridge = {};
  for (const f of readdirSync(ROOT).filter(f => /\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts'))) {
    const names = new Set();
    for (const m of read(f).matchAll(/^Object\.assign\(window,\s*\{([\s\S]*?)\}\s*\)/gm))
      for (const n of m[1].replace(/\/\/[^\n]*/g, '').matchAll(/(?:^|[,\s])([A-Za-z_$][\w$]*)\s*(?::|,|\s|$)/g)) if (!KEYWORDS.has(n[1])) names.add(n[1]);
    if (names.size) bridge[f] = [...names].sort();
  }
  return { browser, headless, tests, bridge };
}

const MANIFEST = join(ROOT, 'scripts/boot-manifest.json');
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const now = currentLists();
  if (process.argv.includes('--write')) { writeFileSync(MANIFEST, JSON.stringify(now, null, 1) + '\n'); console.log('boot-manifest: written'); }
  else {
    const was = JSON.parse(readFileSync(MANIFEST, 'utf8')), problems = [];
    for (const k of ['browser', 'headless', 'tests']) {
      for (const f of now[k]) if (!was[k].includes(f)) problems.push(`${k}: ${f} is loaded but not in the manifest`);
      for (const f of was[k]) if (!now[k].includes(f)) problems.push(`${k}: ${f} is in the manifest but no longer loaded`);
      if (!problems.length && now[k].join() !== was[k].join()) problems.push(`${k}: the load order changed`);
    }
    for (const [f, names] of Object.entries(now.bridge)) for (const n of names) if (!(was.bridge[f] ?? []).includes(n)) problems.push(`bridge: ${f} puts a new name on window: ${n} (import it where it is used instead; regenerate the manifest only if a global is really needed)`);
    // The other direction: a name or a whole module that the manifest records and the code no longer puts on window breaks the classic-script consumers silently.
    for (const [f, names] of Object.entries(was.bridge)) for (const n of names) if (!(now.bridge[f] ?? []).includes(n)) problems.push(`bridge: ${f} no longer puts ${n} on window (run --write if that is on purpose)`);
    if (problems.length) { console.error(problems.map(p => '  ✗ ' + p).join('\n')); process.exit(1); }
    console.log('boot-manifest: lists and bridge match');
  }
}
