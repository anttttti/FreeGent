// Who may hold the chat between turns (job.ts). Autopilot and /goal each checked aiBusy() by hand, which is false between a /loop's runs.
import { describe, it, expect, afterEach } from 'vitest';
import { claimJob, jobRefusal } from '../job';
import { aiJob, setAiJob } from '../state';
import { startLoop, stopLoop, parseLoopCommand } from '../loop';

afterEach(() => { stopLoop('reset'); setAiJob(''); });

describe('claimJob', () => {
    it('one job at a time', () => {
        const release = claimJob('runner')!;
        expect(aiJob).toBe('runner');
        expect(claimJob('goal')).toBeNull();
        expect(claimJob('init')).toBeNull();
        release();
        expect(aiJob).toBe('');
    });
    it('a late second release does not free the next job', () => {
        const first = claimJob('goal')!;
        first();
        const second = claimJob('runner')!;
        first();
        expect(aiJob).toBe('runner');
        second();
    });
    it('Autopilot and /goal do not start between the runs of a /loop; project init may', () => {
        const cmd = parseLoopCommand('say hi');
        if (cmd.op !== 'start') throw new Error('not a loop');
        startLoop(cmd, 'c1');
        expect(jobRefusal('runner')).toBe('loop');
        expect(claimJob('goal')).toBeNull();
        const release = claimJob('init');
        expect(release).not.toBeNull();
        release!();
    });
});
