// Type-check cf-worker/worker.js (`// @ts-check`) against the Workers runtime types. Those come with wrangler, in cf-worker/node_modules (`cd cf-worker && npm ci`);
// without them (the root `npm ci` does not install them) there is nothing to check against, so the step says so and passes.
import { existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
const root = join(dirname(fileURLToPath(import.meta.url)), '..');
if (!existsSync(join(root, 'cf-worker/node_modules/@cloudflare/workers-types/index.d.ts'))) { console.log('worker typecheck: skipped (cf-worker/node_modules is not installed)'); process.exit(0); }
// The compiler is run with this Node, not through npx: on Windows npx is npx.cmd and cannot be spawned directly.
try { execFileSync(process.execPath, [join(root, 'node_modules/typescript/bin/tsc'), '-p', 'cf-worker/tsconfig.json'], { cwd: root, stdio: 'inherit' }); console.log('worker typecheck: cf-worker/worker.js clean'); }
catch (e) { if (e.status == null) console.error(`worker typecheck did not run: ${e.message}`); process.exit(1); }
