// Two turns that overlap (a headless session beside the default one, or a stopped turn still unwinding) keep their own stop reason, excluded tools and
// fallback endpoint. This state was module-level, so the second turn reset the first one's.
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { makeReplayFetch, FAKE_EP } from './replay-harness.ts';
import { NULL_RENDER_ADAPTER } from '../render-adapter.ts';
import { KEYS } from '../storage-keys.ts';
import { pushHistory } from './history-helpers.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../step-validator.ts'); });
beforeEach(() => {
    localStorage.clear();
    W.mainAgentRole = null;
    localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|qwen/qwen3-30b-a3b']));
    localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
});

const session = (task: string) => { const s = W.createSession({ workflowMode: true }); pushHistory(s, { role: 'user', content: task }); return s; };
const toolNames = (body: any): string[] => (body.tools ?? []).map((t: any) => t.function.name);

describe('overlapping turns', () => {
    it('neither sees the other\'s stop reason or excluded tools', async () => {
        W._sessionToolFilter = new Set(['list_files', 'execute_code']);
        const list = (i: number) => ({ tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'list_files', arguments: JSON.stringify({ path: `d${i}` }) } }] });
        const a: any[] = [], b: any[] = [];
        const fetchA = makeReplayFetch(Array.from({ length: 6 }, (_, i) => list(i)), { onRequest: x => a.push(x) });
        const fetchB = makeReplayFetch([list(10), { content: 'Done.\nCOMPLETED' }], { onRequest: x => b.push(x) });
        // Each request is answered from its own turn's script; B's first one waits until A is under way, so their steps interleave.
        let release!: () => void; const aStarted = new Promise<void>(r => { release = r; });
        W.fetch = async (url: any, init: any) => {
            console.log('REQ', String(url).slice(0, 60), String(init?.body).includes('TASK-B') ? 'B' : String(init?.body).includes('TASK-A') ? 'A' : '?', a.length, b.length);
            if (String(init?.body).includes('TASK-B')) { await aStarted; return fetchB(url, init); }
            const reply = await fetchA(url, init);
            release();
            return reply;
        };
        const sa = session('TASK-A: look around.'), sb = session('TASK-B: look once.');
        await Promise.all([
            W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: sa, maxSteps: 3 }),
            W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: sb, excludeTools: ['execute_code'] }),
        ]);
        expect(W.getTurnStopInfo(sa).reason).toBe('step budget exhausted');
        expect(W.getTurnStopInfo(sb).reason).toBeNull();
        const aTools = a.filter(x => x.tools?.length), bTools = b.filter(x => x.tools?.length);
        expect(aTools.length).toBeGreaterThan(1);   // without requests the loops below check nothing
        expect(bTools.length).toBeGreaterThan(1);
        for (const body of aTools) expect(toolNames(body)).toContain('execute_code');
        for (const body of bTools) { expect(toolNames(body)).not.toContain('execute_code'); expect(toolNames(body)).toContain('list_files'); }
    }, 15_000);
});
