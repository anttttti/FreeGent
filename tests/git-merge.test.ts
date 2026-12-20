import { mergeFile, mergePull, mergeBranches, enc as encode } from '../git/git-merge.ts';
import { resolveSegments } from '../merge3.ts';
import { statusOf, bindBranch } from '../git/git-project.ts';
import { fakeRepo, fakeWs, enc, dec } from './git-fake.ts';

const L = (...l: string[]) => l.map(x => x + '\n').join('');
const doc = L('a', 'b', 'c', 'd', 'e', 'f', 'g');

describe('mergeFile', () => {
    it('picks the side that changed, flags delete-versus-edit and binary, and merges text', () => {
        const a = enc('A'), b = enc('B');
        expect(mergeFile(a, a, b).kind).toBe('theirs');
        expect(mergeFile(a, b, a).kind).toBe('ours');
        expect(mergeFile(a, b, b).kind).toBe('same');
        expect(mergeFile(a, null, a).kind).toBe('ours');                          // only ours changed it (deleted): the deletion stays
        expect(mergeFile(a, null, b)).toMatchObject({ kind: 'conflict', info: { kind: 'delete-edit' } });
        expect(mergeFile(new Uint8Array([0, 1]), new Uint8Array([0, 2]), new Uint8Array([0, 3]))).toMatchObject({ kind: 'conflict', info: { kind: 'binary' } });
        expect(mergeFile(encode(doc), encode(doc.replace('b', 'B')), encode(doc.replace('f', 'F')))).toEqual({ kind: 'merged', text: L('a', 'B', 'c', 'd', 'e', 'F', 'g') });
    });
});

describe('mergePull', () => {
    async function setup() {
        const r = await fakeRepo();
        await r.commit('c1', { 'doc.txt': doc, 'other.txt': 'O1', 'bin': 'x' }, null);
        await r.commit('c2', { 'doc.txt': doc.replace('f', 'F-remote'), 'other.txt': 'O2', 'bin': 'x' }, 'c1');
        r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main'); r.branches.main = 'c2';
        return { r, b };
    }

    it('merges remote changes into a file the user also edited, keeps the user\'s other edits, and advances the base', async () => {
        const { r, b } = await setup();
        const w = fakeWs({ 'doc.txt': doc.replace('b', 'B-mine'), 'other.txt': 'O1', 'bin': 'x', 'mine.txt': 'new' });
        const res = await mergePull(r.call, b, await w.snap(), w.ws);
        expect(res).toMatchObject({ ok: true, upToDate: false, changed: ['doc.txt', 'other.txt'] });
        expect(w.text('doc.txt')).toBe(L('a', 'B-mine', 'c', 'd', 'e', 'F-remote', 'g'));
        expect(w.text('other.txt')).toBe('O2');
        if (res.ok) {
            expect(res.binding.base).toBe('c2');
            expect(statusOf(res.binding.files, await w.snap())).toEqual({ added: ['mine.txt'], modified: ['doc.txt'], deleted: [] });   // the merged file is a local change to push
        }
    });

    it('returns overlapping edits as a conflict without writing anything, and finishes with the resolutions', async () => {
        const { r, b } = await setup();
        const w = fakeWs({ 'doc.txt': doc.replace('f', 'F-mine'), 'other.txt': 'O-mine', 'bin': 'x' });
        const first = await mergePull(r.call, b, await w.snap(), w.ws);
        expect(first.ok).toBe(false);
        if (first.ok || first.reason !== 'conflicts') throw new Error('expected conflicts');
        expect(first.conflicts.map(c => [c.path, c.kind])).toEqual([['doc.txt', 'text'], ['other.txt', 'text']]);
        expect(w.text('doc.txt')).toBe(doc.replace('f', 'F-mine'));        // untouched
        const segs = first.conflicts[0].segments!;
        const done = await mergePull(r.call, b, await w.snap(), w.ws, { 'doc.txt': { text: resolveSegments(segs, () => 'both') }, 'other.txt': 'theirs' });
        expect(done.ok).toBe(true);
        expect(w.text('doc.txt')).toBe(L('a', 'b', 'c', 'd', 'e', 'F-mine', 'F-remote', 'g'));
        expect(w.text('other.txt')).toBe('O2');
    });

    it('a deleted-versus-edited file is a conflict; "ours" keeps the user\'s edit', async () => {
        const r = await fakeRepo();
        await r.commit('c1', { 'a.txt': 'A' }, null); await r.commit('c2', {}, 'c1'); r.branches.main = 'c1';
        const b = await bindBranch(r.call, 'o/r', 'main'); r.branches.main = 'c2';
        const w = fakeWs({ 'a.txt': 'A-edited' });
        const first = await mergePull(r.call, b, await w.snap(), w.ws);
        expect(first).toMatchObject({ ok: false, reason: 'conflicts', conflicts: [{ path: 'a.txt', kind: 'delete-edit' }] });
        expect(await mergePull(r.call, b, await w.snap(), w.ws, { 'a.txt': 'ours' })).toMatchObject({ ok: true });
        expect(w.text('a.txt')).toBe('A-edited');
    });
});

