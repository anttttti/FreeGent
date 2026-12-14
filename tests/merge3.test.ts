import { mergeText, resolveSegments, withMarkers } from '../merge3.ts';

const L = (...l: string[]) => l.map(x => x + '\n').join('');
const base = L('a', 'b', 'c', 'd', 'e', 'f', 'g');

describe('mergeText', () => {
    it('merges a very long added span (push(...) of it would throw RangeError)', () => {
        const big = Array.from({ length: 200_000 }, (_, i) => `l${i}\n`).join('');
        const added = Array.from({ length: 140_000 }, (_, i) => `n${i}\n`).join('');
        const r = mergeText(big, 'first\n' + big.slice(big.indexOf('\n') + 1), big + added);
        expect(r.clean).toBe(true);
        expect(r.segments.join('')).toBe('first\n' + big.slice(big.indexOf('\n') + 1) + added);
    });
    it('takes a one-sided change, and the same change on both sides', () => {
        expect(mergeText(base, base, L('a', 'B', 'c', 'd', 'e', 'f', 'g'))).toEqual({ segments: [L('a', 'B', 'c', 'd', 'e', 'f', 'g')], clean: true });
        const same = L('a', 'X', 'c', 'd', 'e', 'f', 'g');
        expect(mergeText(base, same, same)).toEqual({ segments: [same], clean: true });
    });

    it('merges changes far apart, including inserts and deletes, in one clean pass', () => {
        const ours = L('a', 'B', 'c', 'd', 'e', 'f', 'g');                    // line 2 edited
        const theirs = L('a', 'b', 'c', 'd', 'e', 'g', 'h');                   // f deleted, h added
        expect(mergeText(base, ours, theirs)).toEqual({ segments: [L('a', 'B', 'c', 'd', 'e', 'g', 'h')], clean: true });
    });

    it('overlapping edits are one conflict with all three versions; the rest merges', () => {
        const ours = L('a', 'ours', 'c', 'd', 'e', 'F', 'g');
        const theirs = L('a', 'theirs', 'c', 'd', 'e', 'f', 'g', 'new');
        const r = mergeText(base, ours, theirs);
        expect(r.clean).toBe(false);
        expect(r.segments).toEqual([L('a'), { conflict: { base: L('b'), ours: L('ours'), theirs: L('theirs') } }, L('c', 'd', 'e', 'F', 'g', 'new')]);
    });

    it('adjacent changes conflict (as in git), and so do two different inserts at one spot', () => {
        expect(mergeText(base, L('a', 'B', 'c', 'd', 'e', 'f', 'g'), L('a', 'b', 'C', 'd', 'e', 'f', 'g')).clean).toBe(false);
        const r = mergeText(base, L('a', 'b', 'c', 'one', 'd', 'e', 'f', 'g'), L('a', 'b', 'c', 'two', 'd', 'e', 'f', 'g'));
        expect(r.segments).toEqual([L('a', 'b', 'c'), { conflict: { base: '', ours: L('one'), theirs: L('two') } }, L('d', 'e', 'f', 'g')]);
    });

    it('resolves each conflict by pick, or writes git markers', () => {
        const r = mergeText(base, L('a', 'o1', 'c', 'd', 'e', 'o2', 'g'), L('a', 't1', 'c', 'd', 'e', 't2', 'g'));
        expect(r.segments.filter(s => typeof s !== 'string')).toHaveLength(2);
        expect(resolveSegments(r.segments, n => n === 0 ? 'ours' : 'theirs')).toBe(L('a', 'o1', 'c', 'd', 'e', 't2', 'g'));
        expect(resolveSegments(r.segments, n => n === 0 ? 'both' : { text: L('mine') })).toBe(L('a', 'o1', 't1', 'c', 'd', 'e', 'mine', 'g'));
        expect(withMarkers(r.segments, 'main', 'feat')).toBe(L('a', '<<<<<<< main', 'o1', '=======', 't1', '>>>>>>> feat', 'c', 'd', 'e', '<<<<<<< main', 'o2', '=======', 't2', '>>>>>>> feat', 'g'));
    });

    it('works without a trailing newline, and from an empty base (two different new files conflict)', () => {
        expect(mergeText('x\ny', 'x\nY', 'x\ny')).toEqual({ segments: ['x\nY'], clean: true });
        expect(mergeText('', 'mine\n', 'theirs\n').segments).toEqual([{ conflict: { base: '', ours: 'mine\n', theirs: 'theirs\n' } }]);
    });
});

describe('resolveSegments "both"', () => {
    it('keeps the two versions on separate lines when ours has no trailing newline', () => {
        const r = mergeText('x\nkeep\n', 'x\nours', 'x\ntheirs\n');
        expect(r.clean).toBe(false);
        expect(resolveSegments(r.segments, () => 'both')).toBe('x\nours\ntheirs\n');
    });
});
