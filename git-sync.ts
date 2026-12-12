// git-sync.ts — moving a project's files to and from a GitHub branch: pull (fast-forward), switch branch, discard, stash.
// Nothing here merges. A pull that would overwrite a local change, or a branch that moved both ways, is refused with the list of paths, and
// the merge flow (or the user: commit, stash, discard) takes it from there. Remote blobs are fetched before the first file is written, so a
// network failure leaves the workspace as it was.
import { workspaceEpoch } from './exec-limits.js';
import { need, createBranch, b64, type GhCall } from './git-remote.js';
import { remoteFiles, remoteState, branchHead, statusOf, isClean, tracked, gitBlobSha, type GitBinding, type GitStatus, type LocalFile } from './git-project.js';

export interface Workspace { write(path: string, bytes: Uint8Array): Promise<void>; remove(path: string): Promise<void> }
type Files = Record<string, string>;

const b64decode = (s: string) => { try { return Uint8Array.from(atob(s), c => c.charCodeAt(0)); } catch { throw new Error('a file from the remote is not valid base64'); } };
export async function fetchBlob(call: GhCall, repo: string, sha: string): Promise<Uint8Array> {
    const j = await need(call, 'GET', `/repos/${repo}/git/blobs/${sha}`);
    if (j.encoding !== 'base64') throw new Error(`GitHub sent blob ${sha.slice(0, 7)} as ${j.encoding}`);
    return b64decode(j.content);
}

// Text goes into the workspace as text (what the editor and the agent read), anything else as base64.
export function isText(bytes: Uint8Array): boolean { if (bytes.includes(0)) return false; try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch { return false; } }
export async function workspaceWriter(): Promise<Workspace> {
    const ws: any = await import('./workspace.js');
    // Stamped with the project the panel was opened on: a pull or merge that outlasts a Clear or Import is refused instead of bringing the old files into the new project
    // (the same guard the agent's tools have; harness review of 613053c).
    const epoch = workspaceEpoch();
    return {
        write: (p, bytes) => isText(bytes) ? ws.agentWriteFile(p, new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes), null, { epoch }) : ws.agentWriteFile(p, b64(bytes), 'base64', { epoch }),
        remove: p => ws.agentDeleteFile(p, { epoch }),
    };
}

// What turns `from` into `to`.
export const delta = (from: Files, to: Files) => ({
    put: Object.keys(to).filter(p => from[p] !== to[p]),        // added or changed
    del: Object.keys(from).filter(p => tracked(p) && !(p in to)),
});

// Make the workspace files in `put` match `to` (skipping those already right) and remove `del`; blobs first, then writes.
async function materialise(call: GhCall, repo: string, to: Files, put: string[], del: string[], local: Record<string, LocalFile>, ws: Workspace): Promise<void> {
    const need_ = put.filter(p => local[p]?.sha !== to[p]);
    const blobs = new Map<string, Uint8Array>();
    for (const p of need_) blobs.set(p, await fetchBlob(call, repo, to[p]));
    for (const [p, bytes] of blobs) await ws.write(p, bytes);
    for (const p of del) if (p in local) await ws.remove(p);
}

export type PullResult =
    | { ok: true; binding: GitBinding; upToDate: boolean; changed: string[] }
    | { ok: false; reason: 'diverged' | 'remote-behind' | 'conflicts'; conflicts?: string[] };

// Fast-forward the project to the remote head. Local edits to other files stay (they remain changes against the new base).
export async function pull(call: GhCall, b: GitBinding, local: Record<string, LocalFile>, ws: Workspace): Promise<PullResult> {
    const st = await remoteState(call, b);
    if (st.relation === 'same') return { ok: true, binding: b, upToDate: true, changed: [] };
    if (st.relation !== 'remote-ahead') return { ok: false, reason: st.relation };
    const to = await remoteFiles(call, b.repo, st.head), { put, del } = delta(b.files, to);
    const conflicts = [...put, ...del].filter(p => { const l = local[p]?.sha; return l !== b.files[p] && l !== to[p]; }).sort();
    if (conflicts.length) return { ok: false, reason: 'conflicts', conflicts };
    await materialise(call, b.repo, to, put, del, local, ws);
    return { ok: true, binding: { ...b, base: st.head, files: to }, upToDate: false, changed: [...put, ...del].sort() };
}

export type CheckoutResult = { ok: true; binding: GitBinding } | { ok: false; reason: 'dirty'; status: GitStatus } | { ok: false; reason: 'missing' };

// Switch the project to another branch. Refused while there are local changes (stash or commit first).
export async function checkout(call: GhCall, b: GitBinding, local: Record<string, LocalFile>, branch: string, ws: Workspace): Promise<CheckoutResult> {
    const status = statusOf(b.files, local);
    if (!isClean(status)) return { ok: false, reason: 'dirty', status };
    const head = await branchHead(call, b.repo, branch);
    if (!head) return { ok: false, reason: 'missing' };
    const to = head === b.base ? b.files : await remoteFiles(call, b.repo, head), { put, del } = delta(b.files, to);
    await materialise(call, b.repo, to, put, del, local, ws);
    return { ok: true, binding: { ...b, branch, base: head, files: to } };
}

// A new branch at the current base. Local changes stay as they are: they are now changes against the new branch.
export async function branchFromHere(call: GhCall, b: GitBinding, name: string): Promise<GitBinding> {
    await createBranch(call, b.repo, name, b.base);
    return { ...b, branch: name };
}

