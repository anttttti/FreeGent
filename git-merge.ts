// git-merge.ts — merging two versions of a project: (1) bringing the remote branch's new commits into the working tree while keeping
// the user's edits (`mergePull`, no commit involved), (2) merging one branch into another on GitHub (`mergeBranches`): the server's own
// merge when it can, else a three-way merge here and a two-parent commit.
// Both are two-phase: a call with unresolved conflicts changes nothing and returns them; the same call with `resolutions` finishes it.
import { need, refPath, withTrailers, type GhCall, type PushArgs } from './git-remote.js';
import { remoteTree, remoteState, branchHead, type GitBinding, type LocalFile } from './git-project.js';
import { delta, fetchBlob, isText, type Workspace } from './git-sync.js';
import { mergeText, resolveSegments, type Segment } from './merge3.js';

export type Resolution = 'ours' | 'theirs' | { text: string };
export interface ConflictInfo { path: string; kind: 'text' | 'binary' | 'delete-edit'; segments?: Segment[] }
type Bytes = Uint8Array | null;
type FileMerge = { kind: 'ours' } | { kind: 'theirs' } | { kind: 'same' } | { kind: 'merged'; text: string } | { kind: 'conflict'; info: Omit<ConflictInfo, 'path'> };

const same = (a: Bytes, b: Bytes) => a === b || (!!a && !!b && a.length === b.length && a.every((x, i) => x === b[i]));
export const dec = (b: Bytes) => new TextDecoder('utf-8', { ignoreBOM: true }).decode(b ?? new Uint8Array());
export const enc = (s: string) => new TextEncoder().encode(s);

// What to do with one file that both sides touched. `ours`/`theirs` null = the file is deleted there; `base` null = it did not exist.
export function mergeFile(base: Bytes, ours: Bytes, theirs: Bytes): FileMerge {
    if (same(ours, theirs)) return { kind: 'same' };
    if (same(base, ours)) return { kind: 'theirs' };
    if (same(base, theirs)) return { kind: 'ours' };
    if (ours === null || theirs === null) return { kind: 'conflict', info: { kind: 'delete-edit' } };
    if (![base, ours, theirs].every(b => b === null || isText(b))) return { kind: 'conflict', info: { kind: 'binary' } };
    const m = mergeText(dec(base), dec(ours), dec(theirs));
    return m.clean ? { kind: 'merged', text: m.segments.join('') } : { kind: 'conflict', info: { kind: 'text', segments: m.segments } };
}

// The bytes a resolution chooses, or the reason there is none yet. For a text conflict `{ text }` is the settled file (see resolveSegments).
function settle(f: FileMerge, ours: Bytes, theirs: Bytes, r: Resolution | undefined): { bytes: Bytes } | { conflict: Omit<ConflictInfo, 'path'> } {
    if (f.kind === 'same' || f.kind === 'ours') return { bytes: ours };
    if (f.kind === 'theirs') return { bytes: theirs };
    if (f.kind === 'merged') return { bytes: enc(f.text) };
    if (r === 'ours') return { bytes: ours };
    if (r === 'theirs') return { bytes: theirs };
    if (r && typeof r === 'object' && typeof r.text === 'string') return { bytes: enc(r.text) };
    return { conflict: f.info };
}
export { resolveSegments };

export type MergePullResult =
    | { ok: true; binding: GitBinding; upToDate: boolean; changed: string[] }
    | { ok: false; reason: 'diverged' | 'remote-behind' }
    | { ok: false; reason: 'conflicts'; conflicts: ConflictInfo[] };

// Fast-forward the base to the remote head, merging the remote's changes into files the user also edited. Edits to other files stay.
// A file the user changed and the remote did not is not touched; one the remote changed and the user did not is simply updated.
export async function mergePull(call: GhCall, b: GitBinding, local: Record<string, LocalFile>, ws: Workspace, resolutions: Record<string, Resolution> = {}): Promise<MergePullResult> {
    const st = await remoteState(call, b);
    if (st.relation === 'same') return { ok: true, binding: b, upToDate: true, changed: [] };
    if (st.relation !== 'remote-ahead') return { ok: false, reason: st.relation };
    const to = (await remoteTree(call, b.repo, st.head)).files, { put, del } = delta(b.files, to);
    const writes = new Map<string, Bytes>(), conflicts: ConflictInfo[] = [];
    for (const p of [...put, ...del].sort()) {
        const l = local[p], lsha = l?.sha, tsha: string | undefined = to[p];
        if (lsha === tsha) continue;                                           // already what the remote has
        if (lsha === b.files[p]) { writes.set(p, tsha ? await fetchBlob(call, b.repo, tsha) : null); continue; }   // the user did not touch it
        const theirs = tsha ? await fetchBlob(call, b.repo, tsha) : null, base = b.files[p] ? await fetchBlob(call, b.repo, b.files[p]) : null, ours = l ? l.bytes : null;
        const r = settle(mergeFile(base, ours, theirs), ours, theirs, resolutions[p]);
        if ('conflict' in r) conflicts.push({ path: p, ...r.conflict }); else if (!same(r.bytes, ours)) writes.set(p, r.bytes);
    }
    if (conflicts.length) return { ok: false, reason: 'conflicts', conflicts };
    for (const [p, bytes] of writes) if (bytes) await ws.write(p, bytes);
    for (const [p, bytes] of writes) if (!bytes && local[p]) await ws.remove(p);
    return { ok: true, binding: { ...b, base: st.head, files: to }, upToDate: false, changed: [...writes.keys()].sort() };
}