describe('mergeBranches', () => {
    async function branches(opts?: Parameters<typeof fakeRepo>[0]) {
        const r = await fakeRepo(opts);
        await r.commit('base', { 'doc.txt': doc, 'x.txt': 'X', 'gone.txt': 'G' }, null);
        await r.commit('main1', { 'doc.txt': doc.replace('b', 'B-main'), 'x.txt': 'X', 'gone.txt': 'G' }, 'base');
        await r.commit('feat1', { 'doc.txt': doc.replace('f', 'F-feat'), 'x.txt': 'X-feat', 'new.txt': 'N' }, 'base');   // gone.txt deleted here
        r.branches.main = 'main1'; r.branches.feat = 'feat1';
        return r;
    }

    it('uses the server merge when GitHub can do it, and reports an already merged branch', async () => {
        const r = await branches({ serverMerge: 'clean' });
        expect(await mergeBranches(r.call, 'o/r', 'main', 'feat')).toMatchObject({ ok: true, how: 'server' });
        expect(await mergeBranches(r.call, 'o/r', 'main', 'feat')).toEqual({ ok: true, sha: null, how: 'up-to-date' });
    });

    it('on a server conflict merges here: a two-parent commit with both sides\' changes, then fast-forwards the branch', async () => {
        const r = await branches();
        const res = await mergeBranches(r.call, 'o/r', 'main', 'feat', { author: { name: 'Ann', email: 'a@x' }, coAuthors: [{ name: 'Bo', email: 'b@x' }] });
        expect(res).toMatchObject({ ok: true, how: 'client' });
        const c = r.posted.find(p => p.commit)!.commit;
        expect(c.parents).toEqual(['main1', 'feat1']);
        expect(c.message).toBe('Merge feat into main\n\nCo-authored-by: Bo <b@x>');
        expect(c.author).toEqual({ name: 'Ann', email: 'a@x' });
        const merged = r.commits.get(r.branches.main)!.files;
        expect(merged).toEqual({ 'doc.txt': L('a', 'B-main', 'c', 'd', 'e', 'F-feat', 'g'), 'x.txt': 'X-feat', 'new.txt': 'N' });   // gone.txt deleted by feat
    });

    it('says so, and does not crash, when the branches share no history (GitHub sends no merge base)', async () => {
        const r = await fakeRepo();
        await r.commit('rootA', { 'a.txt': 'A' }, null);
        await r.commit('rootB', { 'b.txt': 'B' }, null);
        r.branches.main = 'rootA'; r.branches.feat = 'rootB';
        await expect(mergeBranches(r.call, 'o/r', 'main', 'feat')).rejects.toThrow(/share no history/);
    });

    it('returns conflicts first, changing nothing, and finishes with a resolution', async () => {
        const r = await branches();
        await r.commit('main2', { 'doc.txt': doc.replace('f', 'F-main'), 'x.txt': 'X', 'gone.txt': 'G' }, 'main1'); r.branches.main = 'main2';
        const first = await mergeBranches(r.call, 'o/r', 'main', 'feat');
        expect(first).toMatchObject({ ok: false, reason: 'conflicts', conflicts: [{ path: 'doc.txt', kind: 'text' }] });
        expect(r.branches.main).toBe('main2');
        const done = await mergeBranches(r.call, 'o/r', 'main', 'feat', { resolutions: { 'doc.txt': 'theirs' } });
        expect(done).toMatchObject({ ok: true, how: 'client' });
        expect(r.commits.get(r.branches.main)!.files['doc.txt']).toBe(doc.replace('f', 'F-feat'));
    });

    it('a branch that moved during the merge is reported, not forced', async () => {
        const r = await branches();
        const call = r.call;
        const racing: typeof call = async (m, p, b) => { if (m === 'PATCH') { await r.commit('other', {}, 'main1'); r.branches.main = 'other'; } return call(m, p, b); };
        expect(await mergeBranches(racing, 'o/r', 'main', 'feat')).toEqual({ ok: false, reason: 'moved' });
        expect(r.branches.main).toBe('other');
    });
});

describe('mergeBranches with a binary conflict', () => {
    it('resolving "theirs" reuses their blob: no bytes are decoded and re-uploaded as text', async () => {
        const r = await fakeRepo();
        await r.commit('base', { 'img.bin': '\u0000base' }, null);
        await r.commit('main1', { 'img.bin': '\u0000ours' }, 'base');
        await r.commit('feat1', { 'img.bin': '\u0000theirs' }, 'base');
        r.branches.main = 'main1'; r.branches.feat = 'feat1';
        const first = await mergeBranches(r.call, 'o/r', 'main', 'feat');
        expect(first).toMatchObject({ ok: false, reason: 'conflicts', conflicts: [{ path: 'img.bin', kind: 'binary' }] });
        expect(await mergeBranches(r.call, 'o/r', 'main', 'feat', { resolutions: { 'img.bin': 'theirs' } })).toMatchObject({ ok: true, how: 'client' });
        expect(r.posted.filter(p => p.blob)).toEqual([]);
        expect(r.commits.get(r.branches.main)!.files['img.bin']).toBe('\u0000theirs');
    });
});

