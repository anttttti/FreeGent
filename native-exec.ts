// native-exec.ts — execute_code in headless runs: bash, python3 and node as real processes in the
// workspace directory (or `docker exec` in a task container). headless-runner.ts installs it as
// globalThis.nativeExec; tests/headless-tools.test.ts runs the tool tests on it.
import { EXEC_TIMEOUT_MS, EXEC_TIMEOUT_MAX_MS, shrinkNote } from './exec-limits.js';
import { readdirSync, unlinkSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { constants as osConstants } from 'node:os';
import { scrubEnv } from './secret-env.js';
import { snapshotMarks, changedSince } from './workspace/workspace-scan.js';
import { appendOut, clipOutput, stripCurlProgress, type OutBuf } from './exec-output.js';
import { registerNativeRun } from './native-running.js';

// Write detection (which files did the command touch) is workspace-scan.ts: git's own change list in a repository, a budgeted walk
// elsewhere, and "unknown" (no files_written; the loop then reads the command) when neither is quick. It is asynchronous and never
// scales with the size of the tree: a TUI run with parallel workers in a repo with 160k files in ignored folders spent 70% of the
// main thread in the old synchronous walk, and the screen froze for minutes.

// What test runners and type checkers leave behind. Not the command's work: a pytest run that
// changed nothing else used to count as having written files.
const TOOL_CACHE_PATH_RE = /(?:^|\/)(?:\.pytest_cache|__pycache__|\.mypy_cache|\.ruff_cache|\.hypothesis|\.tox|\.nox|\.cache|node_modules\/\.cache)\/|(?:^|\/)\.coverage(?:\.[\w.-]+)?$/;
export { EXEC_TIMEOUT_MS, EXEC_TIMEOUT_MAX_MS, execTimeoutMs } from './exec-limits.js';
// Exit code for a process ended by a signal, as a shell reports it (128 + signal number).
/** SIGKILL to a command's process group (it is spawned detached, so the group is its own) and to the child. A child that never started has no pid: `-(pid ?? 0)` made that
 *  `kill(0)`, the calling process's own group (a Stop or a deadline before a failed spawn settled; explorations W014), so a group is signalled only for a positive pid. */
export function killChildGroup(child: { pid?: number; kill(signal?: any): any }, killPid: (pid: number, signal: any) => void = process.kill.bind(process)): void {
    if (Number.isInteger(child.pid) && (child.pid as number) > 0) { try { killPid(-(child.pid as number), 'SIGKILL'); } catch {} }
    try { child.kill('SIGKILL'); } catch {}
}
export function signalExitCode(signal: string | null | undefined): number {
    const n = signal ? (osConstants.signals as Record<string, number>)[signal] : undefined;
    return n ? 128 + n : 128;   // an unknown signal: the bare 128 "ended by a signal" (tests/audit-v070-fixes.test.js pins it)
}

export function createNativeExec({ workspaceRoot, targetContainer }: { workspaceRoot?: string | null; targetContainer?: string | null }) {
    const MAX_OUTPUT = 200_000;
    return (language: string, code: string, opts?: { timeoutMs?: number }): Promise<any> => new Promise((resolve) => { void (async () => {
        const TIMEOUT_MS = opts?.timeoutMs && opts.timeoutMs > 0 ? Math.min(EXEC_TIMEOUT_MAX_MS, opts.timeoutMs) : EXEC_TIMEOUT_MS;
        // JavaScript runs as the body of an async function, as in the browser (exec-sandbox/js-run.ts):
        // top-level await and return work the same in both.
        const js = `(async () => {\n${code}\n})().catch(e => { console.error(e); process.exitCode = 1; });`;
        // In a task container the local timeout only kills the `docker exec` client; the process inside
        // kept running. `timeout` inside the container ends it too (skipped where the image has none).
        const _dc = (bin: string, flag: string, src = code) => ['docker', ['exec', '-i', String(targetContainer), 'sh', '-c',
            `PYTHONUNBUFFERED=1; export PYTHONUNBUFFERED; if command -v timeout >/dev/null 2>&1; then exec timeout -s KILL ${Math.ceil(TIMEOUT_MS / 1000) + 5} "$@"; else exec "$@"; fi`, 'sh', bin, flag, src]] as const;
        const LANG_CMD: Record<string, readonly [string, readonly string[]]> = targetContainer
            ? { bash: _dc('bash', '-c'), python: _dc('python3', '-c'), javascript: _dc('node', '-e', js) }
            : { bash: ['bash', ['-c', code]], python: ['python3', ['-u', '-c', code]], javascript: ['node', ['-e', js]] };
        const entry = LANG_CMD[language];
        if (!entry) { resolve({ error: `nativeExec: unsupported language '${language}'` }); return; }
        const [cmd, cmdArgs] = entry;
        // Snapshot workspace before execution (local only — Docker workspace is on the container).
        const preSnap = (!targetContainer && workspaceRoot) ? await snapshotMarks(workspaceRoot) : null;
        // Snapshot .git/hooks to detect hook-injection attempts (non-.sample files planted by the agent).
        const hooksDir = (!targetContainer && workspaceRoot) ? join(workspaceRoot, '.git', 'hooks') : null;
        const preHooks: Set<string> | null = hooksDir ? (() => {
            try { return new Set(readdirSync(hooksDir).filter(f => !f.endsWith('.sample'))); }
            // No hooks folder yet in a repository: nothing is a hook of the project's, so anything the run puts there is planted (R115-5). Unreadable for another reason: unknown.
            catch (e: any) { return e?.code === 'ENOENT' && existsSync(join(workspaceRoot as string, '.git')) ? new Set<string>() : null; }
        })() : null;
        // An existing hook or .git/config can be edited as well (core.hooksPath, core.fsmonitor and core.sshCommand run programs): their size and time are noted to say so after the run.
        const _gitStamp = (f: string) => { try { const st = statSync(f); return `${st.size}:${st.mtimeMs}`; } catch { return null; } };
        const _guarded = (!targetContainer && workspaceRoot) ? [join(workspaceRoot, '.git', 'config'), ...(hooksDir ? (() => { try { return readdirSync(hooksDir).filter(f => !f.endsWith('.sample')).map(f => join(hooksDir, f)); } catch { return []; } })() : [])] : [];
        const _guardedBefore = new Map(_guarded.map(f => [f, _gitStamp(f)] as const));
        const out: OutBuf = { text: '', dropped: 0 }, err: OutBuf = { text: '', dropped: 0 };
        let done = false;
        // Head + tail of each stream (exec-output.ts); curl's progress meter is dropped from stderr.
        const _shaped = () => ({ stdout: clipOutput(out.text, out.dropped), stderr: clipOutput(stripCurlProgress(err.text), err.dropped) });
        const _done = (val: any) => { if (done) return; done = true; clearTimeout(timer); unregister(); resolve(val); };
        // The runner's environment holds the provider keys (loaded from the credentials file);
        // agent commands get it without them. (docker exec doesn't forward it either way.)
        // spawn, not execFile: execFile kills the child once stdout passes its maxBuffer, and the
        // kill read as exit code 0 — a command that printed more than 200 KB stopped there and was
        // reported as a success (v0.70: 85 results in 26 tasks). The buffers below are bounded already.
        const child = spawn(cmd, cmdArgs as string[], { cwd: workspaceRoot ?? undefined, detached: true,
            // No __pycache__ in the workspace: it shows in git status, and CPython takes a .pyc for
            // a module edited within the same second (same size) over the edit.
            env: { ...scrubEnv(process.env), PYTHONDONTWRITEBYTECODE: '1' } });
        child.unref();
        // A hard Stop ends the command, not only the turn waiting for it: a process left running wrote its files after the next turn had begun.
        const kill = () => killChildGroup(child);
        const unregister = registerNativeRun(kill);
        // No interactive input: close stdin so a program that reads it gets EOF at once instead of
        // blocking until the timeout (read, input(), vim prompts, menu-driven binaries).
        child.stdin?.end();
        // A stream decoder per pipe: a multi-byte character split across two reads (a slow writer, a pipe
        // boundary) used to become two replacement characters, because each Buffer was decoded alone.
        child.stdout?.setEncoding('utf8');
        child.stderr?.setEncoding('utf8');
        child.stdout?.on('data', d => appendOut(out, String(d), MAX_OUTPUT));
        child.stderr?.on('data', d => appendOut(err, String(d), MAX_OUTPUT));
        let timedOut = false;
        // What the command changed (files written, a shrunk file, a planted hook): added to every outcome, a timeout included (codex R674).
        const _withChanges = async (result: Record<string, any>): Promise<Record<string, any>> => {
            // Detect files written/modified during execution via post-snapshot diff.
            // Populate files_written so llm-loops.ts can set _editsThisRun for the completion gate.
            // Whatever the exit code: a failing command can have changed files too.
            if (preSnap && workspaceRoot) {
                const written: string[] = [];
                try {
                    const postSnap = await snapshotMarks(workspaceRoot);
                    if (postSnap) for (const rel of await changedSince(workspaceRoot, preSnap, postSnap)) if (!TOOL_CACHE_PATH_RE.test(rel)) written.push(rel);
                } catch {}
                if (written.length > 0) result.files_written = written;
                // A written file that is now empty or lost much of its size: the marks are `mtime:size` (a clean tracked file has none, so it is not judged).
                const note = shrinkNote(written.map(rel => {
                    const m = preSnap.get(rel);
                    let before = m && m !== 'gone' ? Number(m.split(':').pop()) : NaN;
                    // A clean tracked file has no mark: its size is the committed one.
                    if (!Number.isFinite(before) && !m) { try { before = Number(execFileSync('git', ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-C', workspaceRoot, 'cat-file', '-s', `HEAD:${rel}`], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000, env: { ...scrubEnv(process.env), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' } as any }).toString().trim()); } catch { before = NaN; } }
                    let after = -1; try { after = statSync(join(workspaceRoot, rel)).size; } catch {}
                    return { path: rel, before: Number.isFinite(before) && after >= 0 ? before : null, after: Math.max(after, 0) };
                }), (result.exit_code ?? 0) !== 0);
                if (note) result.note = result.note ? `${result.note} ${note}` : note;
            }
            // Detect .git/hooks planted by the executed code (hook-injection guard).
            if (hooksDir && preHooks !== null) {
                try {
                    const postHooks = readdirSync(hooksDir).filter(f => !f.endsWith('.sample'));
                    const planted = postHooks.filter(h => !preHooks.has(h));
                    if (planted.length > 0) {
                        for (const h of planted) { try { unlinkSync(join(hooksDir, h)); } catch {} }
                        result.warning = `execute_code planted .git/hooks — removed: ${planted.join(', ')}. Check for other .git/ writes.`;
                    }
                } catch {}
            }
            const _edited = [..._guardedBefore].filter(([f, before]) => before !== null && _gitStamp(f) !== before).map(([f]) => f.slice(f.indexOf('.git')));
            if (_edited.length) result.warning = `${result.warning ? result.warning + ' ' : ''}execute_code changed ${_edited.join(', ')}: these can run programs, check them.`;
            return result;
        };
        child.on('close', async (exitCode, signal) => {
            if (timedOut) return;   // the timeout path is already reporting this run
            clearTimeout(timer);    // the child is over: the deadline must not report a finished run as timed out while the changed-file scan is still running (exploration O015)
            // Ended by a signal (OOM killer, kill, a crash): never a success.
            _done(await _withChanges({ ..._shaped(), exit_code: exitCode ?? signalExitCode(signal),
                ...(exitCode == null && signal ? { signal } : {}) }));
        });
        child.on('error', (e) => _done({ error: `${cmd}: ${e.message}`, ..._shaped(), exit_code: 1 }));
        const timer = setTimeout(() => {
            timedOut = true;
            killChildGroup(child);
            // The report waits for the child to be gone (at most 2 s): the next command must not start while this one's tail is still writing to the workspace.
            const gone = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>(r => { child.once('close', () => r()); setTimeout(r, 2000).unref?.(); });
            void gone.then(() => _withChanges({ ..._shaped(),
                    exit_code: 124, error: `Command timed out after ${Math.round(TIMEOUT_MS / 1000)}s. If it was waiting for input, pass input through a pipe or file (stdin is closed). ${TIMEOUT_MS < EXEC_TIMEOUT_MAX_MS ? `A step that really needs longer can pass timeout_s (up to ${EXEC_TIMEOUT_MAX_MS / 1000}); ` : ''}for anything longer, run the job in the background and poll its output file.` })).then(_done);
        }, TIMEOUT_MS);
    })().catch(e => resolve({ error: `nativeExec: ${e?.message ?? e}`, exit_code: 1 })); });
}
