import 'fake-indexeddb/auto';
import { pull, checkout, branchFromHere, discard, stashSave, stashPop, stashList, idbKv, type KV } from '../git-sync.ts';
import { statusOf, bindBranch, type GitBinding } from '../git-project.ts';
import { fakeRepo, fakeWs, enc } from './git-fake.ts';

const memKv = (): KV => { const m = new Map<string, any>(); return { get: async k => m.get(k), set: async (k, v) => { m.set(k, v); }, del: async k => { m.delete(k); }, keys: async p => [...m.keys()].filter(k => k.startsWith(p)) }; };

describe('pull', () => {
    it('fast-forwards: fetches only changed blobs, writes them, removes deleted files, keeps unrelated local edits', async () => {
        const r = await fakeRepo();
        await r.commit('c1', { 'a.txt': 'A1', 'b.txt': 'B1', 'gone.txt': 'G' }, null);
        await r.commit('c2', { 'a.txt': 'A2', 'b.txt': 'B1', 'new.txt': 'N' }, 'c1'); r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main');
        const w = fakeWs({ 'a.txt': 'A1', 'b.txt': 'B-local', 'gone.txt': 'G' });
        r.branches.main = 'c2';
        const res = await pull(r.call, b, await w.snap(), w.ws);
        expect(res).toMatchObject({ ok: true, upToDate: false, changed: ['a.txt', 'gone.txt', 'new.txt'] });
        expect(r.log).toEqual(['blob', 'blob']);                         // a.txt and new.txt only
        expect([w.text('a.txt'), w.text('new.txt'), w.text('gone.txt'), w.text('b.txt')]).toEqual(['A2', 'N', undefined, 'B-local']);
        if (res.ok) { expect(res.binding.base).toBe('c2'); expect(statusOf(res.binding.files, await w.snap())).toEqual({ added: [], modified: ['b.txt'], deleted: [] }); }
    });

    it('refuses, touching nothing, when an incoming change would overwrite a local edit', async () => {
        const r = await fakeRepo();
        await r.commit('c1', { 'a.txt': 'A1', 'b.txt': 'B1' }, null); await r.commit('c2', { 'a.txt': 'A2', 'b.txt': 'B2' }, 'c1'); r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main'); r.branches.main = 'c2';
        const w = fakeWs({ 'a.txt': 'A-mine', 'b.txt': 'B1' });
        expect(await pull(r.call, b, await w.snap(), w.ws)).toEqual({ ok: false, reason: 'conflicts', conflicts: ['a.txt'] });
        expect([w.text('a.txt'), w.text('b.txt')]).toEqual(['A-mine', 'B1']);
        expect(r.log).toEqual([]);
    });

    it('an incoming file the user already has identically is no conflict; up to date and diverged are reported', async () => {
        const r = await fakeRepo();
        await r.commit('c1', { 'a.txt': 'A1' }, null); await r.commit('c2', { 'a.txt': 'A2' }, 'c1'); await r.commit('d2', { 'a.txt': 'D' }, 'c1'); r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main');
        const w = fakeWs({ 'a.txt': 'A2' });
        r.branches.main = 'c2';
        expect(await pull(r.call, b, await w.snap(), w.ws)).toMatchObject({ ok: true });
        expect(r.log).toEqual([]);                                       // already identical: nothing fetched
        const same = await bindBranch(r.call, 'o/r', 'main');
        expect(await pull(r.call, same, await w.snap(), w.ws)).toMatchObject({ ok: true, upToDate: true });
        r.branches.main = 'd2';                                          // the base c2 is no longer on the branch, and d2 has a commit it lacks
        expect(await pull(r.call, same, await w.snap(), w.ws)).toMatchObject({ ok: false, reason: 'diverged' });
    });
});

