// L8 at the level of a whole run: a deep_research call whose turn was stopped makes no model request, even when the next message has
// already started a turn with a fresh controller.
import { describe, it, expect, vi } from 'vitest';
import { runDeepResearch } from '../deep-research';
import { setActiveAbortController } from '../state';

describe('Stop, then send: deep_research', () => {
    it('a run stopped before its plan request sends nothing', async () => {
        const turn1 = new AbortController();
        setActiveAbortController(turn1);
        turn1.abort();
        const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in this test'));
        try {
            const r = await runDeepResearch('what is x');
            expect(r.error).toMatch(/stopped/);
            expect(fetchSpy).not.toHaveBeenCalled();
        } finally { fetchSpy.mockRestore(); setActiveAbortController(null); }
    });
    it('the next turn\'s controller does not revive a stopped run', async () => {
        const turn1 = new AbortController();
        setActiveAbortController(turn1);
        turn1.abort();
        const r = runDeepResearch('what is y');      // reads turn 1's signal when it starts
        setActiveAbortController(new AbortController());
        expect((await r).error).toMatch(/stopped/);
        setActiveAbortController(null);
    });
});
