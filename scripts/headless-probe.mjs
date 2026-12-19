// Boot the full headless import chain (no agent run) and verify the module-visibility
// fix: the helpers workers.js needs must now be reachable via globalThis.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.WORKSPACE_ROOT = mkdtempSync(join(tmpdir(), 'fg-probe-ws-'));   // its own workspace: two probes at once must not share one
import(new URL('../headless-runner.ts', import.meta.url).href).then(mod => {
    // Names modules import from each other (detectors, history, retry) are not on globalThis any more: only what is still bridged is checked here.
    const need = ['_runToolCalls', 'callOAI', 'convoLogTurn', 'runTurn', 'agentSend', 'loadSkills', 'validateOutput', 'setBrowserBridge', 'saveMcpServers', 'addMcpServer', 'mcpToolSpecs'];
    const missing = need.filter(n => typeof globalThis[n] !== 'function' && typeof globalThis.window?.[n] !== 'function');
    console.log('run() exported:', typeof mod.run === 'function');
    console.log('globalThis visibility:', missing.length === 0 ? 'ALL PRESENT' : 'MISSING: ' + missing.join(', '));
    const gt = need.filter(n => typeof globalThis[n] === 'function');
    console.log(`directly on globalThis: ${gt.length}/${need.length}`);
    // exit once stdout is written: process.exit right after console.log drops what a pipe has not taken yet
    process.stdout.write('', () => { try { rmSync(process.env.WORKSPACE_ROOT, { recursive: true, force: true }); } catch {} process.exit(missing.length ? 1 : 0); });
}).catch(e => { process.stderr.write(`BOOT FAILED: ${e.stack}\n`, () => { try { rmSync(process.env.WORKSPACE_ROOT, { recursive: true, force: true }); } catch {} process.exit(2); }); });
