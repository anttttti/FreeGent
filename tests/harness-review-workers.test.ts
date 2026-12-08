// Agy harness review of 2026-12-05 (bench/notes/2026_12_05_v1.01_harnessreview_agy.md), section 4: workers.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { KEYS } from '../storage-keys.ts';
import { setActiveAbortController } from '../state.ts';
import { enabledTools } from '../config.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../workers.ts'); });
beforeEach(() => {
    localStorage.clear();
    W.mainAgentRole = null;
    localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|test-model']));
    localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
    enabledTools.add('write_file');
});
const json = (msg: any) => ({ ok: true, headers: { get: (h: string) => h === 'content-type' ? 'application/json' : null }, json: async () => ({ choices: [{ message: msg }], usage: { prompt_tokens: 5, completion_tokens: 5 } }) });
const toolCall = (name: string, args: any) => json({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

describe('4.4 a worker that ended on a failure sentinel has nothing applied', () => {
    it('its staged file is not written', async () => {
        setActiveAbortController(new AbortController());
        let n = 0;
        const fetchMock = async (url: any) => {
            if (!String(url).includes('/chat/completions')) return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
            return ++n === 1 ? toolCall('write_file', { path: 'half-done.txt', content: 'partial' }) : json({ role: 'assistant', content: '*(loop detected)*' });
        };
        W.fetch = fetchMock; (globalThis as any).fetch = fetchMock;
        await W.executeWorkers({ agents: [{ id: 'a', role: 'coder', task: 'write half-done.txt' }] });
        expect(await W.agentReadFile('half-done.txt').catch(() => null)).toBeNull();
        setActiveAbortController(null);
    });
});

describe('4.1 a worker that runs code and then edits the file again is not refused as "changed by someone else"', () => {
    it('the last version is written', async () => {
        setActiveAbortController(new AbortController());
        const g = globalThis as any, prevNative = W.nativeExec;
        try {
        g.nativeExec = W.nativeExec = async () => ({ stdout: '', stderr: '', exit_code: 0 });
        await W.agentWriteFile('x.txt', 'orig');
        await new Promise(r => setTimeout(r, 20));
        let n = 0;
        const fetchMock = async (url: any) => {
            if (!String(url).includes('/chat/completions')) return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
            n++;
            return n === 1 ? toolCall('write_file', { path: 'x.txt', content: 'v1' })
                : n === 2 ? toolCall('execute_code', { language: 'bash', code: 'true' })   // the staged v1 is written to the workspace for the run
                : n === 3 ? toolCall('write_file', { path: 'x.txt', content: 'v2' })
                : json({ role: 'assistant', content: 'done\nSTATUS: complete' });
        };
        W.fetch = fetchMock; (globalThis as any).fetch = fetchMock;
        const out = await Promise.race([W.executeWorkers({ agents: [{ id: 'a', role: 'coder', task: 'edit x.txt twice' }] }), new Promise((_, rej) => setTimeout(() => rej(new Error('hung at request ' + n)), 3000))]) as any;
        expect(await W.agentReadFile('x.txt')).toBe('v2');
        expect(JSON.stringify(out)).not.toMatch(/changed by someone else/);
        } finally { g.nativeExec = W.nativeExec = prevNative; setActiveAbortController(null); }
    });
});

describe('4.1 (second Agy review 1.3) an edit made by someone else after the worker\'s code ran is not overwritten', () => {
    it('the file keeps the user\'s text and the run says it changed', async () => {
        setActiveAbortController(new AbortController());
        const g = globalThis as any, prevNative = W.nativeExec;
        try {
        g.nativeExec = W.nativeExec = async () => ({ stdout: '', stderr: '', exit_code: 0 });
        await W.agentWriteFile('x.txt', 'orig');
        await new Promise(r => setTimeout(r, 20));
        let n = 0;
        const fetchMock = async (url: any) => {
            if (!String(url).includes('/chat/completions')) return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
            n++;
            if (n === 3) await W.agentWriteFile('x.txt', 'the user typed this');   // the editor's Save, while the worker is still going
            return n === 1 ? toolCall('write_file', { path: 'x.txt', content: 'v1' })
                : n === 2 ? toolCall('execute_code', { language: 'bash', code: 'true' })
                : n === 3 ? toolCall('write_file', { path: 'x.txt', content: 'v2' })
                : json({ role: 'assistant', content: 'done\nSTATUS: complete' });
        };
        W.fetch = fetchMock; (globalThis as any).fetch = fetchMock;
        const out = await Promise.race([W.executeWorkers({ agents: [{ id: 'a', role: 'coder', task: 'edit x.txt twice' }] }), new Promise((_, rej) => setTimeout(() => rej(new Error('hung at request ' + n)), 3000))]) as any;
        expect(await W.agentReadFile('x.txt')).toBe('the user typed this');
        expect(JSON.stringify(out)).toMatch(/changed by someone else|changed since/i);
        } finally { g.nativeExec = W.nativeExec = prevNative; setActiveAbortController(null); }
    });
});

describe('4.5 a heading underline is not a conflict marker', () => {
    it('a merge that keeps a "=======" heading underline is used', async () => {
        const { resolveFileConflicts } = await import('../workers.ts');
        const base = 'intro\nold\n';
        const llm = async () => JSON.stringify({ 'doc.md': 'intro\nHistory\n=======\nboth changes\n' });   // the merge adds a heading
        const r = await resolveFileConflicts({ 'doc.md': { w1: 'intro\nchange one\n', w2: 'intro\nchange two\n' } }, new Map([['doc.md', base]]), null, llm);
        expect(r.resolved['doc.md']).toBe('intro\nHistory\n=======\nboth changes\n');
        expect(r.picked).toEqual({});
    });
});

describe('4.5 a conflict resolution that still holds conflict markers is not used', () => {
    it('falls back to the longest worker version', async () => {
        const { resolveFileConflicts } = await import('../workers.ts');
        const base = 'a\nb\nc\n';
        const llm = async () => JSON.stringify({ 'f.txt': 'a\n<<<<<<< A\nx\n=======\ny\n>>>>>>> B\nc\n' });
        const r = await resolveFileConflicts({ 'f.txt': { w1: 'a\nxx\nc\n', w2: 'a\nyyyy\nc\n' } }, new Map([['f.txt', base]]), null, llm);
        expect(r.resolved['f.txt']).not.toMatch(/<<<<<<</);
        expect(r.picked).toEqual({ 'f.txt': 'w2' });
    });
});

describe('a merge that dropped much of the longer side is not used (ZE25a)', () => {
    it('falls back to one version when the merge is about 53% of two close-sized versions (below the 60% floor), keeps one that holds both sides', async () => {
        const { resolveFileConflicts } = await import('../workers.ts');
        const line = (n: string) => `line ${n} of the file with some text\n`;
        const a = line('1') + line('2') + line('3') + line('4') + 'edit by w1\n', b = line('1') + line('2') + line('3') + line('4') + 'edit by w2 here\n';
        const base = line('1') + line('2') + line('3') + line('4');
        const short = line('1') + line('2') + 'edit by both\n';   // lost two lines of the file: 60% of either side, no placeholder marker
        const whole = line('1') + line('2') + line('3') + line('4') + 'edit by w1\nedit by w2 here\n';
        const r1 = await resolveFileConflicts({ 'f.txt': { w1: a, w2: b } }, new Map([['f.txt', base]]), null, async () => JSON.stringify({ 'f.txt': short }));
        expect(r1.picked['f.txt']).toBeTruthy();
        const r2 = await resolveFileConflicts({ 'f.txt': { w1: a, w2: b } }, new Map([['f.txt', base]]), null, async () => JSON.stringify({ 'f.txt': whole }));
        expect(r2.resolved['f.txt']).toBe(whole);
        expect(r2.picked).toEqual({});
    });
});

describe('a file named __proto__ that two workers edited is resolved like any other', () => {
    it('is kept as an own key through the merge', async () => {
        const { resolveFileConflicts } = await import('../workers.ts');
        const conflicts = Object.create(null);
        conflicts['__proto__'] = { w1: 'one\n', w2: 'two two\n' };
        const llm = async () => JSON.stringify({ ['__proto__']: 'one two\n' });
        const r = await resolveFileConflicts(conflicts, new Map([['__proto__', 'base\n']]), null, llm);
        expect(Object.keys(r.resolved)).toEqual(['__proto__']);
        expect(Object.keys(r.picked).length + Object.keys(r.resolved).length).toBeGreaterThan(0);
        expect(Object.getOwnPropertyDescriptor(r.resolved, '__proto__')?.value).toEqual(expect.any(String));
    });
});

describe('4.3 a Stop puts back a file the worker edited again after its code ran', () => {
    it('the original text returns, not the version the code saw', async () => {
        const ctrl = new AbortController(); setActiveAbortController(ctrl);
        const g = globalThis as any, prevNative = W.nativeExec;
        try {
            g.nativeExec = W.nativeExec = async () => ({ stdout: '', stderr: '', exit_code: 0 });
            await W.agentWriteFile('y.txt', 'orig');
            const calls = { a: 0, b: 0 };
            const fetchMock = async (url: any, init: any) => {
                if (!String(url).includes('/chat/completions')) return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
                const who = JSON.stringify(JSON.parse(init.body).messages).includes('TASK-B') ? 'b' : 'a';
                const n = ++calls[who];
                if (who === 'a') return n === 1 ? toolCall('write_file', { path: 'y.txt', content: 'v1' }) : n === 2 ? toolCall('execute_code', { language: 'bash', code: 'true' })
                    : n === 3 ? toolCall('write_file', { path: 'y.txt', content: 'v2' }) : json({ role: 'assistant', content: 'done\nSTATUS: complete' });
                if (n === 1) { await new Promise(r => setTimeout(r, 300)); return toolCall('list_files', {}); }
                ctrl.abort(); throw new DOMException('Aborted', 'AbortError');
            };
            W.fetch = fetchMock; g.fetch = fetchMock;
            await W.executeWorkers({ agents: [{ id: 'a', role: 'coder', task: 'TASK-A edit y.txt' }, { id: 'b', role: 'coder', task: 'TASK-B look' }] });
            expect(calls.a).toBe(4);
            expect(await W.agentReadFile('y.txt')).toBe('orig');
        } finally { g.nativeExec = W.nativeExec = prevNative; setActiveAbortController(null); }
    });
});
