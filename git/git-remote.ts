// git-remote.ts — commits, pushes and branches against the GitHub REST API (no git engine: project files are local).
// `call` does one API request (the page's GitHub fetch: direct with the user's own token, or through the Worker, which
// injects the shared one). Everything here is a function of `call`, so it is tested with a stub.

export type GhCall = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: any }>;
export interface Person { name: string; email: string }
export interface PushArgs {
    call: GhCall; repo: string; branch: string;
    changes: Record<string, string | Uint8Array | null>;   // path -> new content, or null = delete
    message: string; author?: Person; committer?: Person; coAuthors?: Person[];
    expectedParent?: string;   // the commit the changes were made against: a branch that has moved since is reported, not built on
}
export type PushResult = { ok: true; sha: string; previous: string | null } | { ok: false; reason: 'moved' | 'missing-branch'; head?: string };

// A branch name as URL path segments: encodeURI leaves # and ? alone, which cut the path short.
// A "." or ".." segment survives encoding and URL normalization would climb out of the repository's path with the token attached (R97-2); git refuses them in a ref name too.
export const refPath = (branch: string) => {
    const parts = branch.split('/');
    if (parts.some(s => s === '.' || s === '..')) throw new Error(`Not a branch name: ${JSON.stringify(branch).slice(0, 80)}`);
    return parts.map(encodeURIComponent).join('/');
};
const ok = (r: { status: number }) => r.status >= 200 && r.status < 300;
export async function need(call: GhCall, method: string, path: string, body?: unknown) {
    const r = await call(method, path, body);
    if (!ok(r)) throw new Error(`GitHub ${method} ${path.replace(/^\/repos\/[^/]+\/[^/]+/, '')} failed (${r.status}): ${String(r.json?.message ?? '').slice(0, 200)}`);
    return r.json;
}
const trailers = (people: Person[] = []) => people.map(p => `Co-authored-by: ${p.name} <${p.email}>`).join('\n');
export const withTrailers = (message: string, people?: Person[]) => (people?.length ? `${message.trimEnd()}\n\n${trailers(people)}` : message);

export function b64(bytes: Uint8Array): string {
    let s = ''; for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

// One commit on top of `branch`: blobs for the changed files, a tree over the head's tree, a commit, then a plain
// (never forced) ref update. If the branch moved meanwhile GitHub refuses the update and the caller merges instead.
export async function pushCommit(a: PushArgs): Promise<PushResult> {
    const { call, repo, branch } = a;
    const head = await call('GET', `/repos/${repo}/git/ref/heads/${refPath(branch)}`);
    if (head.status === 404) return { ok: false, reason: 'missing-branch' };
    if (!ok(head)) throw new Error(`GitHub could not read ${branch} (${head.status})`);
    const parent: string = head.json.object.sha;
    if (a.expectedParent && parent !== a.expectedParent) return { ok: false, reason: 'moved', head: parent };
    const parentCommit = await need(call, 'GET', `/repos/${repo}/git/commits/${parent}`);
    const entries: any[] = [];
    // A file that already exists keeps its mode (an executable stays one): the workspace does not track modes, and every push wrote 100644. A tree too large for one answer, or an
    // answer that fails, leaves the default for the paths it did not name.
    const modes = new Map<string, string>();
    if (Object.values(a.changes).some(c => c !== null)) {
        try {
            const listing = await call('GET', `/repos/${repo}/git/trees/${parentCommit.tree.sha}?recursive=1`);
            if (ok(listing)) for (const e of listing.json?.tree ?? []) if (e.type === 'blob' && typeof e.mode === 'string' && Object.hasOwn(a.changes, e.path)) modes.set(e.path, e.mode);
        } catch { /* default modes */ }
    }
    for (const [path, content] of Object.entries(a.changes)) {
        if (content === null) { entries.push({ path, mode: '100644', type: 'blob', sha: null }); continue; }
        const blob = await need(call, 'POST', `/repos/${repo}/git/blobs`, typeof content === 'string' ? { content, encoding: 'utf-8' } : { content: b64(content), encoding: 'base64' });
        entries.push({ path, mode: modes.get(path) ?? '100644', type: 'blob', sha: blob.sha });
    }
    const tree = await need(call, 'POST', `/repos/${repo}/git/trees`, { base_tree: parentCommit.tree.sha, tree: entries });
    const commit = await need(call, 'POST', `/repos/${repo}/git/commits`, {
        message: withTrailers(a.message, a.coAuthors), tree: tree.sha, parents: [parent],
        ...(a.author ? { author: a.author } : {}), ...(a.committer ? { committer: a.committer } : {}),
    });
    const upd = await call('PATCH', `/repos/${repo}/git/refs/heads/${refPath(branch)}`, { sha: commit.sha, force: false });
    if (upd.status === 422) {
        const now = await call('GET', `/repos/${repo}/git/ref/heads/${refPath(branch)}`);
        if (now.status === 404) return { ok: false, reason: 'missing-branch' };   // deleted meanwhile: not "moved, pull first"
        return { ok: false, reason: 'moved', head: now.json?.object?.sha };
    }
    if (!ok(upd)) throw new Error(`GitHub refused the branch update (${upd.status}): ${String(upd.json?.message ?? '').slice(0, 200)}`);
    return { ok: true, sha: commit.sha, previous: parent };
}

// A new branch at `from` (a branch name or sha); returns its head sha.
export async function createBranch(call: GhCall, repo: string, name: string, from: string): Promise<string> {
    const sha = /^[0-9a-f]{40}$/.test(from) ? from : (await need(call, 'GET', `/repos/${repo}/git/ref/heads/${refPath(from)}`)).object.sha;
    await need(call, 'POST', `/repos/${repo}/git/refs`, { ref: `refs/heads/${name}`, sha });
    return sha;
}
export async function listBranches(call: GhCall, repo: string): Promise<{ name: string; sha: string }[]> {
    const refs = await need(call, 'GET', `/repos/${repo}/git/matching-refs/heads/`);
    return refs.map((r: any) => ({ name: String(r.ref).replace(/^refs\/heads\//, ''), sha: r.object.sha }));
}
export async function deleteBranch(call: GhCall, repo: string, name: string): Promise<void> {
    await need(call, 'DELETE', `/repos/${repo}/git/refs/heads/${refPath(name)}`);
}