describe('checkout, branchFromHere, discard', () => {
    it('switches branches by changing only differing files, and refuses a dirty tree', async () => {
        const r = await fakeRepo();
        await r.commit('c1', { 'a.txt': 'A', 'main-only.txt': 'M' }, null); await r.commit('f1', { 'a.txt': 'A', 'feat.txt': 'F' }, 'c1');
        r.branches.main = 'c1'; r.branches.feat = 'f1';
        const b = await bindBranch(r.call, 'o/r', 'main');
        const w = fakeWs({ 'a.txt': 'A', 'main-only.txt': 'M' });
        const dirty = fakeWs({ 'a.txt': 'A', 'main-only.txt': 'M', 'x': 'x' });
        expect(await checkout(r.call, b, await dirty.snap(), 'feat', dirty.ws)).toMatchObject({ ok: false, reason: 'dirty', status: { added: ['x'] } });
        expect(await checkout(r.call, b, await w.snap(), 'nope', w.ws)).toEqual({ ok: false, reason: 'missing' });
        const res = await checkout(r.call, b, await w.snap(), 'feat', w.ws);
        expect(res).toMatchObject({ ok: true, binding: { branch: 'feat', base: 'f1' } });
        expect([...w.files.keys()].sort()).toEqual(['a.txt', 'feat.txt']);
        expect(r.log).toEqual(['blob']);                                 // only feat.txt
    });

    it('branchFromHere makes the branch at the base and keeps the files and the local changes', async () => {
        const r = await fakeRepo(), sha = 'c'.repeat(40);   // a real commit id: createBranch takes a 40-hex string as a sha, anything else as a branch name
        await r.commit(sha, { 'a.txt': 'A' }, null); r.branches.main = sha;
        const b = await bindBranch(r.call, 'o/r', 'main');
        expect(await branchFromHere(r.call, b, 'fg/ann')).toEqual({ ...b, branch: 'fg/ann' });
        expect(r.branches['fg/ann']).toBe(sha);
    });

    it('discard restores modified and deleted files from their base blob and removes added ones', async () => {
        const r = await fakeRepo(); await r.commit('c1', { 'a.txt': 'A', 'b.txt': 'B' }, null); r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main');
        const w = fakeWs({ 'a.txt': 'edited', 'new.txt': 'n' });
        const st = statusOf(b.files, await w.snap());
        expect(await discard(r.call, b, st, w.ws, ['a.txt', 'b.txt', 'new.txt'])).toEqual(['a.txt', 'b.txt', 'new.txt']);
        expect([...w.files.keys()].sort().map(p => p + '=' + w.text(p))).toEqual(['a.txt=A', 'b.txt=B']);
    });
});

