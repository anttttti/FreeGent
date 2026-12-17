// checkpoint-delta.ts — the arithmetic of workspace checkpoints, apart from where they are stored. Pure: no IndexedDB, no DOM.
//
// A checkpoint record holds the files it changed since the one before (idbDelta for browser storage, localDelta for the open local folder; content null = deleted).
// Restoring replays the deltas from the first record; past CKPT_MAX records the oldest two are folded into one.

export const CKPT_MAX = 100;
export function foldCheckpointDeltas(a: any, b: any): any {
    const fold = (x: any[], y: any[]) => {
        const last = new Map<string, any>();
        for (const f of [...x, ...y]) last.set(f.name, f);
        // A file whose last operation is a delete has nothing before the new start to delete from: it leaves the chain.
        return [...last.values()].filter(f => f.content !== null).map(f => ({ ...f, op: 'add' }));
    };
    // Local files of two different folders are not one history: a's local changes do not carry into a record of another folder.
    const sameFolder = (a.localFolder ?? null) === (b.localFolder ?? null);
    return { ...b, idbDelta: fold(a.idbDelta ?? [], b.idbDelta ?? []), localDelta: fold(sameFolder ? (a.localDelta ?? []) : [], b.localDelta ?? []) };
}

export function replayCkpts(ckpts: any, upto: any) {
    const idb = Object.create(null), local = Object.create(null);
    for (let i = 0; i <= upto && i < ckpts.length; i++) {
        for (const f of ckpts[i].idbDelta)   { if (f.content === null) delete idb[f.name];   else idb[f.name]   = f.content; }
        for (const f of ckpts[i].localDelta) { if (f.content === null) delete local[f.name]; else local[f.name] = f.content; }
    }
    return { idb, local };
}

/** The delta of one side (browser storage or the local folder) against the previous record's hashes: files new or changed, then files gone.
 *  `entries` carry the record to store (content, encoding…); `keep` names files that could not be read now and keep their old hash. */
export function ckptDelta(prevH: any, entries: Array<{ name: string; hash: string; rec: any }>, keep: string[] = []) {
    const hashes = Object.create(null), delta: any[] = [];
    for (const k of keep) if (prevH[k] !== undefined) hashes[k] = prevH[k];
    for (const { name, hash, rec } of entries) {
        hashes[name] = hash;
        const op = prevH[name] === undefined ? 'add' : prevH[name] !== hash ? 'modify' : null;
        if (op) delta.push({ name, ...rec, op });
    }
    for (const name of Object.keys(prevH)) if (!hashes[name]) delta.push({ name, content: null, op: 'delete' });
    return { delta, hashes };
}

/** The files (and the encoding of each) after replaying the deltas of records 0..upto; the encoding is absent for text. */
export function replayCkptState(ckpts: any[], upto: number) {
    const idbState = Object.create(null), idbEnc = Object.create(null), localState = Object.create(null), localEnc = Object.create(null);
    for (let i = 0; i <= upto; i++) {
        for (const f of ckpts[i].idbDelta) {
            if (f.content === null) { delete idbState[f.name]; delete idbEnc[f.name]; }
            else { idbState[f.name] = f.content; if (f.encoding) idbEnc[f.name] = f.encoding; else delete idbEnc[f.name]; }
        }
        for (const f of ckpts[i].localDelta) {
            if (f.content === null) { delete localState[f.name]; delete localEnc[f.name]; }
            else if (f.exact) { localState[f.name] = f.exact; localEnc[f.name] = 'base64'; }   // the bytes of a text file that does not re-encode to itself
            else { localState[f.name] = f.content; if (f.encoding) localEnc[f.name] = f.encoding; else delete localEnc[f.name]; }
        }
    }
    return { idbState, idbEnc, localState, localEnc };
}
