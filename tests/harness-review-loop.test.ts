// Findings of the Agy harness review of 2026-12-05 (bench/notes/2026_12_05_v1.01_harnessreview_agy.md), core loop section.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { makeReplayFetch, FAKE_EP } from './replay-harness.ts';
import { NULL_RENDER_ADAPTER } from '../render-adapter.ts';
import { KEYS } from '../storage-keys.ts';
import { pushHistory } from './history-helpers.ts';
import { setSoftStopPending } from '../state.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../step-validator.ts'); });
beforeEach(() => {
    localStorage.clear();
    W.mainAgentRole = null;
    localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|qwen/qwen3-30b-a3b']));
    localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
    W._sessionToolFilter = new Set(['execute_code', 'read_file']);
});
const tc = (id: string, name: string, args: string) => ({ id, type: 'function', function: { name, arguments: args } });

describe('1.1 a tool call repaired after it was logged is repaired in the history the next request sends', () => {
    it('a fence-wrapped argument string reaches the next request as the JSON it holds', async () => {
        const s = W.createSession({ workflowMode: true });
        pushHistory(s, { role: 'user', content: 'Read a.txt.' });
        const bodies: any[] = [];
        W.fetch = makeReplayFetch([
            { tool_calls: [tc('c1', 'read_file', '```json\n{"path":"a.txt"}\n```')] },
            { content: 'done\nCOMPLETED' },
        ], { onRequest: b => bodies.push(b) });
        await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s });
        const call = bodies[1].messages.find((m: any) => m.role === 'assistant' && m.tool_calls?.length).tool_calls[0];
        expect(JSON.parse(call.function.arguments)).toEqual({ path: 'a.txt' });
    });
});

describe('1.2 a turn that ends right after a reply with tool calls leaves no unanswered call for the next request', () => {
    it('a break after the assistant message: the next turn on the same session sends no assistant message with calls and no result', async () => {
        const s = W.createSession({ workflowMode: true });
        pushHistory(s, { role: 'user', content: 'Read a.txt.' });
        const bodies: any[] = [];
        W.fetch = makeReplayFetch([
            { tool_calls: [tc('c1', 'read_file', '{"path":"a.txt"}')] },
            { content: 'ok\nCOMPLETED' },
        ], { onRequest: b => { bodies.push(b); if (bodies.length === 1) setSoftStopPending(true); } });
        await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s });
        setSoftStopPending(false);
        pushHistory(s, { role: 'user', content: 'Continue.' });
        await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s });

        const msgs = bodies[bodies.length - 1].messages;
        msgs.forEach((m: any, i: number) => { if (m.role === 'assistant' && m.tool_calls?.length) expect(msgs[i + 1]?.role, 'result after the call at ' + i).toBe('tool'); });
    });
});

describe('1.3 a whole reply that fills the token limit is discarded twice, then kept', () => {
    it('the third such reply ends the turn instead of a retry that never advances', async () => {
        const s = W.createSession({ workflowMode: true });
        pushHistory(s, { role: 'user', content: 'Say hi.' });
        let n = 0;
        const full = { content: 'hi\nCOMPLETED', usage: { prompt_tokens: 50, completion_tokens: 1e9 } };
        W.fetch = makeReplayFetch([full, full, full, full, full, full], { onRequest: () => { if (++n > 6) throw new Error('retry loop'); } });
        const out = await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s });
        expect(n).toBeLessThanOrEqual(6);   // three replies and the two compaction requests between them
        expect(String(out)).toMatch(/hi/);
    });
});

describe('review of c55d7d4: a repaired tool name is repaired in the log', () => {
    it('the next request shows read_file where the model wrote Read_File', async () => {
        const s = W.createSession({ workflowMode: true });
        pushHistory(s, { role: 'user', content: 'Read a.txt.' });
        const bodies: any[] = [];
        W.fetch = makeReplayFetch([
            { tool_calls: [tc('c1', 'Read_File', '{"path":"a.txt"}')] },
            { content: 'done\nCOMPLETED' },
        ], { onRequest: b => bodies.push(b) });
        await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s });
        const call = bodies[1].messages.find((m: any) => m.role === 'assistant' && m.tool_calls?.length).tool_calls[0];
        expect(call.function.name).toBe('read_file');
    });
});

describe('M-1.1 a stream that stalls round after round ends the turn', () => {
    it('stops after three stalled rounds instead of asking for ever', async () => {
        const s = W.createSession({ workflowMode: true });
        pushHistory(s, { role: 'user', content: 'Say hi.' });
        let n = 0;
        const stalled = { content: 'hi th', finish_reason: 'idle_timeout' };
        W.fetch = makeReplayFetch(Array(40).fill(stalled), { onRequest: () => { if (++n > 30) throw new Error('retry loop'); } });
        const out = await W.runTurn(FAKE_EP, NULL_RENDER_ADAPTER, { session: s });
        expect(String(out)).toMatch(/stalled|BLOCKED/i);
        expect(n).toBeLessThanOrEqual(30);
    });
});
