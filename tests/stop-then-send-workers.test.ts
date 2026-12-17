// L8 at the level of a whole worker run: a batch whose turn was stopped sends no model request, even when the next message has already
// replaced the active controller with a fresh one.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { KEYS } from '../storage-keys.ts';
import { setActiveAbortController } from '../state.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../workers.ts'); });
beforeEach(() => {
    localStorage.clear();
    W.mainAgentRole = null;
    localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|test-model']));
    localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
});

describe('Stop, then send: workers', () => {
    it('a stopped batch makes no model request after the next turn started', async () => {
        // like fetch: a request sent under an aborted signal is refused; one under a live signal would answer after a pause
        const seen: boolean[] = [];
        const fetchMock = vi.fn(async (_u: any, init?: any) => {
            seen.push(!!init?.signal?.aborted);
            if (init?.signal?.aborted) throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
            return new Response('{"error":{"message":"server error"}}', { status: 500, headers: { 'content-type': 'application/json' } });
        });
        W.fetch = fetchMock; (globalThis as any).fetch = fetchMock;
        const turn1 = new AbortController();
        setActiveAbortController(turn1);
        turn1.abort();
        const run = W.executeWorkers({ agents: [{ id: 'w1', role: 'researcher', task: 'Look something up.' }] }).catch((e: any) => ({ threw: String(e?.message ?? e) }));
        setActiveAbortController(new AbortController());   // the next message starts its turn while the batch unwinds
        await run;
        setActiveAbortController(null);
        expect(seen.length).toBeGreaterThanOrEqual(1);   // the batch got as far as a request: an early throw must not pass
        expect(seen.every(a => a)).toBe(true);   // every request the stopped batch made carried its own, aborted signal
        expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
    });
});
