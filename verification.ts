// verification.ts — what a finished run can truthfully say about its change.
//
// `finish.signal: complete` is a control-flow outcome: the agent said it was done. It does not say that the
// change was checked. v0.70 SWE Lite had 24 `complete` signals and 10 resolved; Flask 4992 passed completion
// with a mock-class test and then an import failure. The four states are derived from the step records the
// run already produces:
//   no_change            nothing in the workspace was changed
//   unverified           changed, and no check ran after the last change
//   verified             changed, and a test/compile check run after the last change exited 0, and no kind of check that failed since has gone unrepeated
//   failed_verification  changed, and the last check after the last change failed
// A check that never ran a test (pytest exit 4/5 "collected 0 items", a command that was not found) is
// neither: v0.72 Lite had 11 of 17 failed_verification runs whose last "check" was a graded test id that does
// not exist in the checkout (the real tests arrive with the grader's patch) or a missing `pytest`. Such a run
// is `unverified`.
export type Verification = 'no_change' | 'unverified' | 'verified' | 'failed_verification';

import { shellWrites } from './shell-writes.js';
import { isTaskPath } from './task-status.js';
import { WORKSPACE_WRITE_TOOLS } from './tool-effects.js';

const WRITE_TOOLS = new Set(WORKSPACE_WRITE_TOOLS);
// Test runners, compilers and syntax checks. A script that merely ran is not a check.
const CHECK_RE = /\b(?:pytest|py\.test|unittest|nosetests|tox|nox|manage\.py\s+test|npm\s+(?:run\s+)?(?:test|build)|yarn\s+(?:run\s+)?(?:test|build)|pnpm\s+(?:run\s+)?(?:test|build)|bun\s+(?:run\s+)?(?:test|build)|deno\s+(?:test|check)|go\s+test|cargo\s+(?:test|check|build)|make\s+(?:test|check)|(?:mvn|mvnw)\s+(?:-\S+\s+)*test|(?:gradle|gradlew)\s+test|ctest|jest|vitest|rspec|phpunit|py_compile|compileall|node\s+--check|tsc\b|check_page)\b/;
// A path that is a test, not the code under test: a tests/ or specs/ folder, test_x.py, x_test.go, x.test.ts.
export const TEST_PATH_RE = /(^|\/)(tests?|testing|specs?)\/|(^|\/)test_|_test\.|\.test\./;
// Collection and import failures of the environment, not of the code under test.
const ENV_BROKEN_RE = /ModuleNotFoundError|ImportError|cannot import name|No module named|ERROR collecting|INTERNALERROR|conftest\.py.*(?:Error|error)|was removed in the NumPy|has no attribute '(?:Mapping|MutableMapping|Iterable|Callable|unicode_)'/;
// `tmp` and `scratch` name scratch anywhere in a path; the vaguer `temp`, `repro*`, `debug*`, `_probe*` only as the first component (`repro.py`, `./debug_x.py`), so a project's src/debug/ or tests/temp_parser.py is not discarded (codex R975).
const SCRATCH_RE = /(?:^|\/)(?:tmp|scratch)(?:[_./-]|$)|^\.?\/?(?:temp|repro\w*|reproduc\w*|debug\w*|_probe\w*)(?:[_./-]|$)|\.(?:tmp|bak|orig|pyc)$|__pycache__|\.pytest_cache/i;

// `deleted`: paths whose last change was a deletion (delete_file, or undo_write removing a file it had created), so a missing file is the
// intended result, not a broken one (codex Review936).
// `failing`: the kinds of check (tsc, vitest, pytest, a page check) that failed since the last change and have not passed since. A pass of another kind does not clear them.
interface VerificationState { edits: number; changedSinceCheck: boolean; lastCheck: 'pass' | 'fail' | null; files: Set<string>; deleted: Set<string>; failing: Set<string> }
export const newVerification = (): VerificationState => ({ edits: 0, changedSinceCheck: false, lastCheck: null, files: new Set(), deleted: new Set(), failing: new Set() });
// The kind comes from the command that runs the check, not from the first runner name anywhere in the text: a name in a comment or a quoted string is data, and a later pass of the
// other kind used to clear a failure it did not cover (explorations W011).
// A compound (`npx tsc --noEmit && npx vitest run`) is every kind in it: when it fails the failure may be any of them, and a later pass of one does not clear the others (Codex review of 3da162b).
const _kinds = (call: any): string[] => call?.name === 'check_page' ? ['page'] : (_checkCommands(String(call?.args?.code ?? '')).map(c => (CHECK_RE.exec(c)?.[0] ?? 'check').replace(/\s+/g, ' ')).filter((k, i, a) => a.indexOf(k) === i).slice(0) || ['check']);

