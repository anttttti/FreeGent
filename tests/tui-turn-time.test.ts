// A finished turn shows when it finished, as HH:MM.
import { describe, it, expect } from 'vitest';
import * as Store from '../tui/tui-store.ts';

describe('turn completion time', () => {
    it('clockTime is local HH:MM with leading zeros', () => {
        expect(Store.clockTime(new Date(2026, 11, 2, 7, 5, 59).getTime())).toBe('07:05');
        expect(Store.clockTime(new Date(2026, 11, 2, 23, 40).getTime())).toBe('23:40');
    });
    it('finalizeTurn stamps the end, and reopening a turn (a rerun from a step) clears it', () => {
        const turn: any = { id: 1, steps: [{ id: 1 }, { id: 2 }], systemSteps: [], collapsed: false, done: false, finalText: null, startTime: Date.now() };
        expect(turn.endTime).toBeUndefined();
        const before = Date.now();
        Store.finalizeTurn(turn, 'ok');
        expect(turn.endTime).toBeGreaterThanOrEqual(before);
        Store.truncateFromStep(turn, turn.steps[1]);
        expect(turn.endTime).toBeUndefined();
    });
    it('a turn read back from a resumed session has no end time (its messages carry none)', () => {
        const entries = Store.entriesFromHistory([{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello' }], { user: s => s, answer: s => s });
        const turn: any = (entries.find((e: any) => e.type === 'turn') as any).turn;
        expect(turn.endTime).toBeUndefined();
    });
});
