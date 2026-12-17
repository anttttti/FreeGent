// Who may hold the chat between turns (job.ts). Autopilot and /goal each checked aiBusy() by hand, which is false between a /loop's runs.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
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

// The /goal dispatch lives in agent-core.ts and fg-tui.tsx, which need a page and a terminal, so the wiring is read.
describe('/goal asks before it starts', () => {
    const read = (f: string) => readFileSync(join(__dirname, '..', f), 'utf8');
    it('a /goal typed during a turn is run as a command, before the text is queued', () => {
        const s = read('agent-core.ts'), body = s.slice(s.indexOf('async function _agentSendReady'));
        const cmd = body.indexOf('void runGoalCommand(_qText');
        expect(cmd).toBeGreaterThan(-1);
        expect(cmd).toBeLessThan(body.indexOf("MsgQueue.enqueue(_qText, 'queued'"));
    });
    it.each([['agent-core.ts', 'async function runGoalCommand'], ['fg-tui.tsx', 'export async function runGoal']])('%s checks for a loop before it claims the chat', (f, fn) => {
        const s = read(f), body = s.slice(s.indexOf(fn));
        const ask = body.indexOf("jobRefusal('goal')");
        expect(ask).toBeGreaterThan(-1);
        expect(ask).toBeLessThan(body.indexOf("claimJob('goal')"));
    });
});
