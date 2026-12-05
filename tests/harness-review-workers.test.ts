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
