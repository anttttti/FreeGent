// git-project.ts — a project's link to a GitHub branch, and what differs: local status, remote state, advancing the base after a push.
// There are no local commits. The base is the remote commit the project was last in step with, plus the blob sha of every file in it; a
// file's git blob sha is computed locally, so status needs no network and "changed" means exactly what git would call changed.
import { need, refPath, type GhCall } from './git-remote.js';
import { isCredentialPath } from '../secret-egress.js';

export interface GitBinding { repo: string; branch: string; base: string; files: Record<string, string>; identity?: 'own' | 'shared' }
export interface GitStatus { added: string[]; modified: string[]; deleted: string[] }
export interface LocalFile { bytes: Uint8Array; sha: string }

// Not part of a project's repo: the imported local-folder snapshot, dependencies, git's own directory, FreeGent's state, and credential files (.env, keys:
// the cloud sync leaves them out the same way, workspace.ts; a commit or pull of them would send or overwrite a secret).
export const IGNORED = /^local\/|(^|\/)(node_modules|\.git|\.freegent)\//;
export const tracked = (path: string) => !IGNORED.test(path) && !isCredentialPath(path);

export async function gitBlobSha(bytes: Uint8Array): Promise<string> {
    const head = new TextEncoder().encode(`blob ${bytes.length}\0`);
    const buf = new Uint8Array(head.length + bytes.length);
    buf.set(head); buf.set(bytes, head.length);
    // A page served over plain HTTP (a LAN address) has no crypto.subtle: the Git panel would fail on its first hash (R95b-2).
    const digest = crypto.subtle ? new Uint8Array(await crypto.subtle.digest('SHA-1', buf)) : sha1Js(buf);
    return [...digest].map(b => b.toString(16).padStart(2, '0')).join('');
}

