// L8 at the level of a whole QA transition: a task moved to done under a turn that was Stopped is not moved, even when the next message
// has already replaced the active controller with a fresh one.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { setActiveAbortController } from '../state.ts';

const W = globalThis as any;
await import('../qa.ts');

const STUBBED = ['agentListFiles', 'agentReadFile', 'agentWriteFile', 'agentDeleteFile', 'callLLMComplete', 'refreshTasks', 'executeToolAsync', '_hasBashOrCode', 'runPageCheck'];
let saved: Record<string, any>, files: Record<string, string>, runs: any[];
const TASK = 'fg-tasks/012-stop.md';

beforeEach(() => {
    saved = Object.fromEntries(STUBBED.map(k => [k, W[k]]));
    files = { [TASK]: '---\nid: 012\ntitle: Stop\nstatus: in-review\nqa: unverified\n---\n# Stop\nDoes the thing.\n' };
    runs = [];
    W.agentListFiles = async () => Object.keys(files).map(name => ({ name }));
    W.agentReadFile = async (p: string) => { if (!(p in files)) throw new Error(`File not found: ${p}`); return files[p]; };
    W.agentWriteFile = async (p: string, c: string) => { files[p] = c; };
    W.agentDeleteFile = async (p: string) => { delete files[p]; };
    W.refreshTasks = async () => {};
    W.callLLMComplete = async () => { runs.push('review'); return 'NO'; };
    W.executeToolAsync = async (_n: string, args: any) => { runs.push(args.code); return { stdout: 'ok', stderr: '', exit_code: 0 }; };
    W.runPageCheck = undefined;
    W._hasBashOrCode = () => true;
    localStorage.setItem('fg_qa_enabled', 'true');
    localStorage.setItem('fg_qa_test_runner', 'true');
});
afterEach(() => { for (const k of STUBBED) W[k] = saved[k]; localStorage.clear(); setActiveAbortController(null); });

describe('Stop, then send: QA', () => {
    it('a done under a stopped turn does not move the task after the next turn started', async () => {
        const turn1 = new AbortController();
        setActiveAbortController(turn1);
        turn1.abort();
        const r = W.transitionTask(TASK, 'done');
        setActiveAbortController(new AbortController());   // the next message starts its turn while the checks unwind
        const out = await r;
        expect(out.transitioned).toBe(false);
        expect(files[TASK]).toMatch(/status: in-review/);
    });
});
