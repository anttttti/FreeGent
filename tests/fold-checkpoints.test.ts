import { describe, it, expect } from 'vitest';
import { foldCheckpointDeltas } from '../workspace.js';

describe('foldCheckpointDeltas', () => {
    const f = (name: string, content: string | null) => ({ name, content, op: content === null ? 'delete' : 'add' });
    it('merges local deltas of the same folder, the later change winning', () => {
        const r = foldCheckpointDeltas({ localFolder: 'proj', idbDelta: [], localDelta: [f('a', '1'), f('b', '1')] }, { localFolder: 'proj', idbDelta: [], localDelta: [f('a', '2')] });
        expect(r.localDelta.map((x: any) => [x.name, x.content]).sort()).toEqual([['a', '2'], ['b', '1']]);
    });
    it('does not carry local deltas of another folder into the record', () => {
        const r = foldCheckpointDeltas({ localFolder: 'old', idbDelta: [], localDelta: [f('a', '1')] }, { localFolder: 'new', idbDelta: [], localDelta: [f('c', '3')] });
        expect(r.localDelta.map((x: any) => x.name)).toEqual(['c']);
    });
});

describe('replayCkpts', () => {
    it('replays the deltas up to a record, a delete removing the file', async () => {
        const { replayCkpts } = await import('../checkpoint-delta.js');
        const c = [
            { idbDelta: [{ name: 'a', content: '1' }, { name: 'b', content: '1' }], localDelta: [] },
            { idbDelta: [{ name: 'a', content: '2' }, { name: 'b', content: null }], localDelta: [{ name: 'x', content: 'l' }] },
        ];
        expect(replayCkpts(c, 0).idb).toEqual({ a: '1', b: '1' });
        expect(replayCkpts(c, 1)).toEqual({ idb: { a: '2' }, local: { x: 'l' } });
    });
});