export function sha1Js(data: Uint8Array): Uint8Array {
    const h = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    const n = data.length, padded = new Uint8Array(((n + 9 + 63) >> 6) << 6);
    padded.set(data); padded[n] = 0x80;
    const dv = new DataView(padded.buffer);
    dv.setUint32(padded.length - 8, Math.floor(n / 0x20000000)); dv.setUint32(padded.length - 4, (n << 3) >>> 0);
    const w = new Uint32Array(80), rol = (x: number, k: number) => (x << k) | (x >>> (32 - k));
    for (let off = 0; off < padded.length; off += 64) {
        for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
        for (let i = 16; i < 80; i++) w[i] = rol(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
        let [a, b, c, d, e] = h;
        for (let i = 0; i < 80; i++) {
            const [f, k] = i < 20 ? [(b & c) | (~b & d), 0x5A827999] : i < 40 ? [b ^ c ^ d, 0x6ED9EBA1] : i < 60 ? [(b & c) | (b & d) | (c & d), 0x8F1BBCDC] : [b ^ c ^ d, 0xCA62C1D6];
            const t = (rol(a, 5) + f + e + k + w[i]) | 0;
            e = d; d = c; c = rol(b, 30); b = a; a = t;
        }
        h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0; h[4] = (h[4] + e) | 0;
    }
    const out = new Uint8Array(20), o = new DataView(out.buffer);
    h.forEach((v, i) => o.setUint32(i * 4, v >>> 0));
    return out;
}

export async function snapshot(files: Record<string, Uint8Array>): Promise<Record<string, LocalFile>> {
    const out: Record<string, LocalFile> = {};
    for (const [path, bytes] of Object.entries(files)) if (tracked(path)) out[path] = { bytes, sha: await gitBlobSha(bytes) };
    return out;
}

export function statusOf(base: Record<string, string>, local: Record<string, LocalFile>): GitStatus {
    const st: GitStatus = { added: [], modified: [], deleted: [] };
    for (const [p, f] of Object.entries(local)) { if (!Object.hasOwn(base, p)) st.added.push(p); else if (base[p] !== f.sha) st.modified.push(p); }
    for (const p of Object.keys(base)) if (tracked(p) && !Object.hasOwn(local, p)) st.deleted.push(p);
    for (const k of Object.keys(st) as (keyof GitStatus)[]) st[k].sort();
    return st;
}
export const isClean = (s: GitStatus) => !s.added.length && !s.modified.length && !s.deleted.length;

// The `changes` argument of pushCommit; `only` commits a chosen subset of the changed files.
export function pushChanges(st: GitStatus, local: Record<string, LocalFile>, only?: string[]): Record<string, Uint8Array | null> {
    const pick = only ? new Set(only) : null, out: Record<string, Uint8Array | null> = {};
    for (const p of [...st.added, ...st.modified]) if (!pick || pick.has(p)) out[p] = local[p].bytes;
    for (const p of st.deleted) if (!pick || pick.has(p)) out[p] = null;
    return out;
}

// The base after pushing those changes as commit `sha`: the old base with the pushed files' shas applied.
export function advance(b: GitBinding, sha: string, changes: Record<string, Uint8Array | null>, local: Record<string, LocalFile>): GitBinding {
    const files = { ...b.files };
    for (const [p, v] of Object.entries(changes)) { if (v === null) delete files[p]; else files[p] = local[p].sha; }
    return { ...b, base: sha, files };
}

// path -> blob sha of every tracked file in a commit, and the mode of each one that is not a plain file (an executable, a symlink).
export async function remoteTree(call: GhCall, repo: string, commit: string): Promise<{ files: Record<string, string>; modes: Record<string, string> }> {
    const c = await need(call, 'GET', `/repos/${repo}/git/commits/${commit}`);
    const t = await need(call, 'GET', `/repos/${repo}/git/trees/${c.tree.sha}?recursive=1`);
    if (t.truncated) throw new Error('This repository is too large to list through the GitHub API (over 100,000 files or 7 MB of tree)');
    const files: Record<string, string> = {}, modes: Record<string, string> = {};
    for (const e of t.tree) if (e.type === 'blob' && tracked(e.path)) { files[e.path] = e.sha; if (typeof e.mode === 'string' && e.mode !== '100644') modes[e.path] = e.mode; }
    return { files, modes };
}
export async function remoteFiles(call: GhCall, repo: string, commit: string): Promise<Record<string, string>> {
    return (await remoteTree(call, repo, commit)).files;
}

export async function branchHead(call: GhCall, repo: string, branch: string): Promise<string | null> {
    const r = await call('GET', `/repos/${repo}/git/ref/heads/${refPath(branch)}`);
    if (r.status === 404) return null;
    if (r.status < 200 || r.status >= 300) throw new Error(`GitHub could not read ${branch} (${r.status})`);
    return r.json.object.sha;
}

// Link a project to a branch: the base is the branch head as it is now. Status then shows every difference from it.
export async function bindBranch(call: GhCall, repo: string, branch: string, identity?: 'own' | 'shared'): Promise<GitBinding> {
    const head = await branchHead(call, repo, branch);
    if (!head) throw new Error(`Branch ${branch} does not exist in ${repo}`);
    return { repo, branch, base: head, files: await remoteFiles(call, repo, head), ...(identity ? { identity } : {}) };
}

export interface RemoteState { head: string; relation: 'same' | 'remote-ahead' | 'remote-behind' | 'diverged'; remoteAhead: number; remoteBehind: number; changed: { path: string; status: string }[] }
// Where the remote branch is relative to the base. remoteAhead: commits there that the base lacks; remoteBehind: commits in the base the branch no
// longer has (it was reset). Both nonzero = diverged. `changed` is GitHub's file list for base...head (it stops at 300 files).
export async function remoteState(call: GhCall, b: GitBinding): Promise<RemoteState> {
    const head = await branchHead(call, b.repo, b.branch);
    if (!head) throw new Error(`Branch ${b.branch} no longer exists in ${b.repo}`);
    if (head === b.base) return { head, relation: 'same', remoteAhead: 0, remoteBehind: 0, changed: [] };
    const c = await need(call, 'GET', `/repos/${b.repo}/compare/${b.base}...${head}`);
    const remoteAhead = c.ahead_by ?? 0, remoteBehind = c.behind_by ?? 0;
    return { head, remoteAhead, remoteBehind, changed: (c.files ?? []).map((f: any) => ({ path: f.filename, status: f.status })),
        relation: remoteAhead && remoteBehind ? 'diverged' : remoteAhead ? 'remote-ahead' : remoteBehind ? 'remote-behind' : 'same' };
}

// The key of the open project: its name, percent-encoded, so two names never share a key (a slug made every Japanese, Arabic or Cyrillic name `project` and
// "Release 1.0" and "Release 1-0" one key, and the second project inherited the first one's GitHub link and stashes: codex A47). A name that is already
// lower-case letters, digits and hyphens keeps the key it had. Clearing the project removes this binding (workspace.ts).
export function projectKey(): string {
    const name = (document.getElementById('project-name-input') as HTMLInputElement | null)?.value?.trim() || (() => { try { return localStorage.getItem('fg_project_name') || ''; } catch { return ''; } })();
    // 'Project' is the name Save and Export fill in for an unnamed project: it keeps the key the unnamed project had (its link and stashes did not vanish with the first Save).
    const enc = name && name !== 'Project' ? encodeURIComponent(name.normalize('NFC')) : 'project';
    // A project linked before keys were percent-encoded keeps its link and stashes under the old slug until it is unlinked.
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    try { if (slug && slug !== enc && !localStorage.getItem(key(enc)) && localStorage.getItem(key(slug))) return slug; } catch {}
    return enc;
}

// The binding lives with the project, in this browser.
const key = (projectId: string) => `fg_git_binding_${projectId}`;
// The same shape link() accepts: a stored binding that was edited by hand or by another page is not used to build API paths.
export const validRepo = (repo: string): boolean => /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.split('/').some(s => /^\.+$/.test(s));
export function loadBinding(projectId: string): GitBinding | null {
    try { const v = JSON.parse(localStorage.getItem(key(projectId)) || 'null'); return v && typeof v.repo === 'string' && validRepo(v.repo) && typeof v.base === 'string' && v.files && typeof v.files === 'object' ? v : null; } catch { return null; }
}
export function saveBinding(projectId: string, b: GitBinding | null): void {
    try { if (b) localStorage.setItem(key(projectId), JSON.stringify(b)); else localStorage.removeItem(key(projectId)); }
    catch (e: any) { console.warn('[git] the link to the repository could not be saved (storage full?); the next status may list files that were already pushed:', e?.message); }   // said, not swallowed (T3)
}

// The project's files as the workspace holds them (not the imported local/ folder).
export async function workspaceBytes(): Promise<Record<string, Uint8Array>> {
    const ws: any = await import('../workspace.js');
    const out: Record<string, Uint8Array> = {};
    for (const f of await ws.agentListFiles()) if (f.name && !String(f.name).endsWith('/') && tracked(f.name) && !f.isLocal) out[f.name] = await ws.agentReadFileBytes(f.name);
    return out;
}