/** Whether the call changed the workspace (scratch files do not count) and which files it names. */
function _changedInfo(call: any): { changed: boolean; files: string[]; deleted?: boolean; gone?: string[] } {
    const none = { changed: false, files: [] as string[] };
    const r = call?.result;
    if (!call || !r || typeof r !== 'object' || (r.error && !(call.name === 'execute_code' && Array.isArray(r.files_written) && r.files_written.length))) return none;   // a command that timed out after writing still wrote (review of 7bd4d5d)
    if (WRITE_TOOLS.has(call.name)) {
        const path = String(call.result?.path ?? call.args?.path ?? '');   // the tool's normalized path first: `/workspace/fg-tasks/001-x.md` is the task card (review of 6cd1c5b)
        const deleted = call.name === 'delete_file' || (call.name === 'undo_write' && /\bdeleted\b/i.test(String(r.note ?? '')));
        // A task file (fg-tasks/: the board's cards, ticked and logged as work goes) is the framework's bookkeeping: writing it after a
        // check did not change what was checked. Other files that look like bookkeeping (memory/, logs/) can be what the user asked for.
        return SCRATCH_RE.test(path) || isTaskPath(path) ? none : { changed: true, files: path ? [path] : [], deleted };
    }
    // Workers' edits reach the workspace when run_workers applies them: they are the run's edits as much as the Director's (codex Review939).
    if (call.name === 'run_workers') {
        // Also what a blocked or conflicted worker left on disk (incomplete, kept-version files): they are edits of the run too. Task files are the board's, not the run's.
        const files = [...(Array.isArray(r.applied) ? r.applied : []), ...(Array.isArray(r.conflictsResolved) ? r.conflictsResolved : []), ...(Array.isArray(r.incomplete) ? r.incomplete : []), ...Object.keys(r.conflictsNotMerged ?? {})]
            .filter((f: any) => typeof f === 'string' && !SCRATCH_RE.test(f) && !isTaskPath(f));
        return { changed: files.length > 0, files };
    }
    if (call.name === 'execute_code') {
        if (Array.isArray(r.files_written) && r.files_written.length) {
            const files = r.files_written.filter((f: any) => typeof f === 'string' && !SCRATCH_RE.test(f));
            const gone = (Array.isArray(r.files_deleted) ? r.files_deleted : []).filter((f: any) => typeof f === 'string' && !SCRATCH_RE.test(f) && !files.includes(f));
            // Written and removed in one run: the removals are on purpose too (`gone`). Only scratch files written, but a project file removed: fall through to the deletion.
            if (files.length || !gone.length) return { changed: files.length > 0, files, ...(files.length && gone.length ? { gone } : {}) };
        }
        // The browser Local Sandbox reports what a command deleted (files_deleted): a change, and a deletion on purpose (codex R1124).
        if (Array.isArray(r.files_deleted) && r.files_deleted.length) {
            const files = r.files_deleted.filter((f: any) => typeof f === 'string' && !SCRATCH_RE.test(f));
            if (files.length) return { changed: true, files, deleted: true };
        }
        // Task containers do not report files_written: read the command (redirects, tee, in-place
        // edits, patch / git apply). v0.70: 3 of the resolved SWE patches were made this way.
        // A command that failed may still have written what it redirected before it failed (`printf x > f; false`); a patch that failed was not applied (codex R974).
        const failed = r.exit_code !== 0 && r.exit_code != null;
        const code = String(call.args?.code ?? '');
        const lang = String(call.args?.language ?? 'bash');
        if (lang === 'bash' || lang === 'sh' || lang === 'shell') {
            const w = shellWrites(code);
            const files = w.paths.filter(p => !SCRATCH_RE.test(p));
            // A patch applied from /tmp still changed the workspace: its own path says nothing.
            if ((w.patched && !failed) || files.length) return { changed: true, files };
        }
        // Every mode that can write: w, a, x, and the "+" forms of r (`r+` edits an existing file; codex R969).
        const m = code.match(/open\(\s*['"]([^'"]+)['"]\s*,\s*['"](?:[wax]|r\+)/);
        if (m && !SCRATCH_RE.test(m[1])) return { changed: true, files: [m[1]] };
    }
    return none;
}
// A runner that started and ran no test: pytest's "collected 0 items" / "no tests ran" (exit 4 usage error, 5 no
// tests), unittest's "Ran 0 tests", Django's "Found 0 test(s)", a runner that is not installed (126/127).
const NO_TESTS_RE = /collected 0 items|\bno tests ran\b|no tests collected|ERROR: (?:file or directory )?not found|\bRan 0 tests\b|Found 0 test\(s\)|\[no test files\]|no test files|testing: warning: no tests to run|No tests found, exiting with code 0|No test files found|command not found|: not found$/m;
// A check is a command that RUNS a runner, not code that merely contains its name: a quoted pytest command that is printed, a grep for "pytest", a file called
// docs/pytest.txt are data (codex R78). Quoted strings, comments and heredoc bodies are blanked; the code is cut into simple commands; each is looked at from its
// first word on, after the wrappers that only start another command (cd, env assignments, time, timeout, sudo, python -m, uv run, npx, docker exec, bash -c).
const _WRAP = '(?:\\w+=\\S*|time|env|sudo|nice(?:\\s+-n\\s*\\d+)?|exec|command|xvfb-run(?:\\s+-a)?|timeout\\s+\\S+|(?:uv|poetry|pipenv|pdm|hatch)\\s+run|npx|bundle\\s+exec|docker\\s+exec(?:\\s+-\\S+)*\\s+\\S+|python[\\d.]*(?:\\s+-[A-Za-z]+)*(?:\\s+-m)?)';
const CHECK_AT_START_RE = new RegExp(`^(?:${_WRAP}\\s+)*(?:${CHECK_RE.source})`);
// The simple commands of `code`, with the data blanked (what isCheckCommand and the kind of a check both look at).
function _commands(code: string): string[] {
    let t = String(code ?? '');
    t = t.replace(/\b(?:ba|z)?sh\s+-l?c\s+(['"])([\s\S]*?)\1/g, '\n$2\n');                  // the program a shell is told to run is a command
    t = t.replace(/<<-?\s*['"]?(\w+)['"]?[^\n]*\n[\s\S]*?\n\s*\1\b/g, ' ')                     // heredoc bodies are data
         .replace(/'[^']*'/g, "''").replace(/"(?:[^"\\]|\\.)*"/g, '""').replace(/#.*$/gm, '');
    return t.split(/&&|\|\||;|\n|\||\(|\)/).map(seg => seg.trim().replace(/^[!{]\s*/, '').replace(/^\.\/(?=(?:mvnw|gradlew)\b)/, ''));
}
// The check commands of `code`: the ones that run a runner (not test discovery, codex R977).
function _checkCommands(code: string): string[] {
    return _commands(code).filter(c => c && !/\b(?:vitest|jest)\s+(?:list(?=\s|$)|(?:\S+\s+)*--(?:listTests|list)(?=[\s=]|$))/.test(c) && CHECK_AT_START_RE.test(c));
}
export function isCheckCommand(code: string): boolean { return _checkCommands(code).length > 0; }
function _isCheckCall(call: any): boolean {
    return call?.name === 'execute_code' && isCheckCommand(String(call.args?.code ?? ''));
}
/** The call was a check command, but nothing was tested (see the header). */
export function checkDidNotRun(call: any): boolean {
    if (!_isCheckCall(call)) return false;
    const r = call.result;
    if (!r || typeof r !== 'object' || r.exit_code == null) return false;
    if (r.exit_code === 126 || r.exit_code === 127) return true;
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    // A failing run that happens to print "not found" in a test's own message is a failure; only the
    // runner's own "nothing collected" banners count, and for exit 0 only when no test ran.
    if ((r.exit_code === 4 || r.exit_code === 5) && /\b(?:pytest|py\.test)\b/.test(String(call.args?.code ?? ''))) return true;
    // `go test ./...` prints `? pkg [no test files]` for a package without tests and `ok  pkg` for one that ran: a passing package makes the run a run (review of a15a727).
    return NO_TESTS_RE.test(out) && !/\b[1-9]\d* (?:passed|failed|errors?)\b/.test(out) && !/^ok\s+\S+/m.test(out);
}
/** A check_page result as a check. Pass: the page loaded, reported no errors, drew something, met every expectation. Fail: errors, a blank
 *  page, an unmet expectation, or the refusal of a page that crashed the tab. Neither: the page did not run, or the call itself failed
 *  (not an HTML file, not in the workspace): nothing was checked. A page that loads cleanly is a smoke check, not proof of every criterion. */
function _pageCheck(call: any): 'pass' | 'fail' | null {
    const r = call.result;
    if (!r || typeof r !== 'object') return null;
    if (r.crashed === true) return 'fail';
    if (r.error) return null;
    if ((Array.isArray(r.errors) && r.errors.length) || r.blank === true || r.expectations_met === false) return 'fail';
    return r.loaded === true ? 'pass' : null;
}
function _check(call: any): 'pass' | 'fail' | null {
    if (call?.name === 'check_page') return _pageCheck(call);
    if (!_isCheckCall(call)) return null;
    const r = call.result;
    if (!r || typeof r !== 'object' || r.exit_code == null) return null;
    if (checkDidNotRun(call)) return null;
    const out = `${r.stdout ?? ''}\n${r.stderr ?? ''}`;
    // `pytest >/dev/null 2>&1 || true`: the exit status is not the runner's, so exit 0 proves nothing unless the output shows the
    // passes (codex Review915: such a call made the run `verified` whatever pytest said).
    if (r.exit_code === 0 && /\|\|\s*(?:true|:|exit\s+0)\b/.test(String(call.args?.code ?? ''))
        && !/\b[1-9]\d* passed\b|^OK\b|\bFound 0 errors\b|\b0 errors?\b/m.test(out)) return null;
    // Exit 0 with a runner that printed failures (a wrapper that swallows the status) is not a pass.
    // "0 failed" and tsc's "Found 0 errors." are passes: the count must be non-zero.
    if (r.exit_code === 0 && !/\b[1-9]\d* (?:failed|errors?)\b|^FAILED\b|Traceback \(most recent call last\)/m.test(out)) return 'pass';
    // The check could not run (old repository, newer Python/NumPy installed): says nothing about the change.
    if (ENV_BROKEN_RE.test(out)) return null;
    return 'fail';
}

/** Fold one step record (as written to the run log) into the state. */
export function noteStep(st: VerificationState, record: { toolCalls?: any[] } | null | undefined): VerificationState {
    for (const c of record?.toolCalls ?? []) {
        const ch = _changedInfo(c);
        if (ch.changed) {
            st.edits++; st.changedSinceCheck = true; st.lastCheck = null; st.failing.clear();
            for (const f of ch.files) { st.files.add(f); if (ch.deleted) st.deleted.add(f); else st.deleted.delete(f); }
            for (const f of ch.gone ?? []) { st.files.add(f); st.deleted.add(f); }
        }
        const k = _check(c);
        if (k) {
            st.lastCheck = k; st.changedSinceCheck = false;
            // `tsc` failed on a missing import, then `vitest` on one file passed, and the run was `verified` (refcompare 2026-11-17, R1r2).
            const ks = _kinds(c); if (!ks.length) ks.push('check');
            for (const kind of ks) { if (k === 'fail') st.failing.add(kind); else st.failing.delete(kind); }
        }
    }
    return st;
}

export function verdict(st: VerificationState): Verification {
    if (st.edits === 0) return 'no_change';
    if (st.changedSinceCheck || st.lastCheck === null) return 'unverified';
    return st.lastCheck === 'pass' && !st.failing.size ? 'verified' : 'failed_verification';
}
