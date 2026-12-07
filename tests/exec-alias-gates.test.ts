// execute_code arguments are read once, the way the dispatcher reads them, by every gate: the host-approval decision, the destructive-git check,
// the credential-read taint and the approval summary. Raw reads of args.code / args.language let an alias or `sh` past each of them.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { setCurrentUserIntent } from '../state.ts';

const W: any = window;
let tools: any;
beforeAll(async () => { tools = await import('../tools.ts'); });

describe('_execView', () => {
    it('reads code under its aliases and canonical languages', () => {
        expect(tools._execView({ language: 'sh', command: 'ls' })).toEqual({ code: 'ls', language: 'bash' });
        expect(tools._execView({ lang: 'SHELL', cmd: 'ls' })).toEqual({ code: 'ls', language: 'bash' });
        expect(tools._execView({ code: 'print(1)', language: 'py' })).toEqual({ code: 'print(1)', language: 'python' });
        expect(tools._execView({ code: 'x' })).toEqual({ code: 'x', language: 'bash' });                 // no language: judged as bash
        expect(tools._execView({ language: 'bash\n git status' })).toEqual({ code: ' git status', language: 'bash' });   // the script written inside the language value
    });
});

describe('host approval is decided on the canonical language', () => {
    beforeEach(() => { localStorage.setItem('fg_sandbox_provider', 'local'); delete W.nativeExec; });
    it('"sh" is bash, which runs on the computer, even while Pyodide is ready for Python', () => {
        // With Pyodide ready a Python call stays in the browser; a shell call must not be taken for one because its language is spelt "sh".
        expect(tools._runsOnHost('execute_code', { language: 'python', code: 'print(1)' }, 'ready')).toBe(false);
        for (const language of ['bash', 'sh', 'shell', 'BASH']) expect(tools._runsOnHost('execute_code', { language, code: 'ls' }, 'ready'), language).toBe(true);
        expect(tools._runsOnHost('execute_code', { lang: 'sh', command: 'ls' }, 'ready')).toBe(true);
    });
});

describe('the TUI runs commands on the user\'s computer and asks first', () => {
    beforeEach(() => { localStorage.removeItem('fg_sandbox_provider'); W.nativeExec = vi.fn(); });   // no TUI session has the browser's Sandbox setting: it is `wasm`
    afterEach(() => { delete W.nativeExec; delete W._fgTui; });
    it('native Python and run_git count as host runs in the TUI, but not in a plain headless run', () => {
        expect(tools._runsOnHost('execute_code', { language: 'python', code: 'print(1)' }, 'ready')).toBe(false);   // headless: the runner's own sandboxing
        W._fgTui = true;
        expect(tools._runsOnHost('execute_code', { language: 'python', code: 'print(1)' }, 'ready')).toBe(true);
        expect(tools._runsOnHost('execute_code', { language: 'javascript', code: 'console.log(1)' }, 'ready')).toBe(true);   // node on the user's machine, not the browser sandbox
        expect(tools._runsOnHost('run_git', {})).toBe(true);
        expect(tools._runsOnHost('read_file', { path: 'a' })).toBe(false);
    });
});

describe('the other gates read aliases', () => {
    beforeEach(() => { W.nativeExec = vi.fn(async () => ({ stdout: 'ran', stderr: '', exit_code: 0 })); });
    it('destructive git sent as `command` with language sh is refused, and nothing runs', async () => {
        setCurrentUserIntent('Commit the change and tidy up.');
        const r = await W.executeToolAsync('execute_code', { language: 'sh', command: 'git reset --hard' }, null);
        expect(JSON.stringify(r)).toMatch(/cannot restore/);
        expect(W.nativeExec).not.toHaveBeenCalled();
    });
    it('the approval summary shows the code that will run, whatever key it came under', () => {
        expect(tools.approvalSummary('execute_code', { language: 'sh', command: 'rm -rf build' })).toMatch(/rm -rf build/);
    });
});
