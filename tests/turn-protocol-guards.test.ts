// R117-1 (the autonomous question guard past its cap) and R117-5 (a numbered judge verdict).
import { describe, it, expect } from 'vitest';
import { judgeDecision } from '../step-validator.ts';
import { _asksUser } from '../turn-protocol.ts';

describe('judgeDecision', () => {
    it('reads a numbered verdict line', () => {
        expect(judgeDecision('1. YES')).toBe('yes');
        expect(judgeDecision('2) NO, it is met')).toBe('no');
        expect(judgeDecision('Reasoning first.\n**1. YES**')).toBe('yes');
        expect(judgeDecision('1.5 yes-man')).toBeNull();
    });
});

describe('_asksUser past the validator cap', () => {
    it('still catches a plain question once asks_user has fired its three times', async () => {
        const ps: any = { checkFires: { asks_user: 3 } };
        expect(await _asksUser('Could you tell me which database to use?', ps)).toBe(true);
        expect(await _asksUser('Moving on to the tests.', ps)).toBe(false);
    });
});
