import { describe, it, expect } from 'vitest';
import { newVerification, noteStep, verdict } from '../verification.ts';

const run = (steps: any[][]) => { const st = newVerification(); for (const calls of steps) noteStep(st, { toolCalls: calls }); return verdict(st); };
const edit = { name: 'replace_in_file', args: { path: 'src/a.py' }, result: { success: true } };
const pass = { name: 'execute_code', args: { code: 'python3 -m pytest tests/test_a.py' }, result: { exit_code: 0, stdout: '3 passed' } };
const fail = { name: 'execute_code', args: { code: 'python3 -m pytest tests/test_a.py' }, result: { exit_code: 1, stdout: '1 failed, 2 passed' } };
const read = { name: 'read_file', args: { path: 'src/a.py' }, result: { content: 'x' } };

describe('verification states', () => {
    it('no_change without a write', () => expect(run([[read]])).toBe('no_change'));
    it('unverified: changed, never checked', () => expect(run([[read], [edit]])).toBe('unverified'));
    it('verified: a passing check after the last change', () => expect(run([[edit], [pass]])).toBe('verified'));
    it('a change after the check makes it unverified again', () => expect(run([[edit], [pass], [edit]])).toBe('unverified'));
    it('failed_verification: the last check failed', () => expect(run([[edit], [fail]])).toBe('failed_verification'));
    it('fixed after a failure and re-checked: verified', () => expect(run([[edit], [fail], [edit], [pass]])).toBe('verified'));
    it('a failed check is not cleared by a pass of another kind with no change between (tsc failed, vitest passed)', () => {
        const tsc = (exit_code: number) => ({ name: 'execute_code', args: { code: 'npx tsc --noEmit' }, result: { exit_code, stdout: exit_code ? 'error TS2304: Cannot find name' : '' } });
        const vitest = { name: 'execute_code', args: { code: 'npx vitest run tests/a.test.ts' }, result: { exit_code: 0, stdout: 'Tests  3 passed' } };
        expect(run([[edit], [tsc(2)], [vitest]])).toBe('failed_verification');
        expect(run([[edit], [tsc(2)], [vitest], [tsc(0)]])).toBe('verified');   // the same kind passing clears it
        expect(run([[edit], [tsc(2)], [edit], [vitest]])).toBe('verified');      // a change in between starts over, as before
    });
    it('bun test and deno test are checks like npm test (they left a passing run "unverified")', () => {
        const ok = (code: string) => ({ name: 'execute_code', args: { code }, result: { exit_code: 0, stdout: 'ok' } });
        for (const code of ['bun test', 'bun run test', 'deno test --allow-read', 'deno check main.ts']) expect(run([[edit], [ok(code)]]), code).toBe('verified');
        expect(run([[edit], [ok('bun install')]])).toBe('unverified');   // not a check
    });
    it('the kind of a check is the command that runs it, not a runner name in a comment or a quoted string (explorations W011)', () => {
        const nodeCheck = (exit_code: number) => ({ name: 'execute_code', args: { code: '# earlier: python -m unittest\nnode --check src/a.js' }, result: { exit_code, stdout: exit_code ? 'SyntaxError' : '' } });
        const unittest = { name: 'execute_code', args: { code: 'python -m unittest discover' }, result: { exit_code: 0, stdout: 'Ran 3 tests\nOK' } };
        expect(run([[edit], [nodeCheck(1)], [unittest]])).toBe('failed_verification');   // the unrelated pass must not clear the failed syntax check
        expect(run([[edit], [nodeCheck(1)], [unittest], [nodeCheck(0)]])).toBe('verified');
    });
    it('a failed compound check fails every kind in it: a later pass of one of them does not clear the rest (Codex review of 3da162b)', () => {
        const both = (exit_code: number) => ({ name: 'execute_code', args: { code: 'npx tsc --noEmit && npx vitest run' }, result: { exit_code, stdout: exit_code ? '1 failed' : 'ok' } });
        const tscOnly = { name: 'execute_code', args: { code: 'npx tsc --noEmit' }, result: { exit_code: 0, stdout: '' } };
        expect(run([[edit], [both(1)], [tscOnly]])).toBe('failed_verification');
        expect(run([[edit], [both(1)], [both(0)]])).toBe('verified');
    });
    it('a scratch file is not the change', () => {
        expect(run([[{ name: 'write_file', args: { path: 'repro_bug.py' }, result: { success: true } }]])).toBe('no_change');
        expect(run([[{ name: 'execute_code', args: { code: 'echo x > /tmp/o' }, result: { exit_code: 0, files_written: ['tmp/o.txt'] } }]])).toBe('no_change');
    });
    it('a script that merely ran is not a check', () => {
        const ran = { name: 'execute_code', args: { code: 'python3 repro.py' }, result: { exit_code: 0, stdout: 'ok' } };
        expect(run([[edit], [ran]])).toBe('unverified');
    });
    it('exit 0 with printed failures is not a pass', () => {
        const swallowed = { name: 'execute_code', args: { code: 'pytest -q || true' }, result: { exit_code: 0, stdout: '2 failed, 1 passed' } };
        expect(run([[edit], [swallowed]])).toBe('failed_verification');
    });
    it('an in-place shell edit in a task container is a change', () => {
        const sed = { name: 'execute_code', args: { code: "sed -i 's/a/b/' src/a.py" }, result: { exit_code: 0, stdout: '' } };
        expect(run([[sed]])).toBe('unverified');
    });
    it('a check that cannot import is unverified, not failed', () => {
        const broken = { name: 'execute_code', args: { code: 'python3 -m pytest t.py' }, result: { exit_code: 2, stdout: "ImportError: cannot import name 'Mapping' from 'collections'" } };
        expect(run([[edit], [broken]])).toBe('unverified');
    });
    it('a failed edit is not a change', () => {
        expect(run([[{ name: 'replace_in_file', args: { path: 'a.py' }, result: { error: 'not found' } }]])).toBe('no_change');
    });
});

