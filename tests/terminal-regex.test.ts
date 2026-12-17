import { describe, it, expect } from 'vitest';
import { _TERMINAL_RE, _stripTerminal } from '../turn-protocol.ts';

describe('_TERMINAL_RE', () => {
    it('finds a closing token after blank lines, and is not quadratic in a run of them', () => {
        expect(_TERMINAL_RE.test('answer\n\n\nCOMPLETED')).toBe(true);
        expect(_TERMINAL_RE.test('answer\nCOMPLETED more')).toBe(false);
        const t0 = Date.now();
        expect(_TERMINAL_RE.test('x\n' + '\n'.repeat(60000) + 'y')).toBe(false);
        expect(Date.now() - t0).toBeLessThan(500);   // 16000 blank lines took 170 ms, 60000 about 2 s
        expect(_stripTerminal('x\n\n\nDONE')).toBe('x');
    });
});
