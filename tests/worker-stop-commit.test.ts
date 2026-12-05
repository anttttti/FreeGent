// Stop while run_workers is running: a worker that had already finished must not have its staged edits applied afterwards.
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
    enabledTools.add('write_file');   // a worker may use only the tools that are on
});

const json = (msg: any) => ({ ok: true, headers: { get: (h: string) => h === 'content-type' ? 'application/json' : null }, json: async () => ({ choices: [{ message: msg }], usage: { prompt_tokens: 5, completion_tokens: 5 } }) });
const toolCall = (name: string, args: any) => json({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + Math.random(), type: 'function', function: { name, arguments: JSON.stringify(args) } }] });

describe('executeWorkers and Stop', () => {
    it('does not write a finished worker\'s staged file after the turn was stopped', async () => {
        const ctrl = new AbortController();
        setActiveAbortController(ctrl);
        const calls = { a: 0, b: 0 };
        // The workers' requests go one at a time: a#1 stages a file, b#1 looks around, a#2 finishes, b#2 is cut off by Stop.
        const fetchMock = async (url: any, init: any) => {
            if (!String(url).includes('/chat/completions')) return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
            const who = JSON.stringify(JSON.parse(init.body).messages).includes('TASK-B') ? 'b' : 'a';
            const n = ++calls[who];
            if (who === 'a') return n === 1 ? toolCall('write_file', { path: 'staged-by-a.txt', content: 'A was here' }) : json({ role: 'assistant', content: 'wrote it\nSTATUS: complete' });
            if (n === 1) { await new Promise(r => setTimeout(r, 100)); return toolCall('list_files', {}); }   // slow enough that a#2 is already waiting behind it
            await new Promise(r => setTimeout(r, 50));
            ctrl.abort();
            throw new DOMException('Aborted', 'AbortError');
        };
        W.fetch = fetchMock; (globalThis as any).fetch = fetchMock;
        const out = await W.executeWorkers({ agents: [{ id: 'a', role: 'coder', task: 'TASK-A: write staged-by-a.txt' }, { id: 'b', role: 'coder', task: 'TASK-B: look around' }] });
        expect(calls.a).toBe(2);                                                                  // the first worker did finish
        expect(await W.agentReadFile('staged-by-a.txt').catch(() => null)).toBeNull();            // and its edit was not applied
        expect(JSON.stringify(out)).toMatch(/Stopped/);
        setActiveAbortController(null);
    });

    it('puts back a file a finished worker\'s execute_code wrote to the workspace when the turn was stopped', async () => {
        const ctrl = new AbortController();
        setActiveAbortController(ctrl);
        const calls = { a: 0, b: 0 };
        const fetchMock = async (url: any, init: any) => {
            if (!String(url).includes('/chat/completions')) return { ok: true, headers: { get: () => 'application/json' }, json: async () => ({}) };
            const who = JSON.stringify(JSON.parse(init.body).messages).includes('TASK-B') ? 'b' : 'a';
            const n = ++calls[who];
            if (who === 'a') return n === 1 ? toolCall('write_file', { path: 'staged-by-a.txt', content: 'A was here' })
                : n === 2 ? toolCall('execute_code', { language: 'javascript', code: 'console.log(1)' })   // running code writes the staged files into the real workspace
                : json({ role: 'assistant', content: 'done\nSTATUS: complete' });
            if (n === 1) { await new Promise(r => setTimeout(r, 400)); return toolCall('list_files', {}); }
            ctrl.abort();
            throw new DOMException('Aborted', 'AbortError');
        };
        W.fetch = fetchMock; (globalThis as any).fetch = fetchMock;
        const out = await W.executeWorkers({ agents: [{ id: 'a', role: 'coder', task: 'TASK-A: write staged-by-a.txt' }, { id: 'b', role: 'coder', task: 'TASK-B: look around' }] });
        expect(calls.a).toBe(3);                                                                  // the first worker finished, its code ran
        expect(await W.agentReadFile('staged-by-a.txt').catch(() => null)).toBeNull();            // and the file it left on disk was put back
        expect(JSON.stringify(out)).toMatch(/Stopped/);
        setActiveAbortController(null);
    });
});
