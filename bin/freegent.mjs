#!/usr/bin/env node
// freegent — one command for the terminal UI and the command-line (pipeline) form. See route.mjs for which runs when.
import { spawn } from 'node:child_process';
import { totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { route, HELP } from './route.mjs';
import { fgVersion } from './version.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const r = route(process.argv.slice(2), { stdinTTY: !!process.stdin.isTTY, stdoutTTY: !!process.stdout.isTTY });

if (r.program === 'help') { console.log(HELP); process.exit(0); }
if (r.program === 'error') { console.error(r.message); process.exit(2); }
if (r.program === 'version') { console.log(fgVersion()); process.exit(0); }

const entry = join(root, r.program === 'tui' ? 'fg-tui.tsx' : 'fg-run.ts');
// The TypeScript sources run through tsx; it is resolved from this package, not from the directory the command is run in.
let loader;
try { loader = import.meta.resolve('tsx'); }
catch { console.error('freegent: the "tsx" package is not installed here. Run `npm install` in ' + root); process.exit(1); }

// Node's default heap limit is 4 GB at most; a TUI run of many hours can pass it. Default: a quarter of the RAM, 2 to 8 GB (never over what the machine
// has to spare), unless the caller set a limit in NODE_OPTIONS or on the command line.
const heapMB = Math.min(8192, Math.max(2048, Math.floor(totalmem() / 1048576 / 4)));
// In a container with a memory limit Node already sizes its heap from that limit, and the 2 GB floor above could exceed it (R98-3): leave it alone there.
const _capped = (process.constrainedMemory?.() ?? 0) > 0 && process.constrainedMemory() < totalmem();
const heapArg = _capped || /--max-old-space-size/.test(process.env.NODE_OPTIONS ?? '') ? [] : [`--max-old-space-size=${heapMB}`];
const child = spawn(process.execPath, [...heapArg, '--import', loader, entry, ...r.args], {
    stdio: 'inherit', cwd: process.cwd(), env: { ...process.env, NODE_NO_WARNINGS: process.env.NODE_NO_WARNINGS ?? '1', NODE_ENV: process.env.NODE_ENV ?? 'production' },
});
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { try { child.kill(sig); } catch {} });
child.on('error', e => { console.error('freegent: could not start: ' + e.message); process.exit(1); });
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 128 + ({ SIGINT: 2, SIGTERM: 15, SIGHUP: 1 }[signal] ?? 1) : 1)));
