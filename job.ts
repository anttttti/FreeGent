// job.ts — FreeGent: who may hold the chat between turns.
//
// Autopilot, a /goal and project init each run many turns, and between two of them nothing is streaming. They take the chat here, so the
// rule of what may start beside what is in one place. A /loop takes no job (it feeds the message queue, which a job would stop), so it is
// asked for by name: Autopilot and a /goal do not start while one runs. Project init is short and unattended, and may.
import { aiBusy, setAiJob } from './state.js';
import { activeLoop } from './loop.js';

export type JobKind = 'runner' | 'goal' | 'init';
let _owner: object | null = null;

export function jobRefusal(kind: JobKind): 'loop' | 'busy' | null {
    if (kind !== 'init' && activeLoop()) return 'loop';
    return aiBusy() ? 'busy' : null;
}

/** Takes the chat for a job. Null when it may not start; otherwise the function that gives the chat back, which does nothing a second time or after another job has taken over. */
export function claimJob(kind: JobKind): (() => void) | null {
    if (jobRefusal(kind)) return null;
    const token = _owner = {};
    setAiJob(kind);
    return () => { if (_owner !== token) return; _owner = null; setAiJob(''); };
}
