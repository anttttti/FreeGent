// loop.ts: /loop's first words (a run count, a duration, a time of day) and the loop's own bookkeeping.
import { describe, it, expect, beforeEach } from 'vitest';
import { parseLoopCommand, parseDuration, parseTimeOfDay, startLoop, stopLoop, nextLoopPrompt, activeLoop, onLoopChange } from '../loop.js';

const NOW = new Date(2026, 11, 12, 10, 0, 0);   // 10:00 local
const start = (arg: string) => { const c = parseLoopCommand(arg, NOW); if (c.op !== 'start') throw new Error(JSON.stringify(c)); return c; };
beforeEach(() => { stopLoop(); });

describe('parseLoopCommand', () => {
    it('nothing after /loop resets', () => expect(parseLoopCommand('  ', NOW)).toEqual({ op: 'reset' }));
    it('a bare prompt loops until stopped', () => expect(start('check the build')).toEqual({ op: 'start', prompt: 'check the build', maxRuns: null, deadline: null }));
    it('counts: 5x, x5 and "5 times"', () => {
        for (const a of ['5x go', 'x5 go', '5 times go']) expect(start(a)).toMatchObject({ prompt: 'go', maxRuns: 5 });
    });
    it('a bare number or a number in the prompt is not a count', () => {
        expect(start('3x fix this:\n  a\n  b')).toMatchObject({ prompt: 'fix this:\n  a\n  b', maxRuns: 3 });   // the request keeps its lines
        expect(start('5 ways to sort')).toMatchObject({ prompt: '5 ways to sort', maxRuns: null });
        expect(start('fix it 3x')).toMatchObject({ prompt: 'fix it 3x', maxRuns: null });   // only the first words are limits
    });
    it('durations: 90s, 30m, 2h, 1h30m, "for 30m"', () => {
        expect(start('90s go').deadline).toBe(NOW.getTime() + 90_000);
        expect(start('1h30m go').deadline).toBe(NOW.getTime() + 5_400_000);
        expect(start('for 30m go')).toMatchObject({ prompt: 'go', deadline: NOW.getTime() + 1_800_000 });
    });
    it('until a time of day: today if it is ahead, else tomorrow', () => {
        expect(start('until 17:30 go').deadline).toBe(new Date(2026, 11, 12, 17, 30).getTime());
        expect(start('until 5pm go').deadline).toBe(new Date(2026, 11, 12, 17, 0).getTime());
        expect(start('until 9:15am go').deadline).toBe(new Date(2026, 11, 13, 9, 15).getTime());
    });
    it('limits combine in either order; the tightest of each kind wins', () => {
        expect(start('10x for 2h go')).toMatchObject({ prompt: 'go', maxRuns: 10, deadline: NOW.getTime() + 7_200_000 });
        expect(start('2h 3 times go')).toMatchObject({ prompt: 'go', maxRuns: 3, deadline: NOW.getTime() + 7_200_000 });
        expect(start('5x 2x go')).toMatchObject({ maxRuns: 2 });
    });
    it('errors: no prompt, a bad time, zero runs', () => {
        expect(parseLoopCommand('5x', NOW).op).toBe('error');
        expect(parseLoopCommand('until 25:00 go', NOW).op).toBe('error');
        expect(parseLoopCommand('0x go', NOW).op).toBe('error');
    });
    it('helpers reject what is not a duration or a time', () => {
        expect(parseDuration('5')).toBeNull(); expect(parseDuration('hello')).toBeNull();
        expect(parseTimeOfDay('5', NOW)).toBeNull(); expect(parseTimeOfDay('13pm', NOW)).toBeNull();
    });
});

describe('a loop that could run without end by a slip of the pen', () => {
    it('refuses a zero duration and a bare "until" instead of taking them for the prompt', () => {
        expect(parseLoopCommand('0m go', NOW)).toMatchObject({ op: 'error' });
        expect(parseLoopCommand('until', NOW)).toMatchObject({ op: 'error' });
    });
    it('a listener that throws does not stop the others', () => {
        const seen: string[] = [];
        const bad = onLoopChange(() => { throw new Error('boom'); });
        const good = onLoopChange((l, w) => { seen.push(w); });
        startLoop(start('2x go'), 'c2'); stopLoop('c2');
        bad(); good();
        expect(seen.length).toBeGreaterThan(0);
    });
});

describe('the running loop', () => {
    it('repeats the prompt and ends at the run limit, saying why', () => {
        const why: string[] = [];
        const off = onLoopChange((l, w) => { if (!l) why.push(w); });
        startLoop(start('3x go'), 'c1');                               // run 1 is the caller's
        expect(nextLoopPrompt('c1')).toBe('go');                       // 2
        expect(nextLoopPrompt('c1')).toBe('go');                       // 3
        expect(nextLoopPrompt('c1')).toBeNull();
        expect(activeLoop()).toBeNull();
        expect(why).toEqual(['finished: 3 runs']);
        off();
    });
    it('ends when the time limit has passed, but does not start a late run', () => {
        startLoop(start('1m go'), null, NOW.getTime());
        expect(nextLoopPrompt(null, NOW.getTime() + 30_000)).toBe('go');
        expect(nextLoopPrompt(null, NOW.getTime() + 61_000)).toBeNull();
        expect(activeLoop()).toBeNull();
    });
    it('a loop belongs to its chat: another chat neither runs nor ends it', () => {
        startLoop(start('go'), 'c1');
        expect(nextLoopPrompt('c2')).toBeNull();
        expect(activeLoop()).not.toBeNull();
        expect(nextLoopPrompt('c1')).toBe('go');
    });
    it('stopLoop ends it once; a second call says there was none', () => {
        startLoop(start('go'), null);
        expect(stopLoop()).toBe(true); expect(stopLoop()).toBe(false);
        expect(nextLoopPrompt(null)).toBeNull();
    });
});
