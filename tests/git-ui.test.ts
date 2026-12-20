import 'fake-indexeddb/auto';
import { openGitPanel } from '../git/git-ui.ts';
import { GitController } from '../git/git-controller.ts';
import { idbKv } from '../git/git-sync.ts';
import { fakeRepo, fakeWs } from './git-fake.ts';

const L = (...l: string[]) => l.map(x => x + '\n').join('');
const tick = (ms = 30) => new Promise(r => setTimeout(r, ms));
const click = (sel: string) => (document.querySelector(sel) as HTMLElement).click();
const text = () => document.getElementById('fg-git-overlay')!.textContent!;

async function open(files: Record<string, string>, auth: any = { mode: 'own', token: 't' }) {
    const r = await fakeRepo();
    await r.commit('1'.repeat(40), { 'a.txt': 'A', 'doc.txt': L('1', '2', '3') }, null); r.branches.main = '1'.repeat(40);
    const w = fakeWs(files);
    const ctl = new GitController({ projectId: 'ui' + Math.random(), call: r.call, auth, ws: w.ws, store: idbKv('ui-' + Math.random()), readFiles: async () => Object.fromEntries(w.files), displayName: () => '' });
    await openGitPanel({ controller: ctl });
    return { r, w, ctl };
}

describe('Git panel', () => {
    afterEach(() => { document.getElementById('fg-git-overlay')?.remove(); });

    it('unlinked: explains the identity in use, and links to a repository', async () => {
        const { ctl } = await open({ 'a.txt': 'A', 'doc.txt': L('1', '2', '3') });
        expect(text()).toMatch(/your GitHub account/);
        (document.getElementById('fg-git-repo') as HTMLInputElement).value = 'o/r';
        click('[data-act="link"]'); await tick(80);
        expect(document.querySelector('.fg-git-error')?.textContent ?? '').toBe('');
        expect(ctl.binding).toMatchObject({ repo: 'o/r', branch: 'main' });
        expect(text()).toMatch(/o\/r.*main/); expect(text()).toMatch(/No changes/);
    });

    it('a shared identity is stated, and with no access at all Link is disabled', async () => {
        await open({}, { mode: 'shared', proxy: 'https://p' });
        expect(text()).toMatch(/Shared identity/);
        document.getElementById('fg-git-overlay')!.remove();
        await open({}, { mode: 'none' });
        expect((document.querySelector('[data-act="link"]') as HTMLButtonElement).disabled).toBe(true);
    });

    it('lists changes, shows a diff, commits and pushes the selected files', async () => {
        const { r, ctl } = await open({ 'a.txt': 'A2', 'doc.txt': L('1', '2', '3'), 'new.txt': 'n' });
        await ctl.link('o/r'); await openGitPanel({ controller: ctl }); await tick();
        expect(text()).toMatch(/M\s*a\.txt/); expect(text()).toMatch(/A\s*new\.txt/);
        click('[data-act="diff"][data-path="a.txt"]'); await tick();
        expect((document.querySelector('pre[data-diff-for="a.txt"]') as HTMLElement).textContent).toContain('+A2');
        (document.querySelector('input[data-path="new.txt"]') as HTMLInputElement).click();    // untick new.txt
        (document.getElementById('fg-git-msg') as HTMLTextAreaElement).value = 'Edit a';
        click('[data-act="commit"]'); await tick(60);
        expect(r.posted.find(p => p.commit)!.commit.message).toBe('Edit a');
        expect(text()).toMatch(/A\s*new\.txt/);                                        // not pushed: still a change
        expect(text()).not.toMatch(/M\s*a\.txt/);
    });

    it('a pull with overlapping edits shows the conflict, and Apply finishes it with the chosen side', async () => {
        const { r, w, ctl } = await open({ 'a.txt': 'A', 'doc.txt': L('1', 'mine', '3') });
        await ctl.link('o/r');
        await r.commit('2'.repeat(40), { 'a.txt': 'A', 'doc.txt': L('1', 'theirs', '3') }, '1'.repeat(40)); r.branches.main = '2'.repeat(40);
        await openGitPanel({ controller: ctl }); await tick();
        expect(text()).toMatch(/1 new commit/);
        click('[data-act="pull"]'); await tick(60);
        expect(text()).toMatch(/changed files you also edited/);
        expect(w.text('doc.txt')).toBe(L('1', 'mine', '3'));                           // nothing written yet
        (document.querySelector('input[data-pick="doc.txt#0"][value="theirs"]') as HTMLInputElement).click();
        click('[data-act="apply-resolutions"]'); await tick(80);
        expect(w.text('doc.txt')).toBe(L('1', 'theirs', '3'));
        expect(ctl.binding!.base).toBe('2'.repeat(40));
    });

    it('a failure is shown in the panel, not thrown', async () => {
        const { ctl } = await open({ 'a.txt': 'A' });
        (document.getElementById('fg-git-repo') as HTMLInputElement).value = 'bad name';
        click('[data-act="link"]'); await tick();
        expect(document.querySelector('.fg-git-error')!.textContent).toMatch(/owner\/name/);
        void ctl;
    });

    it('unticking every changed file commits nothing (it used to push all of them)', async () => {
        const { r, ctl } = await open({ 'a.txt': 'A2', 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r'); await openGitPanel({ controller: ctl }); await tick();
        (document.querySelector('input[data-path="a.txt"]') as HTMLInputElement).click();           // the only changed file
        (document.getElementById('fg-git-msg') as HTMLTextAreaElement).value = 'nothing';
        click('[data-act="commit"]'); await tick(60);
        expect(r.posted.some(p => p.commit)).toBe(false);
        expect(document.querySelector('.fg-git-error')!.textContent).toMatch(/Nothing to commit/);
    });

    it('Merge into current merges on GitHub and then pulls the result into the workspace', async () => {
        const base = '1'.repeat(40), feat = '3'.repeat(40);
        const r = await fakeRepo({ serverMerge: 'clean' });
        await r.commit(base, { 'a.txt': 'A', 'doc.txt': L('1', '2', '3') }, null);
        await r.commit(feat, { 'a.txt': 'A', 'doc.txt': L('1', '2', '3'), 'from-feat.txt': 'F' }, base);
        r.branches.main = base; r.branches.feat = feat;
        const w = fakeWs({ 'a.txt': 'A', 'doc.txt': L('1', '2', '3') });
        const ctl = new GitController({ projectId: 'mf' + Math.random(), call: r.call, auth: { mode: 'own', token: 't' }, ws: w.ws, store: idbKv('mf-' + Math.random()), readFiles: async () => Object.fromEntries(w.files), displayName: () => '' });
        await ctl.link('o/r'); await openGitPanel({ controller: ctl }); await tick();
        click('[data-act="show-branches"]'); await tick(60);
        click('[data-act="merge-from"][data-path="feat"]'); await tick(120);
        expect(w.text('from-feat.txt')).toBe('F');                                  // the pull happened
        expect(ctl.binding!.base).toBe(r.branches.main);
        expect(document.querySelector('.fg-git-error')).toBeNull();
    });
});

describe('Git panel selection after an action', () => {
    afterEach(() => { document.getElementById('fg-git-overlay')?.remove(); });
    it('after Discard a file that shows up next is ticked (an emptied selection used to stay empty, so Commit said "Nothing to commit")', async () => {
        const { ctl, w } = await open({ 'a.txt': 'A2', 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r'); await openGitPanel({ controller: ctl }); await tick();
        (document.querySelector('input[data-path="a.txt"]') as HTMLInputElement).click();           // untick the only change: nothing selected
        const origConfirm = window.confirm; window.confirm = () => true;
        try { click('[data-act="discard"][data-path="a.txt"]'); await tick(80); } finally { window.confirm = origConfirm; }
        w.files.set('b.txt', new TextEncoder().encode('new'));
        click('[data-act="pull"]'); await tick(80);                                                 // the same panel reloads the status
        expect((document.querySelector('input[data-path="b.txt"]') as HTMLInputElement).checked).toBe(true);
    });
    it('opening Branches and going Back keeps an unticked file unticked (it would be committed otherwise)', async () => {
        const { ctl } = await open({ 'a.txt': 'A2', 'doc.txt': L('1', '2', '3') });
        await ctl.link('o/r'); await openGitPanel({ controller: ctl }); await tick();
        (document.querySelector('input[data-path="a.txt"]') as HTMLInputElement).click();
        click('[data-act="show-branches"]'); await tick(80);
        click('[data-act="back"]'); await tick(80);
        expect((document.querySelector('input[data-path="a.txt"]') as HTMLInputElement).checked).toBe(false);
    });
});
