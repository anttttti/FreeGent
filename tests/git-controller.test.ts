import 'fake-indexeddb/auto';
import { GitController, type GitDeps } from '../git/git-controller.ts';
import { idbKv } from '../git/git-sync.ts';
import { fakeRepo, fakeWs, enc } from './git-fake.ts';

const C1 = '1'.repeat(40), C2 = '2'.repeat(40);   // real-length ids: createBranch takes a 40-hex string as a sha
const L = (...l: string[]) => l.map(x => x + '\n').join('');

// A fake GitHub that also accepts a commit push on a branch (ref update) and lists commits.
async function setup(files: Record<string, string>, auth: GitDeps['auth'] = { mode: 'own', token: 't' }) {
    const r = await fakeRepo();
    await r.commit(C1, { 'a.txt': 'A', 'doc.txt': L('1', '2', '3') }, null); r.branches.main = C1;
    const w = fakeWs(files);
    const base = r.call;
    const call: typeof base = async (m, p, b) => p.includes('/commits?') ? { status: 200, json: [{ sha: C1, commit: { message: 'first\n\nbody', author: { name: 'Ann', date: '2026-12-05T10:00:00Z' } } }] } : base(m, p, b);
    const ctl = new GitController({ projectId: 'p' + Math.random(), call, auth, ws: w.ws, store: idbKv('gc-' + Math.random()), readFiles: async () => Object.fromEntries(w.files), displayName: () => 'Ann' });
    return { r, w, ctl };
}

describe('GitController', () => {
    it('is unlinked until link(); link takes the branch head as base and rejects a bad repo name', async () => {
        const { ctl } = await setup({ 'a.txt': 'A', 'doc.txt': L('1', '2', '3') });
        expect(await ctl.summary()).toMatchObject({ binding: null, status: null });
        await expect(ctl.link('not a repo')).rejects.toThrow(/owner\/name/);
        await expect(ctl.link('../x')).rejects.toThrow(/owner\/name/);
        await expect(ctl.link('o/..')).rejects.toThrow(/owner\/name/);
        const b = await ctl.link('o/r', 'main');
        expect(b).toMatchObject({ repo: 'o/r', branch: 'main', base: C1, identity: 'own' });
        expect(await ctl.summary()).toMatchObject({ status: { added: [], modified: [], deleted: [] }, remote: { relation: 'same' } });
    });

    it('commit pushes the chosen files with the right identity, advances the base, and leaves the rest as changes', async () => {
        const { r, w, ctl } = await setup({ 'a.txt': 'A2', 'doc.txt': L('1', '2', '3'), 'new.txt': 'n' }, { mode: 'shared', proxy: 'https://p' });
        await ctl.link('o/r');
        expect((await ctl.commit('  ', ['nothing-here'])).ok).toBe(false);
        const res = await ctl.commit('Edit a', ['a.txt']);
        expect(res).toMatchObject({ ok: true, files: 1 });
        const c = r.posted.find(p => p.commit)!.commit;
        expect(c.message).toBe('Edit a');
        expect(c.author).toMatchObject({ name: 'Ann' });                 // shared token: the display name; committer left to the token owner
        expect(c.committer).toBeUndefined();
        const s = await ctl.summary(false);
        expect(s.status).toEqual({ added: ['new.txt'], modified: [], deleted: [] });
        expect(r.branches.main).toBe((res as any).sha);
        void w;
    });

    it('with nothing changed commit says so; an unlinked project says unlinked; a moved branch is reported', async () => {
        const { r, ctl } = await setup({ 'a.txt': 'A', 'doc.txt': L('1', '2', '3') });
        expect(await ctl.commit('x')).toEqual({ ok: false, reason: 'unlinked' });
        await ctl.link('o/r');
        expect(await ctl.commit('x')).toEqual({ ok: false, reason: 'nothing' });
    });

    it('pull merges the remote in; diff, history, stash and branches work through the same binding', async () => {
        const { r, w, ctl } = await setup({ 'a.txt': 'A-mine', 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r');
        await r.commit(C2, { 'a.txt': 'A', 'doc.txt': L('1', '2', '3', '4') }, C1); r.branches.main = C2;
        expect((await ctl.summary()).remote).toMatchObject({ relation: 'remote-ahead' });
        expect(await ctl.pull()).toMatchObject({ ok: true, changed: ['doc.txt'] });
        expect(w.text('doc.txt')).toBe(L('1', '2', '3', '4'));
        expect(w.text('a.txt')).toBe('A-mine');
        const d = await ctl.diff('a.txt'); expect(d).toContain('-A\n'); expect(d).toContain('+A-mine');
        expect(await ctl.history()).toEqual([{ sha: C1, message: 'first', author: 'Ann', date: '2026-12-05T10:00:00Z' }]);
        const st = await ctl.stash('wip');
        expect(st?.message).toBe('wip');
        expect(w.text('a.txt')).toBe('A');
        expect((await ctl.stashes()).map(s => s.id)).toEqual([st!.id]);
        expect(await ctl.popStash(st!.id)).toMatchObject({ ok: true });
        expect(w.text('a.txt')).toBe('A-mine');
        await ctl.newBranch('fg/ann');
        expect(ctl.binding?.branch).toBe('fg/ann');
        expect((await ctl.branches()).find(b => b.current)?.name).toBe('fg/ann');
        await expect(ctl.deleteBranch('fg/ann')).rejects.toThrow(/branch the project is on/);
    });

    it('a binary file is named in the diff, not dumped', async () => {
        const { w, ctl } = await setup({ 'a.txt': 'A', 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r');
        w.files.set('img.png', new Uint8Array([0, 1, 2]));
        expect(await ctl.diff('img.png')).toBe('Binary file img.png added');
        void enc;
    });
});

describe('GitController commit against a moved branch', () => {
    it('does not commit on top of a branch that moved since the last sync: it says moved and leaves the base alone', async () => {
        const { r, ctl } = await setup({ 'a.txt': 'A-mine', 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r');
        await r.commit(C2, { 'a.txt': 'A-theirs', 'doc.txt': L('1', '2', '3') }, C1); r.branches.main = C2;
        expect(await ctl.commit('mine')).toEqual({ ok: false, reason: 'moved' });
        expect(r.posted.some(p => p.commit)).toBe(false);
        expect(ctl.binding!.base).toBe(C1);
    });
});

describe('GitController with an empty workspace', () => {
    it('refuses to commit the deletion of every file of the repository', async () => {
        const { r, ctl } = await setup({});
        await ctl.link('o/r');
        expect(await ctl.commit('wipe')).toEqual({ ok: false, reason: 'empty-workspace' });
        expect(r.posted.some(p => p.commit)).toBe(false);
    });
    it('but a chosen deletion is still committed', async () => {
        const { ctl, w } = await setup({ 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r');
        expect(await ctl.commit('rm a', ['a.txt'])).toMatchObject({ ok: true, files: 1 });
        void w;
    });
});
