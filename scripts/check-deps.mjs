#!/usr/bin/env node
// Dependency gate: (1) npm audit must show no high/critical advisory unless listed in .dep-allow.json,
// (2) every lockfile package that is new or changed against a baseline must be at least 7 days old,
// (5) public/vendor files are pinned by hash in scripts/vendor.lock.json.
// (3) package.json versions must be exact (no ^ ~ ranges), (4) every lock entry must carry an integrity hash.
// Usage: node scripts/check-deps.mjs [dir=.] [--base <git-ref>=HEAD]   (dir: a folder with package.json + package-lock.json)
// Exceptions live in .dep-allow.json at the repo root; each needs a reason and an expiry date:
//   { "audit": { "GHSA-xxxx-xxxx-xxxx": { "reason": "...", "expires": "2027-03-01" } },
//     "age":   { "name@1.2.3": { "reason": "...", "expires": "2027-01-01" } } }
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { resolve, relative } from 'node:path';

const args = process.argv.slice(2);
const baseIdx = args.indexOf('--base');
const base = baseIdx >= 0 ? args.splice(baseIdx, 2)[1] : 'HEAD';
if (!base) { console.error('check-deps: --base needs a git ref'); process.exit(2); }
const dir = resolve(args[0] || '.');
const MIN_AGE_DAYS = 7;
const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim();
const allow = existsSync(`${root}/.dep-allow.json`) ? JSON.parse(readFileSync(`${root}/.dep-allow.json`, 'utf8')) : {};
const now = Date.now();
const problems = [];
const allowed = (section, key) => {
  const e = allow[section]?.[key];
  if (!e) return false;
  if (!e.reason || !e.expires || Date.parse(e.expires) < now) { problems.push(`${section} exception ${key} is expired or has no reason/expiry`); return false; }
  return true;
};

const pkg = JSON.parse(readFileSync(`${dir}/package.json`, 'utf8'));
const lock = JSON.parse(readFileSync(`${dir}/package-lock.json`, 'utf8'));

// (3) exact versions
for (const sec of ['dependencies', 'devDependencies', 'optionalDependencies'])
  for (const [n, v] of Object.entries(pkg[sec] || {}))
    if (!/^\d+\.\d+\.\d+(-[\w.]+)?$/.test(v)) problems.push(`package.json ${sec}.${n} is "${v}", not an exact version`);

// (4) integrity
for (const [k, v] of Object.entries(lock.packages || {}))
  if (k && !v.link && v.resolved?.startsWith('http') && !v.integrity) problems.push(`lockfile entry ${k} has no integrity hash`);

// (4b) source: the age and audit gates know the npm registry only; a git, tarball or file dependency would pass both unseen
for (const [k, v] of Object.entries(lock.packages || {}))
  if (k && !v.link && v.resolved && !v.resolved.startsWith('https://registry.npmjs.org/') && !allowed('source', k)) problems.push(`lockfile entry ${k} is resolved from ${v.resolved.slice(0, 80)}, not the npm registry`);

// (5) vendored browser libraries (public/vendor): not in package.json, so not covered by the audit or the age gate. Each file is pinned by hash in scripts/vendor.lock.json;
// an unlisted file, a changed file or a library marked end of life without an exception (.dep-allow.json "vendor") fails.
const vendorDir = `${dir}/public/vendor`, vendorLock = `${dir}/scripts/vendor.lock.json`;
if (existsSync(vendorDir) && existsSync(vendorLock)) {
  const listed = new Map(JSON.parse(readFileSync(vendorLock, 'utf8')).files.map(e => [e.file, e]));
  // A symlink or other non-regular entry is neither walked nor hashed, so it would pass unpinned: it is a problem of its own (R114-12).
  const walk = (d, pre = '') => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? walk(`${d}/${e.name}`, `${pre}${e.name}/`) : e.isFile() ? [`${pre}${e.name}`] : (problems.push(`vendor: public/vendor/${pre}${e.name} is not a regular file`), []));
  const found = walk(vendorDir);
  for (const f of found) {
    const e = listed.get(f);
    if (!e) { problems.push(`vendor: public/vendor/${f} is not in scripts/vendor.lock.json`); continue; }
    if (createHash('sha256').update(readFileSync(`${vendorDir}/${f}`)).digest('hex') !== e.sha256) problems.push(`vendor: public/vendor/${f} differs from its pinned hash (update scripts/vendor.lock.json if the change is deliberate)`);
    if (e.eol && !allowed('vendor', f)) problems.push(`vendor: ${f} (${e.version ?? 'unversioned'}) is end of life: ${e.eol}`);
  }
  for (const f of listed.keys()) if (!found.includes(f)) problems.push(`vendor: ${f} is in scripts/vendor.lock.json but not in public/vendor`);
}

