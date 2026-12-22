// merge3.ts — three-way merge of text by lines (diff3): what two sides changed from a common base.
// Changes that touch (overlap, or sit on adjacent lines) are one conflict unless both sides made the same change. Never guesses.
import { diffArrays } from 'diff';

export type Segment = string | { conflict: { base: string; ours: string; theirs: string } };
export interface Merge3 { segments: Segment[]; clean: boolean }
interface Hunk { start: number; end: number; lines: string[] }   // base lines [start, end) become `lines`

const lines = (t: string) => t.match(/[^\n]*\n|[^\n]+/g) ?? [];   // each line keeps its newline; no lookbehind (a SyntaxError in Safari < 16.4)

function hunks(base: string[], other: string[]): Hunk[] {
    const out: Hunk[] = []; let bi = 0, cur: Hunk | null = null;
    for (const part of diffArrays(base, other)) {
        const n = part.value.length;
        if (part.removed) { cur ??= { start: bi, end: bi, lines: [] }; cur.end = bi + n; bi += n; }
        else if (part.added) { cur ??= { start: bi, end: bi, lines: [] }; for (const l of part.value) cur.lines.push(l); }   // not push(...): a long added span is more arguments than a call takes
        else { if (cur) { out.push(cur); cur = null; } bi += n; }
    }
    if (cur) out.push(cur);
    return out;
}

export function mergeText(base: string, ours: string, theirs: string): Merge3 {
    if (ours === theirs) return { segments: [ours], clean: true };
    if (base === ours) return { segments: [theirs], clean: true };
    if (base === theirs) return { segments: [ours], clean: true };
    const bl = lines(base), A = hunks(bl, lines(ours)), B = hunks(bl, lines(theirs));
    const apply = (hs: Hunk[], from: number, to: number) => { let out = ''; let p = from; for (const h of hs) { out += bl.slice(p, h.start).join('') + h.lines.join(''); p = h.end; } return out + bl.slice(p, to).join(''); };
    const segments: Segment[] = []; let buf = '', pos = 0, i = 0, j = 0, clean = true;
    while (i < A.length || j < B.length) {
        const cs = Math.min(A[i]?.start ?? Infinity, B[j]?.start ?? Infinity);
        let ce = cs; const ah: Hunk[] = [], bh: Hunk[] = [];
        for (;;) {   // grow the cluster over every hunk, of either side, that touches it
            if (A[i] && A[i].start <= ce) { ah.push(A[i]); ce = Math.max(ce, A[i].end); i++; }
            else if (B[j] && B[j].start <= ce) { bh.push(B[j]); ce = Math.max(ce, B[j].end); j++; }
            else break;
        }
        buf += bl.slice(pos, cs).join('');
        const o = ah.length ? apply(ah, cs, ce) : '', t = bh.length ? apply(bh, cs, ce) : '';
        if (!bh.length) buf += o;
        else if (!ah.length) buf += t;
        else if (o === t) buf += o;
        else { if (buf) segments.push(buf); buf = ''; segments.push({ conflict: { base: bl.slice(cs, ce).join(''), ours: o, theirs: t } }); clean = false; }
        pos = ce;
    }
    buf += bl.slice(pos).join('');
    if (buf) segments.push(buf);
    return { segments, clean };
}

export type Pick = 'ours' | 'theirs' | 'both' | { text: string };
// The merged text, with each conflict settled by `pick(index of the conflict)`.
export function resolveSegments(segs: Segment[], pick: (n: number) => Pick): string {
    let n = 0;
    return segs.map(s => {
        if (typeof s === 'string') return s;
        const c = s.conflict, p = pick(n++);
        return p === 'ours' ? c.ours : p === 'theirs' ? c.theirs : p === 'both' ? (c.theirs ? nl(c.ours) + c.theirs : c.ours) : p.text;
    }).join('');
}
// The same text with git's conflict markers, for a file the user or the agent edits by hand.
export function withMarkers(segs: Segment[], ours = 'ours', theirs = 'theirs'): string {
    return segs.map(s => typeof s === 'string' ? s : `<<<<<<< ${ours}\n${nl(s.conflict.ours)}=======\n${nl(s.conflict.theirs)}>>>>>>> ${theirs}\n`).join('');
}
const nl = (t: string) => (t === '' || t.endsWith('\n') ? t : t + '\n');
