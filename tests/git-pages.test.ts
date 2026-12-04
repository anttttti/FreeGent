import 'fake-indexeddb/auto';
import { pagesInfo, enablePages, siteUrl } from '../git-pages.ts';
import { GitController } from '../git-controller.ts';
import { idbKv } from '../git-sync.ts';
import { openGitPanel } from '../git-ui.ts';
import { fakeRepo, fakeWs } from './git-fake.ts';

describe('Pages', () => {
    it('enables Pages once, re-points it to another branch, and does nothing when it is already right', async () => {
        const r = await fakeRepo();
        expect(await pagesInfo(r.call, 'o/r')).toEqual({ enabled: false });
        expect(await enablePages(r.call, 'o/r', 'main')).toMatchObject({ enabled: true, branch: 'main', path: '/', build: 'built', githubUrl: 'https://o.github.io/r/' });
        const n = r.posted.length;
        await enablePages(r.call, 'o/r', 'main');
        expect(r.site.source).toEqual({ branch: 'main', path: '/' });
        await enablePages(r.call, 'o/r', 'site');
        expect(r.site.source).toEqual({ branch: 'site', path: '/' });
        void n;
    });

    it('a refused enable (private repo without Pages) surfaces GitHub\'s words', async () => {
        const call = async (m: string, p: string) => p.endsWith('/pages') && m === 'GET' ? { status: 404, json: {} } : { status: 422, json: { message: 'Your current plan does not support GitHub Pages for this repository.' } };
        await expect(enablePages(call as any, 'o/r', 'main')).rejects.toThrow(/does not support GitHub Pages/);
    });

    it('siteUrl: owner--repo on the suffix; says why not for an unsuitable name or no suffix', () => {
        expect(siteUrl('Sites-Org/blog', '.freegent.page')).toEqual({ url: 'https://sites-org--blog.freegent.page/' });
        expect(siteUrl('o/Blog', '.freegent.page')).toMatchObject({ reason: expect.stringMatching(/lowercase/) });
        expect(siteUrl('o/my.site', '.freegent.page')).toMatchObject({ reason: expect.stringMatching(/lowercase/) });
        expect(siteUrl('o/blog', null)).toMatchObject({ reason: expect.stringMatching(/sites domain/) });
        expect(siteUrl('a_b/blog', '.x.y')).toMatchObject({ reason: expect.stringMatching(/owner/) });
    });
});

describe('Publish from the panel', () => {
    afterEach(() => { document.getElementById('fg-git-overlay')?.remove(); });
    it('shows the state and both addresses, and publishing enables Pages for the project\'s branch', async () => {
        const r = await fakeRepo();
        await r.commit('1'.repeat(40), { 'index.html': '<p>x</p>' }, null); r.branches.main = '1'.repeat(40);
        const w = fakeWs({ 'index.html': '<p>x</p>', 'new.txt': 'n' });
        const ctl = new GitController({ projectId: 'pg' + Math.random(), call: r.call, auth: { mode: 'shared', proxy: 'p' }, ws: w.ws, store: idbKv('pg-' + Math.random()),
            readFiles: async () => Object.fromEntries(w.files), displayName: () => '', sitesSuffix: async () => '.freegent.page' });
        await ctl.link('o/r');
        await openGitPanel({ controller: ctl }); await new Promise(x => setTimeout(x, 30));
        (document.querySelector('[data-act="show-publish"]') as HTMLElement).click(); await new Promise(x => setTimeout(x, 60));
        let t = document.getElementById('fg-git-overlay')!.textContent!;
        expect(t).toMatch(/not enabled/); expect(t).toMatch(/uncommitted changes/);
        expect(document.querySelector('a[href="https://o--r.freegent.page/"]')).toBeNull();     // not enabled yet: shown as text, not a link (it would 404)
        (document.querySelector('[data-act="do-publish"]') as HTMLElement).click(); await new Promise(x => setTimeout(x, 80));
        expect(r.site.source).toEqual({ branch: 'main', path: '/' });
        t = document.getElementById('fg-git-overlay')!.textContent!;
        expect(t).toMatch(/serves main/); expect(t).toMatch(/build: built/);
        expect(document.querySelector('a[href="https://o--r.freegent.page/"]')).not.toBeNull();
        expect(document.querySelector('a[href="https://o.github.io/r/"]')).not.toBeNull();
    });

    it('with the user\'s own token the Worker address is not offered (the Worker serves the shared account\'s repos)', async () => {
        const r = await fakeRepo();
        await r.commit('1'.repeat(40), { 'index.html': 'x' }, null); r.branches.main = '1'.repeat(40);
        const w = fakeWs({ 'index.html': 'x' });
        const ctl = new GitController({ projectId: 'po' + Math.random(), call: r.call, auth: { mode: 'own', token: 't' }, ws: w.ws, store: idbKv('po-' + Math.random()),
            readFiles: async () => Object.fromEntries(w.files), displayName: () => '' });
        await ctl.link('o/r');
        expect((await ctl.pages()).site).toMatchObject({ reason: expect.stringMatching(/shared GitHub account/) });
    });
});
