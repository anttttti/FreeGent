import { pushCommit, createBranch, withTrailers, type GhCall } from '../git/git-remote.ts';

// A tiny GitHub: one branch, commits and trees as maps. Enough to see what pushCommit sends and how it reacts to a moved head.
function fakeGh(opts: { moveHeadOnUpdate?: boolean } = {}) {
    const log: any[] = [];
    let head = 'a'.repeat(40);
    const call: GhCall = async (method, path, body: any) => {
        log.push({ method, path: path.replace('/repos/o/r', ''), body });
        if (method === 'GET' && path.endsWith('/git/ref/heads/main')) return { status: 200, json: { object: { sha: head } } };
        if (method === 'GET' && path.includes('/git/ref/heads/')) return { status: 404, json: {} };
        if (method === 'GET' && path.includes('/git/commits/')) return { status: 200, json: { tree: { sha: 't0' } } };
        if (method === 'GET' && path.includes('/git/trees/')) return { status: 200, json: { tree: [{ path: 'run.sh', type: 'blob', mode: '100755' }, { path: 'a.txt', type: 'blob', mode: '100644' }] } };
        if (path.endsWith('/git/blobs')) return { status: 201, json: { sha: 'blob' + log.length } };
        if (path.endsWith('/git/trees')) return { status: 201, json: { sha: 'tree1' } };
        if (path.endsWith('/git/commits')) return { status: 201, json: { sha: 'c'.repeat(40) } };
        if (path.endsWith('/git/refs')) return { status: 201, json: {} };
        if (method === 'PATCH') { if (opts.moveHeadOnUpdate) { head = 'b'.repeat(40); return { status: 422, json: { message: 'Update is not a fast forward' } }; } return { status: 200, json: {} }; }
        return { status: 500, json: {} };
    };
    return { call, log };
}

describe('pushCommit', () => {
    it('sends blobs for changed files only, a tree over the head tree, a two-trailer commit, and an unforced update', async () => {
        const { call, log } = fakeGh();
        const r = await pushCommit({ call, repo: 'o/r', branch: 'main', message: 'Add page', author: { name: 'Ann', email: 'a@x' },
            coAuthors: [{ name: 'Bo', email: 'b@x' }], changes: { 'index.html': '<p>hi</p>', 'old.txt': null, 'img.png': new Uint8Array([0, 255, 1]) } });
        expect(r).toEqual({ ok: true, sha: 'c'.repeat(40), previous: 'a'.repeat(40) });
        const blobs = log.filter(l => l.path === '/git/blobs').map(l => l.body);
        expect(blobs).toEqual([{ content: '<p>hi</p>', encoding: 'utf-8' }, { content: btoa('\x00\xff\x01'), encoding: 'base64' }]);
        const tree = log.find(l => l.path === '/git/trees').body;
        expect(tree.base_tree).toBe('t0');
        expect(tree.tree.find((e: any) => e.path === 'old.txt').sha).toBeNull();
        const commit = log.find(l => l.path === '/git/commits' && l.method === 'POST').body;
        expect(commit.message).toBe('Add page\n\nCo-authored-by: Bo <b@x>');
        expect(commit.author).toEqual({ name: 'Ann', email: 'a@x' });
        expect(commit.parents).toEqual(['a'.repeat(40)]);
        expect(log.at(-1)).toMatchObject({ method: 'PATCH', path: '/git/refs/heads/main', body: { sha: 'c'.repeat(40), force: false } });
    });

    it('keeps the mode of a file that already exists (an executable stays one) and gives a new file 100644', async () => {
        const { call, log } = fakeGh();
        await pushCommit({ call, repo: 'o/r', branch: 'main', message: 'm', changes: { 'run.sh': '#!/bin/sh\necho 2\n', 'new.txt': 'x' } });
        const tree = log.find(l => l.path === '/git/trees' && l.method === 'POST').body.tree;
        expect(tree.find((e: any) => e.path === 'run.sh').mode).toBe('100755');
        expect(tree.find((e: any) => e.path === 'new.txt').mode).toBe('100644');
    });

    it('reports a moved branch (422) with the new head instead of forcing', async () => {
        const { call } = fakeGh({ moveHeadOnUpdate: true });
        expect(await pushCommit({ call, repo: 'o/r', branch: 'main', message: 'm', changes: { a: 'x' } })).toEqual({ ok: false, reason: 'moved', head: 'b'.repeat(40) });
    });

    it('reports a missing branch, and createBranch makes one from another branch', async () => {
        const { call, log } = fakeGh();
        expect(await pushCommit({ call, repo: 'o/r', branch: 'nope', message: 'm', changes: {} })).toEqual({ ok: false, reason: 'missing-branch' });
        expect(await createBranch(call, 'o/r', 'fg/ann', 'main')).toBe('a'.repeat(40));
        expect(log.at(-1)).toMatchObject({ method: 'POST', path: '/git/refs', body: { ref: 'refs/heads/fg/ann', sha: 'a'.repeat(40) } });
    });

    it('withTrailers leaves a message without co-authors as it is', () => {
        expect(withTrailers('x\n', [])).toBe('x\n');
    });
});

describe('pushCommit against a moved branch, and branch names', () => {
    it('reports a branch that moved since the changes were made, before creating any blob, tree or commit', async () => {
        const { call, log } = fakeGh();   // head is 'a' x 40
        const r = await pushCommit({ call, repo: 'o/r', branch: 'main', message: 'm', changes: { a: 'x' }, expectedParent: 'b'.repeat(40) });
        expect(r).toEqual({ ok: false, reason: 'moved', head: 'a'.repeat(40) });
        expect(log.map(l => l.method + ' ' + l.path)).toEqual(['GET /git/ref/heads/main']);
        expect((await pushCommit({ call, repo: 'o/r', branch: 'main', message: 'm', changes: { a: 'x' }, expectedParent: 'a'.repeat(40) })).ok).toBe(true);
    });

    it('a branch name with # or / is one encoded path, not a fragment', async () => {
        const paths: string[] = [];
        const call: GhCall = async (_m, p) => { paths.push(p); return { status: 404, json: {} }; };
        await pushCommit({ call, repo: 'o/r', branch: 'fg/ann#2', message: 'm', changes: {} });
        expect(paths).toEqual(['/repos/o/r/git/ref/heads/fg/ann%232']);
    });
});