describe('check_page as a check', () => {
    const page = (result: any) => ({ name: 'check_page', args: { path: 'index.html' }, result });
    const clean = { path: 'index.html', loaded: true, summary: 'Loaded fine; no errors.', errors: [], console: [] };
    it('a page that loaded with no errors is a pass', () => expect(run([[edit], [page(clean)]])).toBe('verified'));
    it('page errors are a failed check', () => expect(run([[edit], [page({ ...clean, errors: [{ text: 'ReferenceError: x is not defined', count: 1 }] })]])).toBe('failed_verification'));
    it('a blank page is a failed check', () => expect(run([[edit], [page({ ...clean, blank: true })]])).toBe('failed_verification'));
    it('an unmet expectation is a failed check', () => expect(run([[edit], [page({ ...clean, expectations: [{ ok: false }], expectations_met: false })]])).toBe('failed_verification'));
    it('the refusal of a page that crashed the tab is a failed check', () =>
        expect(run([[edit], [page({ error: 'check_page: the tab crashed', crashed: true })]])).toBe('failed_verification'));
    it('a page that did not run, or a call that failed, checked nothing', () => {
        expect(run([[edit], [page({ ...clean, loaded: false })]])).toBe('unverified');
        expect(run([[edit], [page({ error: 'check_page: "x.html" is not in the workspace' })]])).toBe('unverified');
    });
    it('an edit after a page check makes the run unverified again', () =>
        expect(run([[edit], [page(clean)], [edit]])).toBe('unverified'));
});

describe('task cards are not the change', () => {
    const card = { name: 'replace_in_file', args: { path: 'fg-tasks/001-x.md' }, result: { success: true } };
    it('ticking a task card after a passing check leaves the run verified', () => expect(run([[edit], [pass], [card]])).toBe('verified'));
    it('a task card alone is no change', () => expect(run([[card]])).toBe('no_change'));
    it('other bookkeeping-looking files still count: they can be what the user asked for', () => {
        const mem = { name: 'write_file', args: { path: 'memory/notes.md' }, result: { success: true } };
        expect(run([[edit], [pass], [mem]])).toBe('unverified');
    });
});