describe('stash', () => {
    async function setup() {
        const r = await fakeRepo(); await r.commit('c1', { 'a.txt': 'A', 'b.txt': 'B' }, null); r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main');
        return { r, b };
    }
    it('saves the changes, puts the files back, and pops them again (also through IndexedDB)', async () => {
        for (const store of [memKv(), idbKv('git-test-' + Math.random())]) {
            const { r, b } = await setup();
            const w = fakeWs({ 'a.txt': 'A-edit', 'new.txt': 'N' });                     // b.txt deleted, a.txt edited, new.txt added
            const e = await stashSave(store, 'p', r.call, b, statusOf(b.files, await w.snap()), await w.snap(), w.ws, 'wip');
            expect(e!.message).toBe('wip');
            expect([...w.files.keys()].sort().map(p => p + '=' + w.text(p))).toEqual(['a.txt=A', 'b.txt=B']);   // clean again
            expect((await stashList(store, 'p')).map(s => s.id)).toEqual([e!.id]);
            const pop = await stashPop(store, 'p', b, await w.snap(), w.ws, e!.id);
            expect(pop).toEqual({ ok: true, paths: ['a.txt', 'b.txt', 'new.txt'] });
            expect([...w.files.keys()].sort().map(p => p + '=' + w.text(p))).toEqual(['a.txt=A-edit', 'new.txt=N']);
            expect(await stashList(store, 'p')).toEqual([]);
        }
    });

    it('a stash over about 21 MB is refused before anything is touched or saved', async () => {
        const store = memKv(), { r, b } = await setup();
        const w = fakeWs({ 'a.txt': 'x'.repeat(22 * 1048576), 'b.txt': 'B' });
        await expect(stashSave(store, 'p', r.call, b, statusOf(b.files, await w.snap()), await w.snap(), w.ws)).rejects.toThrow(/a stash holds at most/);
        expect(w.text('a.txt').length).toBe(22 * 1048576);   // the file is still there
        expect(await stashList(store, 'p')).toEqual([]);
    });

    it('a clean tree stashes nothing; popping onto edited or since-changed files is a conflict and writes nothing', async () => {
        const store = memKv(), { r, b } = await setup();
        const clean = fakeWs({ 'a.txt': 'A', 'b.txt': 'B' });
        expect(await stashSave(store, 'p', r.call, b, statusOf(b.files, await clean.snap()), await clean.snap(), clean.ws)).toBeNull();
        const w = fakeWs({ 'a.txt': 'A-edit', 'b.txt': 'B' });
        const e = (await stashSave(store, 'p', r.call, b, statusOf(b.files, await w.snap()), await w.snap(), w.ws))!;
        w.files.set('a.txt', enc('A-again'));                                           // edited since
        expect(await stashPop(store, 'p', b, await w.snap(), w.ws, e.id)).toEqual({ ok: false, reason: 'conflicts', conflicts: ['a.txt'] });
        expect(w.text('a.txt')).toBe('A-again');
        w.files.set('a.txt', enc('A'));
        const moved: GitBinding = { ...b, files: { ...b.files, 'a.txt': 'f'.repeat(40) } };   // a pull changed a.txt's base
        expect(await stashPop(store, 'p', moved, await w.snap(), w.ws, e.id)).toMatchObject({ ok: false, reason: 'conflicts' });
        expect(await stashPop(store, 'p', b, await w.snap(), w.ws, 'nope')).toEqual({ ok: false, reason: 'missing' });
        expect(await stashPop(store, 'p', b, await w.snap(), w.ws, e.id)).toMatchObject({ ok: true });
    });

    it('a pop whose second write failed can be run again: the file it already wrote is not a local edit (codex A44)', async () => {
        const store = memKv(), { r, b } = await setup();
        const w = fakeWs({ 'a.txt': 'A-edit', 'b.txt': 'B-edit' });
        const e = (await stashSave(store, 'p', r.call, b, statusOf(b.files, await w.snap()), await w.snap(), w.ws))!;
        let writes = 0;
        const flaky = { ...w.ws, write: async (p: string, bytes: Uint8Array) => { if (++writes === 2) throw new Error('disk full'); return w.ws.write(p, bytes); } };
        await expect(stashPop(store, 'p', b, await w.snap(), flaky, e.id)).rejects.toThrow('disk full');
        expect([w.text('a.txt'), w.text('b.txt')]).toEqual(['A-edit', 'B']);            // the first file is applied, the stash is kept
        expect(await stashPop(store, 'p', b, await w.snap(), w.ws, e.id)).toEqual({ ok: true, paths: ['a.txt', 'b.txt'] });
        expect([w.text('a.txt'), w.text('b.txt')]).toEqual(['A-edit', 'B-edit']);
        expect(await stashList(store, 'p')).toEqual([]);
    });
});

describe('workspaceWriter and the project epoch (harness review of 613053c)', () => {
    it('a write after the project was cleared or replaced is refused, not brought into the new project', async () => {
        const { workspaceWriter } = await import('../git-sync.ts');
        const { bumpWorkspaceEpoch } = await import('../exec-limits.ts');
        const w = await workspaceWriter();
        await w.write('ok.txt', enc('x'));   // before the epoch moves, a write goes through
        bumpWorkspaceEpoch();
        await expect(w.write('late.txt', enc('x'))).rejects.toThrow(/cleared or replaced|project/i);
        await expect(w.remove('ok.txt')).rejects.toThrow(/cleared or replaced|project/i);
    });
});