// (1) audit
const aud = spawnSync('npm', ['audit', '--json'], { cwd: dir, encoding: 'utf8', maxBuffer: 1 << 26 });
try {
  const vulns = JSON.parse(aud.stdout).vulnerabilities || {};
  for (const [name, v] of Object.entries(vulns)) {
    if (!['high', 'critical'].includes(v.severity)) continue;
    const ids = v.via.filter(x => x.url).map(x => x.url.split('/').pop());
    if (!ids.length) continue; // reported through the package it depends on
    const open = ids.filter(id => !allowed('audit', id));
    if (open.length) problems.push(`audit: ${name} (${v.severity}, ${v.range}): ${open.join(', ')}`);
  }
} catch { problems.push(`npm audit gave no JSON (offline?): ${(aud.stderr || aud.stdout).slice(0, 200)}`); }

// (2) age of new or changed packages
const rel = relative(root, `${dir}/package-lock.json`);
let baseLock = {};
try { baseLock = JSON.parse(execFileSync('git', ['show', `${base}:${rel}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1 << 28 })); } catch { /* no baseline: check everything */ }
const had = new Set(Object.entries(baseLock.packages || {}).map(([k, v]) => `${k}@${v.version}`));
const fresh = [];
for (const [k, v] of Object.entries(lock.packages || {})) {
  if (!k || v.link || !v.resolved?.startsWith('https://registry.npmjs.org/') || had.has(`${k}@${v.version}`)) continue;
  fresh.push([k.slice(k.lastIndexOf('node_modules/') + 13), v.version]);
}
const uniq = [...new Map(fresh.map(([n, ver]) => [`${n}@${ver}`, [n, ver]])).values()];
let i = 0;
await Promise.all(Array.from({ length: 8 }, async () => {
  while (i < uniq.length) {
    const [n, ver] = uniq[i++];
    if (allowed('age', `${n}@${ver}`)) continue;
    try {
      const r = await fetch(`https://registry.npmjs.org/${n.replace('/', '%2f')}`, { signal: AbortSignal.timeout(30000) });
      if (!r.ok) throw new Error(`the registry answered ${r.status}`);   // a 429 or 5xx is not "no publish time" (F-R27-7)
      const t = (await r.json()).time?.[ver];
      if (!t) problems.push(`age: no publish time for ${n}@${ver}`);
      else if (now - Date.parse(t) < MIN_AGE_DAYS * 864e5) problems.push(`age: ${n}@${ver} was published ${t.slice(0, 10)}, under ${MIN_AGE_DAYS} days ago`);
    } catch (e) { problems.push(`age: could not check ${n}@${ver}: ${e.message}`); }
  }
}));

console.log(`check-deps ${relative(root, dir) || '.'}: ${Object.keys(lock.packages).length - 1} locked, ${uniq.length} new vs ${base}`);
if (problems.length) { console.error(problems.map(p => '  ✗ ' + p).join('\n')); process.exit(1); }
console.log('  ✓ exact versions, integrity, audit, age, vendored libraries');
