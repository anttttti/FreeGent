import { projectKey, gitBlobSha, snapshot, statusOf, isClean, pushChanges, advance, remoteFiles, remoteState, bindBranch, loadBinding, saveBinding, type GitBinding } from '../git/git-project.ts';
import type { GhCall } from '../git/git-remote.ts';

const enc = (s: string) => new TextEncoder().encode(s);

describe('gitBlobSha', () => {
    it('matches git: the empty blob and "hello\\n"', async () => {
        expect(await gitBlobSha(new Uint8Array())).toBe('e69de29bb2d1d6434b8b29ae775ad8c2e48c5391');
        expect(await gitBlobSha(enc('hello\n'))).toBe('ce013625030ba8dba906f756967f9e9ca394464a');
    });
    it('still hashes when crypto.subtle is missing, as on a page served over plain HTTP (R95b-2)', async () => {
        const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
        Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });
        try {
            for (const n of [0, 1, 55, 56, 63, 64, 65, 119, 1000]) {
                const d = Uint8Array.from({ length: n }, (_, i) => (i * 7 + 3) & 255);
                const head = new TextEncoder().encode(`blob ${n}\0`);
                expect(await gitBlobSha(d)).toBe((await import('node:crypto')).createHash('sha1').update(head).update(d).digest('hex'));
            }
        } finally { Object.defineProperty(globalThis, 'crypto', real); }
    });
});

describe('status and advancing the base', () => {
    it('sorts files into added, modified and deleted, ignoring local/, node_modules and .freegent on both sides', async () => {
        const local = await snapshot({ 'a.txt': enc('hello\n'), 'b.txt': enc('new'), 'c.txt': enc('same'), 'local/x': enc('1'), 'node_modules/p/i.js': enc('2'), 'app/node_modules/p/i.js': enc('2'), 'vendor/lib/.git/config': enc('3'), '.env': enc('K=1'), 'deploy/id_rsa': enc('k') });   // credential files are never committed
        const base = { 'a.txt': 'ffff', 'c.txt': local['c.txt'].sha, 'gone.txt': 'eeee', '.freegent/s': 'dddd', '.env': 'cccc' };
        const st = statusOf(base, local);
        expect(st).toEqual({ added: ['b.txt'], modified: ['a.txt'], deleted: ['gone.txt'] });
        expect(isClean(statusOf({ 'c.txt': local['c.txt'].sha }, { 'c.txt': local['c.txt'] }))).toBe(true);
    });

    it('pushChanges can take a subset, and advance applies exactly what was pushed', async () => {
        const local = await snapshot({ 'a.txt': enc('A2'), 'b.txt': enc('B') });
        const b: GitBinding = { repo: 'o/r', branch: 'main', base: 'c0', files: { 'a.txt': 'old', 'gone.txt': 'g' } };
        const st = statusOf(b.files, local);
        const some = pushChanges(st, local, ['a.txt', 'gone.txt']);
        expect(Object.keys(some).sort()).toEqual(['a.txt', 'gone.txt']);
        expect(some['gone.txt']).toBeNull();
        const next = advance(b, 'c1', some, local);
        expect(next.base).toBe('c1');
        expect(next.files).toEqual({ 'a.txt': local['a.txt'].sha });
        expect(statusOf(next.files, local)).toEqual({ added: ['b.txt'], modified: [], deleted: [] });   // b.txt was not pushed, so it is still a change
    });
});

// A fake GitHub with a commit graph: head moves and compare counts are set by the test.
function fakeGh(state: { head: string | null; compare?: any; truncated?: boolean }): GhCall {
    return async (method, path) => {
        if (path.includes('/git/ref/heads/')) return state.head ? { status: 200, json: { object: { sha: state.head } } } : { status: 404, json: {} };
        if (path.includes('/git/commits/')) return { status: 200, json: { tree: { sha: 'T' } } };
        if (path.includes('/git/trees/')) return { status: 200, json: { truncated: !!state.truncated, tree: [
            { path: 'index.html', type: 'blob', sha: 's1' }, { path: 'src', type: 'tree', sha: 'x' }, { path: 'src/a.js', type: 'blob', sha: 's2' }, { path: 'sub', type: 'commit', sha: 'm' }, { path: 'node_modules/q.js', type: 'blob', sha: 'n' }] } };
        if (path.includes('/compare/')) return { status: 200, json: state.compare };
        return { status: 500, json: {} };
    };
}

