// Regression tests for the 2026-12-15 deep review, wave 2 (core loop).
import 'fake-indexeddb/auto';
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

describe('W1: another worker\'s staged text is put back before this worker\'s code runs', () => {
    it('textOnly revert restores the staged file and forgets it as written, and leaves a binary the code made', async () => {
        const W: any = window;
        await import('../workers.js');
        const { _revertWorkerDiskEdits } = await import('../workers.js');
        await W.agentWriteFile('w1-a.txt', 'staged');
        await W.agentWriteFile('w1-b.bin', 'made by code');
        const ctx: any = { onDisk: new Set(['w1-a.txt', 'w1-b.bin']), diskWrote: new Map([['w1-a.txt', 'staged'], ['w1-b.bin', 'made by code']]), codeBinary: new Set(['w1-b.bin']),
            snapshot: { preimage: async () => ({ kind: 'content', text: 'orig' }) } };
        await _revertWorkerDiskEdits(ctx, W.workspaceEpoch?.() ?? 0, true);
        expect(await W.agentReadFile('w1-a.txt')).toBe('orig');
        expect(await W.agentReadFile('w1-b.bin')).toBe('made by code');
        expect([...ctx.onDisk]).toEqual(['w1-b.bin']);
        expect(ctx.diskWrote.has('w1-a.txt')).toBe(false);
    });
});

describe('W1: the merge answer is the object that names the conflicted files', () => {
    it('passes over a small JSON object in the preamble', async () => {
        const { _firstJsonObject } = await import('../workers.js');
        const text = 'Note {"ok": true}. Here: {"a.txt": "merged"}';
        expect(_firstJsonObject(text)).toEqual({ ok: true });
        expect(_firstJsonObject(text, v => 'a.txt' in v)).toEqual({ 'a.txt': 'merged' });
    });
});

describe('W1: a deletion that lost to two writers is reported', () => {
    it('resolveFileConflicts names the file whose deletion was not applied', async () => {
        const { resolveFileConflicts } = await import('../workers.js');
        const conflicts: any = Object.create(null);
        conflicts['a.txt'] = { w1: 'one\n', w2: 'one\n', w3: null };
        const r = await resolveFileConflicts(conflicts, new Map([['a.txt', 'base\n']]), null, async () => '{}');
        expect(r.deletionDropped).toEqual(['a.txt']);
        expect(r.resolved['a.txt']).toBe('one\n');
    });
});

describe('wave 6: history repair names each call id once', () => {
    it('a duplicated tool call id keeps one call and its one result', async () => {
        const { repairHistoryArray } = await import('../history.js');
        const out = repairHistoryArray([
            { role: 'user', content: 'go' },
            { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }, { id: 'c1', type: 'function', function: { name: 'a', arguments: '{}' } }] },
            { role: 'tool', tool_call_id: 'c1', content: 'r1' }, { role: 'tool', tool_call_id: 'c1', content: 'r2' },
        ]);
        expect(out[1].tool_calls.length).toBe(1);
        expect(out.filter((m: any) => m.role === 'tool').map((m: any) => m.content)).toEqual(['r1']);
    });
});