describe('a check that ran no test', () => {
    const mk = (code: string, exit_code: number, stdout = '') => ({ name: 'execute_code', args: { code }, result: { exit_code, stdout } });
    it('pytest exit 4 / "collected 0 items" (an id absent from the checkout) is unverified, not failed', () => {
        const none = mk('pytest -xvs tests/test_new.py::test_x', 4, 'collected 0 items\n no tests ran in 0.03s');
        expect(run([[edit], [none]])).toBe('unverified');
    });
    it('pytest exit 5 and a runner that is not installed are not checks', () => {
        expect(run([[edit], [mk('python -m pytest -k nothing', 5, 'no tests ran')]])).toBe('unverified');
        expect(run([[edit], [mk('pytest tests/', 127, '')]])).toBe('unverified');
    });
    it('wrapper scripts and bundler are recognised as checks (codex R947, R951)', () => {
        for (const cmd of ['bundle exec rspec', './mvnw test', './gradlew test', './mvnw -q test'])
            expect(run([[edit], [mk(cmd, 0, 'ok')]]), cmd).toBe('verified');
    });
    it('go test with no test files is not a pass (codex R941)', () => {
        expect(run([[edit], [mk('go test ./...', 0, '?   \texample.com/app\t[no test files]')]])).toBe('unverified');
        expect(run([[edit], [mk('go test ./...', 0, 'ok  \texample.com/app\t0.012s')]])).toBe('verified');
    });
    it('"Ran 0 tests" with exit 0 is not a pass', () => {
        expect(run([[edit], [mk('python -m unittest discover', 0, 'Ran 0 tests in 0.000s\n\nOK')]])).toBe('unverified');
    });
    it('a real failure that mentions "not found" in a test message still fails', () => {
        expect(run([[edit], [mk('pytest tests/test_a.py', 1, '1 failed, 2 passed\nE   FileNotFoundError: x not found')]])).toBe('failed_verification');
    });
    it('a not-run check does not erase an earlier real failure or pass', () => {
        const st = newVerification();
        noteStep(st, { toolCalls: [edit] }); noteStep(st, { toolCalls: [pass] });
        noteStep(st, { toolCalls: [mk('pytest nope.py', 4, 'collected 0 items')] });
        expect(verdict(st)).toBe('verified');
    });

    // codex R969, R972, R974, R975
    const code = (c: string, result: any = { exit_code: 0, stdout: '' }) => ({ name: 'execute_code', args: { code: c }, result });
    it('a Python r+ open is a write', () => {
        expect(run([[code("python3 -c \"open('src/a.py', 'r+').write('x')\"")]])).toBe('unverified');
        expect(run([[code("python3 -c \"open('src/a.py', 'r').read()\"")]])).toBe('no_change');
    });
    it('a failed command that redirected into a file before failing is a change; a failed patch is not', () => {
        expect(run([[code("printf x > src/a.py; false", { exit_code: 1, stdout: '' })]])).toBe('unverified');
        expect(run([[code('git apply fix.patch', { exit_code: 1, stdout: '' })]])).toBe('no_change');
    });
    it('files the Local Sandbox reports deleted are a change, deleted on purpose (R1124)', () => {
        expect(run([[code('rm src/old.py', { exit_code: 0, stdout: '', files_deleted: ['src/old.py'] })]])).toBe('unverified');
    });
    it('a rename in the Local Sandbox that also wrote only scratch files still removed a project file (review of 7116993)', () => {
        expect(run([[code('mv src/old.py /tmp/x; echo 1 > /tmp/o.txt', { exit_code: 0, stdout: '', files_written: ['tmp/o.txt'], files_deleted: ['src/old.py'] })]])).toBe('unverified');
    });
    it('a run that wrote one project file and removed another records the removal as on purpose', () => {
        const st = newVerification();
        noteStep(st, { toolCalls: [code('echo 1 > src/new.py; rm src/old.py', { exit_code: 0, stdout: '', files_written: ['src/new.py'], files_deleted: ['src/old.py'] })] });
        expect([...st.files].sort()).toEqual(['src/new.py', 'src/old.py']);
        expect([...st.deleted]).toEqual(['src/old.py']);
    });
    it('a command that timed out after writing a file is still a change (review of 7bd4d5d)', () => {
        expect(run([[code('python3 slow.py', { error: 'timed out', exit_code: 124, stdout: '', files_written: ['src/out.py'] })]])).toBe('unverified');
    });
    it('go test ./... with one package without tests and one that passed is a run (review of a15a727)', () => {
        const out = '?   \texample/cmd\t[no test files]\nok  \texample/pkg\t0.003s\n';
        expect(run([[edit], [code('go test ./...', { exit_code: 0, stdout: out })]])).toBe('verified');
    });
    it('npm run build is a check (review of 6cd1c5b)', () => {
        expect(run([[edit], [code('npm run build', { exit_code: 0, stdout: 'built in 2s' })]])).toBe('verified');
        expect(run([[edit], [code('npm run build', { exit_code: 1, stdout: 'error' })]])).toBe('failed_verification');
    });
    it('vitest list and jest --listTests discover tests, they do not run them (R977)', () => {
        expect(run([[edit], [code('npx jest list.test.js', { exit_code: 0, stdout: 'PASS list.test.js' })]]), 'a test file named list is run').toBe('verified');   // review of 7116993
        for (const c of ['npx vitest list', 'npx jest --listTests']) expect(run([[edit], [code(c, { exit_code: 0, stdout: 'tests/a.test.ts' })]]), c).toBe('unverified');
    });
    it('Jest with no tests found is not a check', () => {
        const none = code('npx jest --passWithNoTests', { exit_code: 0, stdout: 'No tests found, exiting with code 0' });
        expect(run([[edit], [none]])).toBe('unverified');
    });
    it('src/debug/ and tests/temp_parser.py are project files, not scratch', () => {
        expect(run([[{ name: 'write_file', args: { path: 'src/debug/config.ts' }, result: { success: true } }]])).toBe('unverified');
        expect(run([[{ name: 'write_file', args: { path: 'tests/temp_parser.py' }, result: { success: true } }]])).toBe('unverified');
    });
});