describe('remote', () => {
    it('remoteFiles lists tracked blobs only, and refuses a truncated tree', async () => {
        expect(await remoteFiles(fakeGh({ head: 'h' }), 'o/r', 'h')).toEqual({ 'index.html': 's1', 'src/a.js': 's2' });
        await expect(remoteFiles(fakeGh({ head: 'h', truncated: true }), 'o/r', 'h')).rejects.toThrow(/too large/);
    });

    it('bindBranch takes the head as base; a missing branch is an error', async () => {
        expect(await bindBranch(fakeGh({ head: 'h1' }), 'o/r', 'main', 'own')).toEqual({ repo: 'o/r', branch: 'main', base: 'h1', files: { 'index.html': 's1', 'src/a.js': 's2' }, identity: 'own' });
        await expect(bindBranch(fakeGh({ head: null }), 'o/r', 'nope')).rejects.toThrow(/does not exist/);
    });

    it('remoteState: same head needs no compare; ahead, behind and diverged come from the compare counts', async () => {
        const b: GitBinding = { repo: 'o/r', branch: 'main', base: 'h1', files: {} };
        expect((await remoteState(fakeGh({ head: 'h1' }), b)).relation).toBe('same');
        const files = [{ filename: 'a.js', status: 'modified' }];
        expect(await remoteState(fakeGh({ head: 'h2', compare: { ahead_by: 2, behind_by: 0, files } }), b)).toMatchObject({ relation: 'remote-ahead', remoteAhead: 2, changed: [{ path: 'a.js', status: 'modified' }] });
        expect((await remoteState(fakeGh({ head: 'h2', compare: { ahead_by: 0, behind_by: 1, files: [] } }), b)).relation).toBe('remote-behind');
        expect((await remoteState(fakeGh({ head: 'h2', compare: { ahead_by: 1, behind_by: 1, files: [] } }), b)).relation).toBe('diverged');
    });
});

describe('binding storage', () => {
    it('round-trips, and a damaged record reads as unbound', () => {
        const b: GitBinding = { repo: 'o/r', branch: 'main', base: 'c', files: { a: 'x' } };
        saveBinding('p1', b);
        expect(loadBinding('p1')).toEqual(b);
        localStorage.setItem('fg_git_binding_p2', '{"repo":5}');
        expect(loadBinding('p2')).toBeNull();
        saveBinding('p1', null);
        expect(loadBinding('p1')).toBeNull();
    });
});

describe('projectKey', () => {
    const keyOf = (name: string) => { localStorage.setItem('fg_project_name', name); return projectKey(); };
    it('gives every project name its own key (a slug made them one: codex A47)', () => {
        const names = ['Release 1.0', 'Release 1-0', '日本語', 'العربية', 'Проект', 'Project2', 'my-app'];
        expect(new Set(names.map(keyOf)).size).toBe(names.length);
        expect(keyOf('my-app')).toBe('my-app');   // a name that was its own slug keeps the key it had
    });
    it('the default name `Project` and a project linked under its old slug keep their key', () => {
        expect(keyOf('Project')).toBe('project');
        localStorage.setItem('fg_git_binding_my-app', '{}');
        expect(keyOf('My App')).toBe('my-app');
        localStorage.removeItem('fg_git_binding_my-app');
        expect(keyOf('My App')).toBe('My%20App');
    });
    it('an unnamed project keeps the key `project`', () => {
        localStorage.removeItem('fg_project_name');
        expect(projectKey()).toBe('project');
    });
});

describe('refPath (R97-2)', () => {
    it('encodes each segment and refuses dot segments that would climb out of the repository path', async () => {
        const { refPath } = await import('../git/git-remote.ts');
        expect(refPath('feature/a b#1')).toBe('feature/a%20b%231');
        for (const b of ['a/../../../victim/secret', '..', 'a/./b']) expect(() => refPath(b)).toThrow(/Not a branch name/);
    });
});
