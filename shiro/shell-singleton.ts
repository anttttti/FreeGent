/**
 * shell-singleton.ts — Lazy-initialized Shell backed by FreeGent workspace
 *
 * Provides a single Shell instance per page load. The shell is initialized on
 * first use (lazy) so WASM packages are not fetched until actually needed.
 *
 * Usage:
 *   import { getShell } from './shiro/shell-singleton';
 *   const shell = await getShell();
 *   const result = await shell.execute('ls /workspace');
 */

import { Shell } from './shell';
import { CommandRegistry, COMMAND_CATALOG } from './commands/index';
import { FWFileSystem, WORKSPACE_MOUNT } from './fg-filesystem';

let _shell: Shell | null = null;
let _initPromise: Promise<Shell> | null = null;
let _generation = 0;
/** One filesystem per worker scope: the workspace behind it is the same, its /tmp, home, mkdir folders and listing cache are its own (W1). */
const _scoped = new Map<string, FWFileSystem>();
const SCOPED_MAX = 32;

async function _scopedFs(scope: string): Promise<FWFileSystem> {
    let fs = _scoped.get(scope);
    if (fs) { _scoped.delete(scope); _scoped.set(scope, fs); }   // least recently used goes first: a worker still running keeps its /tmp
    else {
        fs = new FWFileSystem();
        if (_scoped.size >= SCOPED_MAX) _scoped.delete(_scoped.keys().next().value!);
        _scoped.set(scope, fs);
        await fs.init();
    }
    return fs;
}

async function createShell(): Promise<Shell> {
    const commands = new CommandRegistry();
    commands.registerAll(COMMAND_CATALOG);

    // Create FreeGent-backed filesystem
    const fs = new FWFileSystem();
    await fs.init();

    // Create shell; set CWD to workspace root
    const shell = new Shell(fs, commands);
    shell.cwd = WORKSPACE_MOUNT;
    // Sync env['PWD'] so the shell doesn't revert cwd to '/home/user'
    // after the first command (shell.ts line: this.cwd = this.env['PWD'] || this.cwd)
    shell.env['PWD'] = WORKSPACE_MOUNT;

    return shell;
}

/**
 * Get the singleton Shell, initializing it on first call.
 * Subsequent calls return the cached instance immediately.
 */
export async function getShell(): Promise<Shell> {
    if (_shell) return _shell;
    if (_initPromise) return _initPromise;

    const generation = _generation;
    const pending = createShell().then(s => {
        if (_generation === generation) _shell = s;
        return s;
    }).finally(() => { if (_initPromise === pending) _initPromise = null; });
    _initPromise = pending;
    return _initPromise;
}

/**
 * A new shell on the singleton's filesystem and commands, starting in /workspace — for a run
 * that should start fresh, like a new bash process: no variables, functions, aliases, options or
 * traps from earlier runs. The workspace is shared by every call; /tmp and folders made with
 * mkdir are shared by the calls of one scope (a worker), or by all unscoped calls.
 */
export async function newShell(scope?: string): Promise<Shell> {
    const base = await getShell();
    const fs = scope ? await _scopedFs(scope) : base.fs as FWFileSystem;
    fs.resetListing();   // the workspace may have changed since the last run
    const shell = new Shell(fs, base.commands);
    shell.cwd = WORKSPACE_MOUNT;
    shell.env['PWD'] = WORKSPACE_MOUNT;
    return shell;
}

/**
 * Reset the singleton (e.g. after a workspace switch).
 * The next call to getShell() creates a fresh instance.
 */
export function resetShell(): void {
    _generation++;
    _scoped.clear();
    _shell = null;
    _initPromise = null;
}
