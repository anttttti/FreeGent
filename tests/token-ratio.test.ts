// The compaction estimate is calibrated from the server's counts (token-ratio.ts).
import { describe, it, expect, beforeEach } from 'vitest';
import { noteTokenGrowth, tokenRatio, hasTokenRatio, resetTokenRatios } from '../token-ratio';

beforeEach(resetTokenRatios);

describe('token ratio', () => {
    it('keeps the fixed margin until a response gives a usable sample', () => {
        expect(noteTokenGrowth('p|m', 400, 100)).toBeUndefined();     // too little added to say anything
        expect(noteTokenGrowth('p|m', -50, 3000)).toBeUndefined();    // the history was cut, not grown
        expect(tokenRatio('p|m', 1.1)).toBe(1.1);
    });
    it('moves the estimate with what the server reports, per model', () => {
        noteTokenGrowth('p|m', 1500, 1000);
        expect(tokenRatio('p|m', 1.1)).toBe(1.5);
        noteTokenGrowth('p|m', 1000, 1000);
        expect(tokenRatio('p|m', 1.1)).toBeCloseTo(1.35);
        expect(hasTokenRatio('p|other')).toBe(false);
    });
    it('keeps one odd response within bounds', () => {
        noteTokenGrowth('a', 90000, 1000);
        noteTokenGrowth('b', 1, 1000);
        expect([tokenRatio('a', 1), tokenRatio('b', 1)]).toEqual([2.0, 0.8]);
    });
});
