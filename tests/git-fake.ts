// A fake GitHub for the git tests: commits are file maps with parents, branches point at commits. It answers the endpoints git-remote,
// git-project, git-sync and git-merge call, including creating blobs, trees, commits and (unforced) ref updates.
import { gitBlobSha, snapshot } from '../git/git-project.ts';
import type { GhCall } from '../git/git-remote.ts';
import type { Workspace } from '../git/git-sync.ts';

export const enc = (s: string) => new TextEncoder().encode(s), dec = (b: Uint8Array) => new TextDecoder().decode(b);

export async function fakeRepo(opts: { serverMerge?: 'conflict' | 'clean' } = {}) {
    const commits = new Map<string, { files: Record<string, string>; parents: string[] }>(), blobs = new Map<string, Uint8Array>(), branches: Record<string, string> = {};
    const newTrees = new Map<string, Record<string, string>>(), log: string[] = [], posted: any[] = [];
    let n = 0;
    const site: { source: { branch: string; path: string } | null; build: string } = { source: null, build: 'built' };
    const commit = async (id: string, files: Record<string, string>, parent: string | null, parent2?: string) => {
        commits.set(id, { files, parents: [parent, parent2].filter(Boolean) as string[] });
        for (const c of Object.values(files)) blobs.set(await gitBlobSha(enc(c)), enc(c));
    };
    const shas = async (files: Record<string, string>) => Object.fromEntries(await Promise.all(Object.entries(files).map(async ([p, c]) => [p, await gitBlobSha(enc(c))])));
    const anc = (id: string, out = new Set<string>()) => { if (!out.has(id)) { out.add(id); for (const p of commits.get(id)?.parents ?? []) anc(p, out); } return out; };
    const treeFiles = (t: string) => t.startsWith('tree:') ? commits.get(t.slice(5))!.files : newTrees.get(t)!;
    const call: GhCall = async (method, path, body: any) => {
        let m: RegExpMatchArray | null;
        if ((m = path.match(/\/git\/ref\/heads\/(.+)$/))) return branches[m[1]] ? { status: 200, json: { object: { sha: branches[m[1]] } } } : { status: 404, json: {} };
        if (method === 'PATCH' && (m = path.match(/\/git\/refs\/heads\/(.+)$/))) {
            if (!body.force && !anc(body.sha).has(branches[m[1]])) return { status: 422, json: { message: 'Update is not a fast forward' } };
            branches[m[1]] = body.sha; return { status: 200, json: {} };
        }
        if (path.endsWith('/pages/builds/latest')) return site.source ? { status: 200, json: { status: site.build } } : { status: 404, json: {} };
        if (path.endsWith('/pages')) {
            if (method === 'GET') return site.source ? { status: 200, json: { html_url: 'https://o.github.io/r/', source: site.source, status: 'built' } } : { status: 404, json: {} };
            if (method === 'POST') { if (site.source) return { status: 409, json: { message: 'exists' } }; site.source = body.source; return { status: 201, json: {} }; }
            if (method === 'PUT') { site.source = body.source; return { status: 204, json: null }; }
        }
        if (method === 'GET' && path.endsWith('/git/matching-refs/heads/')) return { status: 200, json: Object.entries(branches).map(([name, sha]) => ({ ref: 'refs/heads/' + name, object: { sha } })) };
        if (method === 'DELETE' && (m = path.match(/\/git\/refs\/heads\/(.+)$/))) { delete branches[m[1]]; return { status: 204, json: null }; }
        if (method === 'GET' && (m = path.match(/\/git\/commits\/(\w+)$/))) return { status: 200, json: { tree: { sha: 'tree:' + m[1] } } };
        if (method === 'GET' && (m = path.match(/\/git\/trees\/([\w:]+)\?/))) { const s = await shas(treeFiles(m[1])); return { status: 200, json: { truncated: false, tree: Object.entries(s).map(([p, sha]) => ({ path: p, type: 'blob', sha })) } }; }
        if (method === 'GET' && (m = path.match(/\/git\/blobs\/(\w+)$/))) { log.push('blob'); const b = blobs.get(m[1]); return b ? { status: 200, json: { encoding: 'base64', content: btoa(String.fromCharCode(...b)) } } : { status: 404, json: {} }; }
        if (method === 'GET' && (m = path.match(/\/compare\/(\w+)\.\.\.(\w+)$/))) {
            const a = anc(m[1]), h = anc(m[2]), mb = [...h].find(x => a.has(x) && ![...h].some(y => y !== x && anc(y).has(x) && a.has(y)));
            return { status: 200, json: { ahead_by: [...h].filter(x => !a.has(x)).length, behind_by: [...a].filter(x => !h.has(x)).length, ...(mb ? { merge_base_commit: { sha: mb } } : {}), files: [] } };
        }
        if (method === 'POST' && path.endsWith('/git/refs')) { branches[body.ref.replace('refs/heads/', '')] = body.sha; return { status: 201, json: {} }; }
        if (method === 'POST' && path.endsWith('/git/blobs')) { const bytes = enc(body.content); const sha = await gitBlobSha(bytes); blobs.set(sha, bytes); posted.push({ blob: body.content }); return { status: 201, json: { sha } }; }
        if (method === 'POST' && path.endsWith('/git/trees')) {
            const files = { ...treeFiles(body.base_tree) };
            for (const e of body.tree) { if (e.sha === null) delete files[e.path]; else files[e.path] = dec([...blobs].find(([s]) => s === e.sha)![1]); }
            const id = 'newtree:' + ++n; newTrees.set(id, files); return { status: 201, json: { sha: id } };
        }
        if (method === 'POST' && path.endsWith('/git/commits')) { const id = 'm' + ++n; commits.set(id, { files: treeFiles(body.tree), parents: body.parents }); posted.push({ commit: body }); return { status: 201, json: { sha: id } }; }
        if (method === 'POST' && path.endsWith('/merges')) {
            if (anc(branches[body.base]).has(branches[body.head])) return { status: 204, json: null };
            if (opts.serverMerge === 'clean') { const id = 'm' + ++n; commits.set(id, { files: { ...commits.get(branches[body.head])!.files }, parents: [branches[body.base], branches[body.head]] }); branches[body.base] = id; return { status: 201, json: { sha: id } }; }
            return { status: 409, json: { message: 'Merge conflict' } };
        }
        return { status: 500, json: { message: path } };
    };
    return { call, commit, branches, log, posted, commits, site };
}

export function fakeWs(init: Record<string, string>) {
    const files = new Map(Object.entries(init).map(([p, c]) => [p, enc(c)]));
    const ws: Workspace = { write: async (p, b) => { files.set(p, b); }, remove: async p => { files.delete(p); } };
    return { ws, files, snap: () => snapshot(Object.fromEntries(files)), text: (p: string) => files.has(p) ? dec(files.get(p)!) : undefined };
}
