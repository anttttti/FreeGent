import { describe, it, expect, afterEach } from 'vitest';
import { taskPolicy } from '../task-policy.ts';
import { COMPLETION_GATES, runCompletionGates } from '../completion-gates.ts';
import { installBenchPolicy, uninstallBenchPolicy, benchPolicyRequested } from '../bench-policy.ts';
import { isTestEditProtected } from '../tools.ts';

// A product run (browser, TUI, a user's CLI call) loads no benchmark policy: the FG_* switches change nothing there.
// tests/setup.js installs it for the other test files; here we take it out and put it back.
const names = () => COMPLETION_GATES.map(g => g.name);
let afterEachRestore = () => {};
afterEach(() => { afterEachRestore(); afterEachRestore = () => {}; delete process.env.FG_EDIT_REQUIRED; delete process.env.FG_CHANGE_REQUIRED; delete process.env.FG_PROTECT_TESTS; installBenchPolicy(); });

const ctx = (over: any = {}) => ({
    text: 'Done.\nCOMPLETED', step: 3, loopMax: 40, softStopPending: false, ps: {}, workflowMode: false,
    editedPaths: new Set<string>(), shellWrites: new Set<string>(), editsThisRun: false, editEvents: 0,
    verdict: 'none', stateChanged: false, reactiveFired: new Set<string>(), firstUserText: '', task: 'fix the bug in app.py',
    editRequired: taskPolicy.editRequired(), changeRequired: taskPolicy.changeRequired(), gradedTestIds: () => taskPolicy.gradedTestIds('fix it'),
    isScratchPath: () => false, envConfigEdits: async () => [], brokenFiles: async () => [], ...over,
});

describe('task policy', () => {
    it('with nothing installed the benchmark switches do nothing', async () => {
        uninstallBenchPolicy();
        process.env.FG_EDIT_REQUIRED = '1'; process.env.FG_CHANGE_REQUIRED = '1'; process.env.FG_PROTECT_TESTS = '1';
        expect(taskPolicy.editRequired()).toBe(false);
        expect(taskPolicy.changeRequired()).toBe(false);
        expect(taskPolicy.gradedTestIds('Graded tests:\ntests/test_a.py::test_x\n\n')).toEqual([]);
        expect(taskPolicy.changesState('chmod 600 /etc/sudoers')).toBe(false);
        expect(isTestEditProtected('tests/test_a.py')).toBe(false);
        expect(taskPolicy.completionDirective('`pytest tests/test_a.py::test_x`', new Set())).toBeNull();
        expect(names()).toEqual(['broken_syntax', 'test_fixtures_left', 'invented_data', 'planned_tasks_missing', 'failed_verification', 'nothing_done']);
        // a COMPLETED with no edit on an "edit required" task passes the gates
        expect(await runCompletionGates(ctx())).toBeNull();
    });

    it('installing it adds the gates after the product ones and turns the switches on', async () => {
        uninstallBenchPolicy();
        installBenchPolicy();
        installBenchPolicy();   // idempotent
        expect(names()).toEqual(['broken_syntax', 'test_fixtures_left', 'invented_data', 'planned_tasks_missing', 'failed_verification', 'nothing_done', 'no_edit_complete', 'no_change_fix', 'blocked_untried_fix']);
        process.env.FG_EDIT_REQUIRED = '1';
        expect(taskPolicy.editRequired()).toBe(true);
        const hit = await runCompletionGates(ctx({ editRequired: true }));
        expect(hit?.name).toBe('no_edit_complete');
        process.env.FG_PROTECT_TESTS = '1';
        expect(benchPolicyRequested()).toBe(true);
    });

    it('the test-file gate reads the path under every name the writers accept (AG-C02)', async () => {
        await import('../tools.ts');
        installBenchPolicy();
        process.env.FG_PROTECT_TESTS = '1';
        const W: any = window, prev = W.nativeExec;
        W.nativeExec = async () => ({});   // the policy applies to headless runs only
        afterEachRestore = () => { W.nativeExec = prev; };
        for (const key of ['path', 'filename', 'file', 'filepath']) {
            const r = await (window as any).executeToolAsync('write_file', { [key]: 'tests/test_x.py', content: 'x' }, null);
            expect(r.error, key).toMatch(/Editing test files is not reflected in the grade/);
        }
        // a quoted path is the same file, and deleting or restoring it changes it too
        for (const [tool, args] of [['write_file', { path: '"tests/helper.py"', content: 'x' }], ['delete_file', { path: 'tests/helper.py' }], ['undo_write', { path: 'tests/helper.py' }]] as const) {
            const r = await (window as any).executeToolAsync(tool, args, {});   // a worker call: no role filter in front of the gate
            expect(r.error, tool).toMatch(/Editing test files is not reflected in the grade/);
        }
    });

    it('uninstalling restores the product state', () => {
        installBenchPolicy();
        uninstallBenchPolicy();
        expect(names()).toHaveLength(6);
        expect(taskPolicy.gradedTestIds('`pytest tests/test_a.py::test_x`')).toEqual([]);
    });
});
