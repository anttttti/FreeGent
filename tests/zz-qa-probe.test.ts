// Wave Q25 probe — two Q23 code-reading findings, tested against the REAL code paths.
// EXAMINATION-ONLY: no product file changed. qa.ts is reached through the window bridge that
// tests/setup.js installs (qa.ts:1084 Object.assign(window, { transitionTask, ... })), the same
// route tests/qa-project-tests.test.js uses; completion-gates.ts is imported directly like
// tests/completion-gates.test.ts. A probe asserts what the code ACTUALLY does today, including
// defects — the suite stays green while documenting the false-pass / bypass.
const W = globalThis as any;
await import('../qa.ts');
import { runCompletionGates, type GateContext } from '../completion-gates.ts';
import { gatesPassedDone } from '../qa.ts';

const STUBBED = ['agentListFiles', 'agentReadFile', 'agentWriteFile', 'agentDeleteFile', 'callLLMComplete', 'refreshTasks', 'executeToolAsync', '_hasBashOrCode', 'runPageCheck'];
let saved: Record<string, any>, files: Record<string, string>, runs: any[];

const TASK = 'fg-tasks/011-qa-probe.md';
const task = (front: string) => `---\nid: 011\ntitle: QA probe\nstatus: in-review\n${front}---\n# QA probe\nDoes the thing.\n`;

beforeEach(() => {
    saved = Object.fromEntries(STUBBED.map(k => [k, W[k]]));
    files = { [TASK]: task('qa: unverified\n') };
    runs = [];
    W.agentListFiles = async () => Object.keys(files).map(name => ({ name }));
    W.agentReadFile = async (p: string) => { if (!(p in files)) throw new Error(`File not found: ${p}`); return files[p]; };
    W.agentWriteFile = async (p: string, c: string) => { files[p] = c; };
    W.agentDeleteFile = async (p: string) => { delete files[p]; };
    W.refreshTasks = async () => {};
    W.callLLMComplete = async () => { throw new Error('no reviewer in probe'); };
    W.executeToolAsync = async (_n: string, args: any) => { runs.push(args.code); return { stdout: 'ok', stderr: '', exit_code: 0 }; };
    W.runPageCheck = undefined;                                  // gate_page_check → skipped: no browser here
    W._hasBashOrCode = () => true;
    localStorage.setItem('fg_qa_enabled', 'true');
    localStorage.setItem('fg_qa_test_runner', 'true');
    localStorage.setItem('fg_qa_acceptance_review', 'false');    // gate_acceptance_review → skipped: turned off
    // fg_qa_regression_guard defaults to off (config.ts:468) → gate_regression_guard → skipped.
});
afterEach(() => { for (const k of STUBBED) W[k] = saved[k]; localStorage.clear(); delete process.env.FG_EXPERIMENTS; });

describe('Q25 probe T2 — test-runner "skipped" reaches done with qa: verified and zero tests', () => {
    it('A. no sandbox: gate answers skipped, the task still reaches done, and a prior qa: unverified is FLIPPED to verified', async () => {
        W._hasBashOrCode = () => false;                          // qa.ts:590 → { blocks: false, outcome: 'skipped' }
        const r = await W.transitionTask(TASK, 'done');
        expect(r.transitioned).toBe(true);                       // the done went through
        expect(r.unverified).toBeUndefined();                    // skipped ≠ unknown: no unverified list is returned
        expect(runs).toHaveLength(0);                            // ZERO tests were executed
        expect(files[TASK]).toMatch(/status: done/);
        expect(files[TASK]).toMatch(/qa: verified/);             // qa.ts:1071-1072 upgrades the old unverified mark
        expect(files['memory/log.md']).toMatch(/test-runner –/); // the log honestly says skipped; the frontmatter says verified
    });

    it('B. sandbox but no test files: same skip semantics — done is recorded as a full gate pass, nothing marks it unverified', async () => {
        // no package.json, no *_test.* files → qa.ts:612 → { outcome: 'skipped', detail: 'No test files found in the project' }
        const r = await W.transitionTask(TASK, 'done');
        expect(r.transitioned).toBe(true);
        expect(runs).toHaveLength(0);
        expect(files[TASK]).not.toMatch(/qa: unverified/);       // qa.ts:1065 only reacts to outcome 'unknown'; 'skipped' is silent
        expect(gatesPassedDone(TASK)).toBe(true);                // the runner is told this completion passed the gates
        expect(files['memory/log.md']).toMatch(/acceptance-review –/);
        expect(files['memory/log.md']).toMatch(/test-runner –/);
    });
});

const ctx = (over: Partial<GateContext> = {}): GateContext => ({
    text: 'Done.\nCOMPLETED', step: 3, loopMax: 20, softStopPending: false, ps: {},
    editedPaths: new Set(), shellWrites: new Set(), editsThisRun: false, editEvents: 0, stateChanged: false, changeRequired: false,
    reactiveFired: new Set(), firstUserText: '', task: 'Probe task.', editRequired: false,
    gradedTestIds: () => [], isScratchPath: p => /(^|\/)(tmp|repro)/.test(p), brokenFiles: async () => [], ...over,
});

describe('Q25 probe T3 — once-per-turn completion gates and the verify_gate experiment', () => {
    it('A. second identical COMPLETED in the same turn passes while the broken file is STILL broken (bypass confirmed)', async () => {
        const c = ctx({ editsThisRun: true, editedPaths: new Set(['render.js']), brokenFiles: async () => ['render.js: syntax error'] });
        expect((await runCompletionGates(c))?.name).toBe('broken_syntax');  // first COMPLETED is bounced
        expect(await runCompletionGates(c)).toBeNull();                     // second COMPLETED: ps.syntaxCheck short-circuits; render.js never re-parsed
    });

    it('B. failed_verification is inert without the experiment: a failing check never bounces a COMPLETED by default', async () => {
        const c = ctx({ editsThisRun: true, verification: () => 'failed_verification' });
        expect(await runCompletionGates(c)).toBeNull();                     // default build: no gate at all
    });

    it('C. with the experiment on, a second identical COMPLETED surfaces the NEXT gate rather than passing clean (claim "bypasses ALL gates" is partial)', async () => {
        process.env.FG_EXPERIMENTS = 'verify_gate';
        const c = ctx({ editsThisRun: true, editedPaths: new Set(['render.js']), brokenFiles: async () => ['render.js: syntax error'], verification: () => 'failed_verification' });
        expect((await runCompletionGates(c))?.name).toBe('broken_syntax');  // gates are tried in order; the first hit ends the step
        expect((await runCompletionGates(c))?.name).toBe('failed_verification'); // second COMPLETED: broken_syntax is spent, the next gate fires
        expect(await runCompletionGates(c)).toBeNull();                     // third COMPLETED: both counters set → clean pass, defects untouched
    });
});
