// L8: a request that was stopped and is still unwinding is bound to its own turn's signal, not to the next turn's controller.
import { describe, it, expect, beforeEach } from 'vitest';
import { withRetry } from '../retry';
import { setActiveAbortController } from '../state';

describe('Stop, then send', () => {
    beforeEach(() => setActiveAbortController(null));

    it('a stopped turn\'s failing request is not retried once the next turn has its own controller', async () => {
        const turn1 = new AbortController();
        setActiveAbortController(turn1);
        let calls = 0;
        const run = withRetry(async () => {
            calls++;
            turn1.abort();                                  // Stop
            setActiveAbortController(new AbortController()); // the next message starts its turn
            throw Object.assign(new Error('network error'), { name: 'AbortError' });
        }, () => undefined, 5);
        await expect(run).rejects.toThrow('network error');
        expect(calls).toBe(1);
    });

    it('the next turn\'s Stop does not cut short the wait of an earlier, still running turn', async () => {
        const turn1 = new AbortController();
        setActiveAbortController(turn1);
        let calls = 0;
        const run = withRetry(async () => {
            calls++;
            if (calls === 1) { setActiveAbortController(new AbortController()); throw Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }); }
            return 'ok';
        }, () => 1, 5);
        // a later turn is stopped; turn 1 never was
        const later = new AbortController(); setActiveAbortController(later); later.abort();
        expect(await run).toBe('ok');
        expect(calls).toBe(2);
    });
});