// Put changed files back to the base: modified and deleted files from their base blob, added files removed.
export async function discard(call: GhCall, b: GitBinding, status: GitStatus, ws: Workspace, only?: string[]): Promise<string[]> {
    const pick = only ? new Set(only) : null, ok = (p: string) => !pick || pick.has(p);
    const restore = [...status.modified, ...status.deleted].filter(ok), drop = status.added.filter(ok);
    const blobs = new Map<string, Uint8Array>();
    for (const p of restore) blobs.set(p, await fetchBlob(call, b.repo, b.files[p]));
    for (const [p, bytes] of blobs) await ws.write(p, bytes);
    for (const p of drop) await ws.remove(p);
    return [...restore, ...drop].sort();
}

// ── Stash: local changes set aside in this browser, the files put back to the base ──────────────
export interface KV { get(k: string): Promise<any>; set(k: string, v: any): Promise<void>; del(k: string): Promise<void>; keys(prefix: string): Promise<string[]> }
export interface StashEntry { id: string; created: number; branch: string; base: string; message: string;
    changes: Record<string, string | null>;      // path -> new content (base64), null = deleted
    baseShas: Record<string, string | null> }    // path -> the base blob it was changed from, null = it was added

export function idbKv(dbName = 'fg-git'): KV {
    const open = () => new Promise<IDBDatabase>((res, rej) => { const r = indexedDB.open(dbName, 1); r.onupgradeneeded = () => r.result.createObjectStore('kv'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
    // A write is complete when its transaction is (a quota failure aborts it after the request succeeded); a read when its request is.
    const run = async <T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>) => { const db = await open(); try { return await new Promise<T>((res, rej) => { const tx = db.transaction('kv', mode), q = f(tx.objectStore('kv')); q.onerror = () => rej(q.error); tx.onabort = () => rej(tx.error ?? q.error); if (mode === 'readwrite') tx.oncomplete = () => res(q.result); else q.onsuccess = () => res(q.result); }); } finally { db.close(); } };
    return {
        get: k => run('readonly', s => s.get(k)),
        set: async (k, v) => { await run('readwrite', s => s.put(v, k)); },
        del: async k => { await run('readwrite', s => s.delete(k)); },
        keys: async prefix => (await run('readonly', s => s.getAllKeys())).map(String).filter(k => k.startsWith(prefix)),
    };
}

export async function stashList(store: KV, projectId: string): Promise<StashEntry[]> {
    const out: StashEntry[] = [];
    for (const k of await store.keys(`stash/${projectId}/`)) { const v = await store.get(k); if (v) out.push(v); }
    return out.sort((a, c) => c.created - a.created);
}

const STASH_MAX_CHARS = 28_000_000;   // base64 characters, about 21 MB of files
export async function stashSave(store: KV, projectId: string, call: GhCall, b: GitBinding, status: GitStatus, local: Record<string, LocalFile>, ws: Workspace, message = ''): Promise<StashEntry | null> {
    if (isClean(status)) return null;
    const changes: StashEntry['changes'] = {}, baseShas: StashEntry['baseShas'] = {};
    for (const p of [...status.added, ...status.modified]) { changes[p] = b64(local[p].bytes); baseShas[p] = b.files[p] ?? null; }
    for (const p of status.deleted) { changes[p] = null; baseShas[p] = b.files[p]; }
    // A stash lives in IndexedDB as base64, with no expiry: a very large one is refused before anything is touched (R13-G3); the changes stay where they are.
    const _stashChars = Object.values(changes).reduce((n, v) => n + (v?.length ?? 0), 0);
    if (_stashChars > STASH_MAX_CHARS) throw new Error(`The changes are about ${Math.round(_stashChars * 0.75 / 1048576)} MB; a stash holds at most ${Math.round(STASH_MAX_CHARS * 0.75 / 1048576)} MB. Commit them to a branch instead.`);
    const entry: StashEntry = { id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`, created: Date.now(), branch: b.branch, base: b.base, message, changes, baseShas };
    await store.set(`stash/${projectId}/${entry.id}`, entry);   // saved before anything is touched
    await discard(call, b, status, ws);
    return entry;
}

export type PopResult = { ok: true; paths: string[] } | { ok: false; reason: 'missing' | 'conflicts'; conflicts?: string[] };
// Re-apply a stash. A path whose base blob changed since (a pull), or that has local edits now, is a conflict; nothing is written then.
// A path that already holds the stash's content is not an edit: a pop whose write failed halfway can be run again (codex A44).
export async function stashPop(store: KV, projectId: string, b: GitBinding, local: Record<string, LocalFile>, ws: Workspace, id: string): Promise<PopResult> {
    const key = `stash/${projectId}/${id}`, e: StashEntry | undefined = await store.get(key);
    if (!e) return { ok: false, reason: 'missing' };
    const applied = async (p: string, v: string | null) => v === null ? !(p in local) : local[p]?.sha === await gitBlobSha(b64decode(v));
    const conflicts: string[] = [];
    for (const [p, v] of Object.entries(e.changes))
        if ((b.files[p] ?? null) !== e.baseShas[p] || ((local[p]?.sha ?? undefined) !== (b.files[p] ?? undefined) && !await applied(p, v))) conflicts.push(p);
    conflicts.sort();
    if (conflicts.length) return { ok: false, reason: 'conflicts', conflicts };
    for (const [p, v] of Object.entries(e.changes)) if (v !== null) await ws.write(p, b64decode(v));
    for (const [p, v] of Object.entries(e.changes)) if (v === null && p in local) await ws.remove(p);
    await store.del(key);
    return { ok: true, paths: Object.keys(e.changes).sort() };
}
export const stashDrop = (store: KV, projectId: string, id: string) => store.del(`stash/${projectId}/${id}`);
