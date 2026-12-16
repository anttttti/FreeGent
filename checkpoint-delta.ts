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