export type MergeBranchesResult =
    | { ok: true; sha: string | null; how: 'server' | 'client' | 'up-to-date' }
    | { ok: false; reason: 'conflicts'; conflicts: ConflictInfo[] }
    | { ok: false; reason: 'moved' | 'missing-branch' };

// Merge branch `from` into `into` on GitHub. `resolutions` settles the conflicts a first call returned.
export async function mergeBranches(call: GhCall, repo: string, into: string, from: string, opts: { message?: string; resolutions?: Record<string, Resolution> } & Pick<PushArgs, 'author' | 'committer' | 'coAuthors'> = {}): Promise<MergeBranchesResult> {
    const message = opts.message || `Merge ${from} into ${into}`;
    const srv = await call('POST', `/repos/${repo}/merges`, { base: into, head: from, commit_message: withTrailers(message, opts.coAuthors) });
    if (srv.status === 204) return { ok: true, sha: null, how: 'up-to-date' };
    if (srv.status === 201) return { ok: true, sha: srv.json.sha, how: 'server' };
    if (srv.status === 404) return { ok: false, reason: 'missing-branch' };
    if (srv.status !== 409) throw new Error(`GitHub merge failed (${srv.status}): ${String(srv.json?.message ?? '').slice(0, 200)}`);

    const [ours, theirs] = [await branchHead(call, repo, into), await branchHead(call, repo, from)];
    if (!ours || !theirs) return { ok: false, reason: 'missing-branch' };
    const cmp = await need(call, 'GET', `/repos/${repo}/compare/${ours}...${theirs}`);
    const baseCommit: string | undefined = cmp.merge_base_commit?.sha;
    if (!baseCommit) throw new Error(`${from} and ${into} share no history, so GitHub cannot say what changed on each side. Merge them on GitHub, or rebase one onto the other.`);   // the compare answer has no merge base for unrelated histories
    const [{ files: bf, modes: bm }, { files: of, modes: om }, { files: tf, modes: tm }] = [await remoteTree(call, repo, baseCommit), await remoteTree(call, repo, ours), await remoteTree(call, repo, theirs)];
    // A file written by the merge keeps its mode: an executable stays one and a symlink stays a link. The side whose file is taken decides; a merged text keeps ours, unless only theirs changed the mode.
    const blob = (sha: string | undefined) => sha ? fetchBlob(call, repo, sha) : Promise.resolve(null);
    const entries: { path: string; mode: string; type: 'blob'; sha: string | null }[] = [], conflicts: ConflictInfo[] = [], pending: { path: string; text: string; mode: string }[] = [];
    for (const p of [...new Set([...Object.keys(of), ...Object.keys(tf)])].sort()) {
        if (of[p] === tf[p]) continue;
        if (of[p] === bf[p]) { entries.push({ path: p, mode: tm[p] ?? '100644', type: 'blob', sha: tf[p] ?? null }); continue; }   // only theirs changed it
        if (tf[p] === bf[p]) continue;                                                                                      // only ours did
        const [b, o, t] = [await blob(bf[p]), await blob(of[p]), await blob(tf[p])];
        const f = mergeFile(b, o, t), r = settle(f, o, t, opts.resolutions?.[p]);
        if ('conflict' in r) { conflicts.push({ path: p, ...r.conflict }); continue; }
        if (same(r.bytes, o)) continue;
        if (r.bytes === null) entries.push({ path: p, mode: '100644', type: 'blob', sha: null });
        else if (same(r.bytes, t) && tf[p]) entries.push({ path: p, mode: tm[p] ?? '100644', type: 'blob', sha: tf[p] });   // their file as it is: binary included
        else pending.push({ path: p, text: dec(r.bytes), mode: (om[p] === bm[p] ? tm[p] : om[p]) ?? '100644' });                                                        // a merged or hand-resolved text
    }
    if (conflicts.length) return { ok: false, reason: 'conflicts', conflicts };
    for (const { path, text, mode } of pending) entries.push({ path, mode, type: 'blob', sha: (await need(call, 'POST', `/repos/${repo}/git/blobs`, { content: text, encoding: 'utf-8' })).sha });
    const oursCommit = await need(call, 'GET', `/repos/${repo}/git/commits/${ours}`);
    // Nothing to change in their favour (every conflict kept ours): the tree is ours as it is, and GitHub refuses an empty tree list.
    const tree = entries.length ? await need(call, 'POST', `/repos/${repo}/git/trees`, { base_tree: oursCommit.tree.sha, tree: entries }) : { sha: oursCommit.tree.sha };
    const commit = await need(call, 'POST', `/repos/${repo}/git/commits`, { message: withTrailers(message, opts.coAuthors), tree: tree.sha, parents: [ours, theirs],
        ...(opts.author ? { author: opts.author } : {}), ...(opts.committer ? { committer: opts.committer } : {}) });
    const upd = await call('PATCH', `/repos/${repo}/git/refs/heads/${refPath(into)}`, { sha: commit.sha, force: false });
    if (upd.status === 422) return { ok: false, reason: 'moved' };
    if (upd.status < 200 || upd.status >= 300) throw new Error(`GitHub refused the branch update (${upd.status}): ${String(upd.json?.message ?? '').slice(0, 200)}`);
    return { ok: true, sha: commit.sha, how: 'client' };
}