describe('mergeBranches when every conflict is kept as ours', () => {
    it('makes the merge commit on our tree without asking GitHub for an empty tree', async () => {
        const r = await fakeRepo();
        await r.commit('base', { 'doc.txt': doc }, null);
        await r.commit('main1', { 'doc.txt': doc.replace('b', 'B-main') }, 'base');
        await r.commit('feat1', { 'doc.txt': doc.replace('b', 'B-feat') }, 'base');
        r.branches.main = 'main1'; r.branches.feat = 'feat1';
        const calls: string[] = [];
        const spy: typeof r.call = (m, p, b) => { calls.push(m + ' ' + p.replace('/repos/o/r', '')); return r.call(m, p, b); };
        expect(await mergeBranches(spy, 'o/r', 'main', 'feat', { resolutions: { 'doc.txt': 'ours' } })).toMatchObject({ ok: true, how: 'client' });
        expect(calls).not.toContain('POST /git/trees');
        expect(r.commits.get(r.branches.main)!.parents).toEqual(['main1', 'feat1']);
        expect(r.commits.get(r.branches.main)!.files['doc.txt']).toBe(doc.replace('b', 'B-main'));
    });
});

describe('mergeBranches keeps file modes', () => {
    // The fake GitHub has no modes: this one reports files ending .sh as executable and .lnk as symlinks, and keeps the trees it is asked to create.
    async function withModes() {
        const r = await fakeRepo(), trees: any[] = [];
        const call: typeof r.call = async (m, p, b) => {
            const res = await r.call(m, p, b);
            if (m === 'POST' && p.endsWith('/git/trees')) trees.push(b.tree);
            if (m === 'GET' && p.includes('/git/trees/') && res.json?.tree) for (const e of res.json.tree) e.mode = e.path.endsWith('.sh') ? '100755' : e.path.endsWith('.lnk') ? '120000' : '100644';
            return res;
        };
        return { r, call, trees };
    }
    it('an executable or a symlink that only they changed stays one, and a merged executable keeps ours', async () => {
        const { r, call, trees } = await withModes();
        await r.commit('base', { 'doc.txt': doc, 'run.sh': L('a', 'b', 'c', 'd', 'e', 'f', 'g'), 'new.sh': 'echo 1', 'link.lnk': 'a' }, null);
        await r.commit('main1', { 'doc.txt': doc.replace('b', 'B-main'), 'run.sh': L('A', 'b', 'c', 'd', 'e', 'f', 'g'), 'new.sh': 'echo 1', 'link.lnk': 'a' }, 'base');
        await r.commit('feat1', { 'doc.txt': doc.replace('b', 'B-feat'), 'run.sh': L('a', 'b', 'c', 'd', 'e', 'f', 'G'), 'new.sh': 'echo 2', 'link.lnk': 'b' }, 'base');
        r.branches.main = 'main1'; r.branches.feat = 'feat1';
        expect(await mergeBranches(call, 'o/r', 'main', 'feat', { resolutions: { 'doc.txt': 'ours' } })).toMatchObject({ ok: true, how: 'client' });
        const modes = Object.fromEntries(trees.flat().map((e: any) => [e.path, e.mode]));
        expect(modes).toEqual({ 'run.sh': '100755', 'new.sh': '100755', 'link.lnk': '120000' });
    });
    it('a clean merge of a file that they made a plain file again, and edited on another line, ends up plain', async () => {
        const { r, call, trees } = await withModes();
        const one = L('a', 'b', 'c', 'd', 'e', 'f', 'g');
        await r.commit('base', { 'doc.txt': doc, 'tool.txt': one }, null);
        await r.commit('main1', { 'doc.txt': doc.replace('b', 'B-main'), 'tool.txt': one.replace('a', 'A') }, 'base');
        await r.commit('feat1', { 'doc.txt': doc.replace('b', 'B-feat'), 'tool.txt': one.replace('g', 'G') }, 'base');
        r.branches.main = 'main1'; r.branches.feat = 'feat1';
        // the fake reports modes by commit: tool.txt is executable in base and ours, and a plain file in theirs (ours did not touch the mode, so theirs decides)
        const modeOf = (commit: string, path: string) => path === 'tool.txt' && commit !== 'feat1' ? '100755' : '100644';
        const seen: string[] = [];
        const asking: typeof call = async (m, p, b) => { const res = await call(m, p, b); if (m === 'GET' && p.includes('/git/commits/')) seen.push(p.split('/').pop()!); if (m === 'GET' && p.includes('/git/trees/') && res.json?.tree) { const c = seen.shift() ?? ''; for (const e of res.json.tree) e.mode = modeOf(c, e.path); } return res; };
        expect(await mergeBranches(asking, 'o/r', 'main', 'feat', { resolutions: { 'doc.txt': 'ours' } })).toMatchObject({ ok: true, how: 'client' });
        expect(Object.fromEntries(trees.flat().map((e: any) => [e.path, e.mode]))).toEqual({ 'tool.txt': '100644' });
    });
});
