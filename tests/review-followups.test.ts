// Behaviour the commit reviews of 2026-12-22 found without a test.
import { describe, it, expect, beforeAll, vi } from 'vitest';
import { makeReplayFetch, FAKE_EP } from './replay-harness.ts';
import { NULL_RENDER_ADAPTER } from '../render-adapter.ts';
import { KEYS } from '../storage-keys.ts';
import { pushHistory, historyOf } from './history-helpers.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../step-validator.ts'); });

describe('an interactive chat that reaches its step limit', () => {
    it('pauses and says so instead of writing a final answer', async () => {
        localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|qwen/qwen3-30b-a3b']));
        localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
        W._sessionToolFilter = new Set(['read_file']);
        const s = W.createSession({ workflowMode: false });
        pushHistory(s, { role: 'user', content: 'Read the files.' });
        W.fetch = makeReplayFetch([1, 2, 3, 4].map(i => ({ tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'read_file', arguments: `{"path":"${i}.txt"}` } }] })));
        const out = await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s, maxSteps: 2 });
        expect(String(out?.text ?? out)).toMatch(/limit of 2 steps/);
    });
});

describe('compaction mirrored into the session', () => {
    it('the surface reads anchor (attachments stripped), summary, tail', async () => {
        const { _mirrorCompactionToSession } = await import('../llm-loops.ts');
        const s = W.createSession({ workflowMode: false });
        for (const m of [{ role: 'user', content: 'task + attachment' }, { role: 'user', content: 'older' }, { role: 'user', content: 'kept' }]) pushHistory(s, m);
        const summary = '[SYSTEM: The conversation history before this point was summarised]';
        _mirrorCompactionToSession(s._session, [...s._session.surface], [{ role: 'user', content: 'task' }, { role: 'user', content: summary }, { role: 'user', content: 'kept' }]);
        expect(historyOf(s).map((m: any) => m.content)).toEqual(['task', summary, 'kept']);
    });
});

describe('deep research: Stop while a page is fetched', () => {
    it('asks for no extraction', async () => {
        const { _drExtractPage } = await import('../deep-research.ts');
        const stop = new AbortController();
        const fetch = vi.fn();
        W.fetch = fetch;
        const exec = vi.spyOn(W, 'executeToolAsync').mockImplementation(async () => { stop.abort(); return { content: 'page text '.repeat(50) }; });
        try {
            expect(await _drExtractPage('q', { url: 'https://example.com/' }, stop.signal)).toBe('');
            expect(fetch).not.toHaveBeenCalled();
        } finally { exec.mockRestore(); }
    });
});
