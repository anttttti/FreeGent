// Regression tests for the 2026-12-15 deep review, wave 2 (core loop).
import { describe, it, expect } from 'vitest';
import { _isComplete, _stripTerminal } from '../turn-protocol.js';
import { nonStreamOAICompat } from '../stream-decode.js';

describe('L10: COMPLETED: <answer> is a valid exit', () => {
    it('is recognised and stripped', () => {
        expect(_isComplete('COMPLETED: The answer is 42.')).toBe(true);
        expect(_stripTerminal('COMPLETED: The answer is 42.')).toBe('The answer is 42.');
        expect(_isComplete('Done reading the config. Next I will edit it.')).toBe(false);
    });
});

describe('L8: Stop ends a non-streamed reply at once', () => {
    it('rejects with AbortError instead of waiting for the idle timer', async () => {
        const ctl = new AbortController();
        const resp = { json: () => new Promise(() => {}), body: { cancel: () => Promise.resolve() } };
        const p = nonStreamOAICompat(resp, () => {}, ctl.signal);
        ctl.abort();
        await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    });
});
