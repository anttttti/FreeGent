// The tracked-or-not source modules of the app: the root, plus the folders root modules were moved into (scripts/move-modules.mjs).
// Scripts and tests that used to read the root directory read this instead, so a moved module is still seen.
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export const MODULE_DIRS = ['tui', 'git', 'models', 'pyodide', 'workspace'];   // add a folder here when modules are moved into it
const isModule = f => /\.(ts|tsx)$/.test(f) && !f.endsWith('.d.ts');
export function moduleFiles(root, { html = false } = {}) {
  const ok = f => isModule(f) || (html && f.endsWith('.html'));
  const out = readdirSync(root).filter(ok);
  for (const d of MODULE_DIRS) if (existsSync(join(root, d))) out.push(...readdirSync(join(root, d)).filter(ok).map(f => `${d}/${f}`));
  return out;
}
