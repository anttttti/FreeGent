// A page that crashed the tab under check_page (page-check-guard.ts): recorded at the next start-up, and that same content is refused
// instead of crashing the tab again; a normal unload is not a crash.
import { describe, it, expect, beforeEach } from 'vitest';
import { beginPageCheck, endPageCheck, notePageCheck, takePageCheckCrash, crashedBefore, takeCrashNote, beginToolCall, endToolCall, takeToolCrash, recordIsolatedPageCrash, commandScripts } from '../page-check-guard.ts';
import '../tabs.ts';
import { toolSig } from '../page-check-guard.ts';

const W = window as any;

describe('check_page crash guard', () => {
    beforeEach(() => { window.dispatchEvent(new Event('pagehide')); sessionStorage.clear(); localStorage.clear(); });   // pagehide: a fresh page holds no calls

    it('two overlapping checks: the marker names one that is still running, whichever ended (review of c639263, codex A54)', () => {
        const a = beginPageCheck('a.html', 'A', 'chat-1'), b = beginPageCheck('b.html', 'B', 'chat-1');
        endPageCheck(a);
        expect(JSON.parse(sessionStorage.getItem('fg_check_page_running')!)).toMatchObject({ path: 'b.html' });   // still marked: a crash now is recorded
        const c = beginPageCheck('c.html', 'C', 'chat-1');
        endPageCheck(c);
        notePageCheck(b, { stage: 'B still active' });
        endPageCheck(b);
        expect(sessionStorage.getItem('fg_check_page_running')).toBeNull();
        // The page that ended is not blamed: B ends first, A keeps its own identity and stage.
        const a2 = beginPageCheck('a.html', 'A', 'chat-A'), b2 = beginPageCheck('b.html', 'B', 'chat-B');
        endPageCheck(b2);
        notePageCheck(a2, { stage: 'A still active after B ended' });
        expect(takePageCheckCrash()).toMatchObject({ path: 'a.html', chatId: 'chat-A', stage: 'A still active after B ended' });
        expect(crashedBefore('b.html', 'B')).toBeNull();
    });

    it('a check the tab died in is recorded once, for that content only', () => {
        beginPageCheck('game/index.html', '<p>v1</p>', 'chat-1');
        const c = takePageCheckCrash();
        expect(c).toMatchObject({ path: 'game/index.html', chatId: 'chat-1' });
        expect(takePageCheckCrash()).toBeNull();
        expect(crashedBefore('game/index.html', '<p>v1</p>')).not.toBeNull();
        expect(crashedBefore('game/index.html', '<p>v2</p>')).toBeNull();
        expect(crashedBefore('other.html', '<p>v1</p>')).toBeNull();
    });

    it('the agent is told once what the check was doing, when the app stopped answering and what the page logged', () => {
        const t0 = Date.now();
        const pc = beginPageCheck('index.html', 'x', 'chat-1');
        notePageCheck(pc, { line: 'log: level 1 built' });
        notePageCheck(pc, { line: 'error: Uncaught RangeError: Maximum call stack size exceeded' });
        notePageCheck(pc, { stage: 'during the action {"click":"#start"}' });
        const marker = JSON.parse(sessionStorage.getItem('fg_check_page_running')!);
        sessionStorage.setItem('fg_check_page_running', JSON.stringify({ ...marker, t: t0, beat: t0 + 2300 }));
        takePageCheckCrash();
        expect(takeCrashNote({ chatId: 'other-chat' })).toBe('');   // another chat's turn is not told
        const note = takeCrashNote({ chatId: 'chat-1' });
        expect(note).toContain('2.3 s after the page started loading, during the action {"click":"#start"}');
        expect(note).toContain('log: level 1 built');
        expect(note).toContain('Maximum call stack size exceeded');
        expect(takeCrashNote({ chatId: 'chat-1' })).toBe('');
    });

    it('any tool call the tab died in is reported once, with what ran and for how long; a finished call is not', () => {
        const t0 = Date.now();
        const done = beginToolCall('read_file', 'read:a.txt', 'chat-2');
        beginToolCall('execute_code', 'exec(python): while True: pass', 'chat-2');
        endToolCall(done);
        const m = JSON.parse(sessionStorage.getItem('fg_tools_running')!);
        sessionStorage.setItem('fg_tools_running', JSON.stringify({ ...m, calls: m.calls.map((c: any) => ({ ...c, t: t0 })), beat: t0 + 12300 }));
        const c = takeToolCrash();
        expect(c!.calls.map(x => x.name)).toEqual(['execute_code']);
        expect(c!.chatId).toBe('chat-2');
        expect(takeToolCrash()).toBeNull();
        const note = takeCrashNote({ chatId: 'chat-2' });
        expect(note).toContain('exec(python): while True: pass — running for 12.3 s when the app last responded');
        expect(takeCrashNote({ chatId: 'chat-2' })).toBe('');
    });

    it('overlapping calls of two chats are not blamed on the one that began last', () => {
        const a = beginToolCall('execute_code', 'exec: a', 'chat-A');
        const b = beginToolCall('execute_code', 'exec: b', 'chat-B');
        expect(JSON.parse(sessionStorage.getItem('fg_tools_running')!).chatId).toBeNull();   // told to every chat
        endToolCall(b);
        expect(JSON.parse(sessionStorage.getItem('fg_tools_running')!).chatId).toBe('chat-A');
        endToolCall(a);
    });

    it('a crash during an Autopilot run is told to its next task turn, which is in a new chat', () => {
        const prev = (globalThis as any).isRunnerRunning;
        try {
            (globalThis as any).isRunnerRunning = () => true;
            beginToolCall('execute_code', 'exec(python): big()', 'task-chat-1');
            takeToolCrash();
            expect(takeCrashNote({ chatId: 'my-chat', runner: false })).toBe('');
            expect(takeCrashNote({ chatId: 'task-chat-2', runner: true })).toContain('exec(python): big()');
        } finally { (globalThis as any).isRunnerRunning = prev; }
    });

    it('a check_page crash is reported by its own record, not again as a tool call', () => {
        beginToolCall('check_page', 'check:index.html', null);
        beginPageCheck('index.html', 'x', null);
        const page = takePageCheckCrash();
        expect(takeToolCrash(page)).toBeNull();
    });

    it('a finished check or a normal unload leaves nothing', () => {
        endPageCheck(beginPageCheck('index.html', 'x', null));
        expect(takePageCheckCrash()).toBeNull();
        beginPageCheck('index.html', 'x', null);
        beginToolCall('execute_code', 'exec(python)', null);
        window.dispatchEvent(new Event('pagehide'));
        expect(takePageCheckCrash()).toBeNull();
        expect(takeToolCrash()).toBeNull();
    });

    it('runPageCheck refuses the check that crashed, before saving or loading anything; a fixed script or other steps are checked again (CR-02)', async () => {
        const { pageCheckContent } = await import('../tabs.ts');
        const files: Record<string, string> = { 'index.html': '<html><body><script src="app.js"></script></body></html>', 'app.js': 'for(;;){}' };
        const prev = { read: W.agentReadFile, save: W.saveHistory };
        let saved = 0;
        try {
            W.agentReadFile = async (p: string) => { if (!(p in files)) throw new Error(`not found: ${p}`); return files[p]; };
            W.saveHistory = () => { saved++; };
            beginPageCheck('index.html', (await pageCheckContent('index.html', files['index.html'])).fingerprint, null);
            takePageCheckCrash();
            const r = await W.runPageCheck('index.html');
            expect(r.crashed).toBe(true);
            expect(r.error).toMatch(/crashed or was killed while check_page ran "index.html"[\s\S]*not loaded again/);
            expect(saved).toBe(0);
            const again = async (opts = {}) => crashedBefore('index.html', (await pageCheckContent('index.html', files['index.html'], opts)).fingerprint);
            expect(await again({ actions: [{ click: '#start' }] })).toBeNull();   // a different check of the same page
            files['app.js'] = 'window.ok = 1;';                                    // only the script was fixed
            expect(await again()).toBeNull();
        } finally { W.agentReadFile = prev.read; W.saveHistory = prev.save; }
    });

    it('what a crash records is redacted while the saved credentials are known (CR-01: after a reload a locked vault cannot redact it)', () => {
        localStorage.setItem('fg_dev_key', 'k1');
        localStorage.setItem('some_api_key', 'plainsecretvalue123');
        beginToolCall('execute_code', 'exec(python): key = "plainsecretvalue123"', 'c');
        const pc = beginPageCheck('p.html', 'x', 'c');
        notePageCheck(pc, { line: 'log: token plainsecretvalue123' });
        const stored = JSON.stringify([sessionStorage.getItem('fg_tools_running'), sessionStorage.getItem('fg_check_page_running')]);
        expect(stored).toContain('exec(python): key = ');
        expect(stored).not.toContain('plainsecretvalue123');
    });

    // review 2026-11-08 (CR20-01): the stage text (what the check typed or evaluated) and the separate window's console lines were stored as they came.
    it('the stage and the separate window\'s lines are redacted too, and an ordinary diagnostic is kept', () => {
        localStorage.setItem('fg_dev_key', 'k1');
        localStorage.setItem('some_api_key', 'plainsecretvalue123');
        const pc = beginPageCheck('p.html', 'x', 'c');
        notePageCheck(pc, { stage: 'during the action {"type":"#token","text":"plainsecretvalue123"} on #field' });
        const running = sessionStorage.getItem('fg_check_page_running')!;
        expect(running).not.toContain('plainsecretvalue123');
        expect(running).toContain('during the action');
        recordIsolatedPageCrash('q.html', 'fp', { chatId: null, t: 1, beat: 2, stage: 'while evaluating plainsecretvalue123', lines: ['log plainsecretvalue123', 'error: Boom at line 4'] });
        const kept = localStorage.getItem('fg_check_page_crashed')!;
        expect(kept).not.toContain('plainsecretvalue123');
        expect(kept).toContain('error: Boom at line 4');
    });
});

describe('toolSig', () => {
    it('is the same for the same arguments with their keys in another order, at any depth (R106-F4)', () => {
        expect(toolSig('execute_code', { language: 'python', code: { a: 1, b: [{ y: 1, x: 2 }] } }))
            .toBe(toolSig('execute_code', { code: { b: [{ x: 2, y: 1 }], a: 1 }, language: 'python' }));
        expect(toolSig('execute_code', { a: [1, 2] })).not.toBe(toolSig('execute_code', { a: [2, 1] }));
    });
});

describe('commandScripts segmentation follows bash at an escaped quote (R98-2)', () => {
    it('does not report a script that is only text inside a double-quoted string', () => {
        expect(commandScripts('echo "a\\" && node b.mjs"')).toEqual([]);
        expect(commandScripts("echo 'a\\' && node b.mjs")).toEqual(['b.mjs']);   // in single quotes a backslash is a plain character, so the quote closes
        expect(commandScripts('node a.mjs && node b.mjs')).toEqual(['a.mjs', 'b.mjs']);
    });
});
