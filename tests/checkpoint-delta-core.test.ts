import { describe, it, expect } from 'vitest';
import { ckptDelta, replayCkptState } from '../checkpoint-delta';

describe('ckptDelta', () => {
    it('lists added, modified and deleted files; keeps the hash of an unreadable one', () => {
        const prev = Object.assign(Object.create(null), { a: '1', b: '2', c: '3', d: '4' });
        const { delta, hashes } = ckptDelta(prev, [
            { name: 'a', hash: '1', rec: { content: 'same' } },
            { name: 'b', hash: '9', rec: { content: 'new', encoding: 'base64' } },
            { name: 'e', hash: '5', rec: { content: 'fresh' } },
        ], ['d']);
        expect(delta.map(f => `${f.name}:${f.op}`).sort()).toEqual(['b:modify', 'c:delete', 'e:add']);
        expect(delta.find(f => f.name === 'b').encoding).toBe('base64');
        expect(hashes.d).toBe('4');
    });
    it('a file named toString is new, not seen', () => {
        expect(ckptDelta(Object.create(null), [{ name: 'toString', hash: 'x', rec: { content: 'c' } }]).delta[0].op).toBe('add');
    });
});

describe('replayCkptState', () => {
    it('replays deltas with encodings and exact bytes', () => {
        const ck = [
            { idbDelta: [{ name: 'i', content: 'AA', encoding: 'base64' }], localDelta: [{ name: 'l', content: 't', exact: 'QQ==' }] },
            { idbDelta: [{ name: 'i', content: null }], localDelta: [] },
        ];
        const s0 = replayCkptState(ck, 0), s1 = replayCkptState(ck, 1);
        expect(s0.idbEnc.i).toBe('base64');
        expect(s0.localState.l).toBe('QQ==');
        expect(s1.idbState.i).toBeUndefined();
    });
});
