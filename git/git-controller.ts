// git-controller.ts — what the Git panel and the agent's git tools do, as functions of injected dependencies (no DOM here).
// A controller is for one project: it holds the GitHub `call`, the workspace, the stash store, and the project's binding.
import { pushCommit, listBranches, deleteBranch, type GhCall } from './git-remote.js';
import { loadBinding, saveBinding, validRepo, bindBranch, snapshot, statusOf, pushChanges, advance, remoteState, workspaceBytes,
    type GitBinding, type GitStatus, type LocalFile, type RemoteState } from './git-project.js';
import { checkout, branchFromHere, discard, stashSave, stashPop, stashList, stashDrop, fetchBlob, idbKv, workspaceWriter, isText, type Workspace, type KV, type StashEntry } from './git-sync.js';
import { mergePull, mergeBranches, dec, type Resolution, type MergePullResult, type MergeBranchesResult } from './git-merge.js';
import { commitIdentity, ghCallFromSettings, type GhAuth } from './git-transport.js';
import { enablePages, pagesInfo, siteUrl, sitesSuffix, type PagesInfo } from './git-pages.js';
import { createTwoFilesPatch } from 'diff';

export interface GitDeps {
    projectId: string; call: GhCall; auth: GhAuth; ws: Workspace; store: KV;
    readFiles(): Promise<Record<string, Uint8Array>>;
    displayName(): string;
    sitesSuffix?(): Promise<string | null>;
}
export interface GitSummary { binding: GitBinding | null; auth: GhAuth['mode']; status: GitStatus | null; remote: RemoteState | null; remoteError?: string }
export type CommitResult = { ok: true; sha: string; files: number } | { ok: false; reason: 'nothing' | 'moved' | 'missing-branch' | 'unlinked' | 'empty-workspace' };

export class GitController {
    private d: GitDeps;
    constructor(d: GitDeps) { this.d = d; }   // not `private d` in the parameter list: Node's --experimental-strip-types cannot run parameter properties
    get binding(): GitBinding | null { return loadBinding(this.d.projectId); }
    private need(): GitBinding { const b = this.binding; if (!b) throw new Error('This project is not linked to a GitHub repository'); return b; }
    private save(b: GitBinding) { saveBinding(this.d.projectId, b); return b; }
    private local(): Promise<Record<string, LocalFile>> { return this.d.readFiles().then(snapshot); }

    async link(repo: string, branch = 'main'): Promise<GitBinding> {
        if (!validRepo(repo)) throw new Error('Repository must be written owner/name');
        return this.save(await bindBranch(this.d.call, repo, branch.trim() || 'main', this.d.auth.mode === 'none' ? undefined : this.d.auth.mode));
    }
    unlink() { saveBinding(this.d.projectId, null); }

    // The local status needs no network; the remote state is fetched best-effort so the panel still opens offline or when rate limited.
    async summary(withRemote = true): Promise<GitSummary> {
        const binding = this.binding, auth = this.d.auth.mode;
        if (!binding) return { binding: null, auth, status: null, remote: null };
        const status = statusOf(binding.files, await this.local());
        if (!withRemote) return { binding, auth, status, remote: null };
        try { return { binding, auth, status, remote: await remoteState(this.d.call, binding) }; }
        catch (e: any) { return { binding, auth, status, remote: null, remoteError: String(e?.message ?? e) }; }
    }

    async commit(message: string, only?: string[], coAuthors?: { name: string; email: string }[]): Promise<CommitResult> {
        const b = this.binding; if (!b) return { ok: false, reason: 'unlinked' };
        const local = await this.local(), st = statusOf(b.files, local), changes = pushChanges(st, local, only);
        if (!Object.keys(changes).length) return { ok: false, reason: 'nothing' };
        // A workspace that has none of the repository's files (cleared, or never pulled) would commit the deletion of every one of them.
        if (!only && Object.keys(b.files).length && !Object.keys(local).length) return { ok: false, reason: 'empty-workspace' };
        const r = await pushCommit({ call: this.d.call, repo: b.repo, branch: b.branch, changes, expectedParent: b.base, message: message.trim() || 'Update from FreeGent',
            ...commitIdentity(this.d.auth, { name: this.d.displayName(), coAuthors }) });
        if (r.ok === false) return { ok: false, reason: r.reason };
        this.save(advance(b, r.sha, changes, local));
        return { ok: true, sha: r.sha, files: Object.keys(changes).length };
    }

    async pull(resolutions?: Record<string, Resolution>): Promise<MergePullResult> {
        const b = this.need(), r = await mergePull(this.d.call, b, await this.local(), this.d.ws, resolutions);
        if (r.ok) this.save(r.binding);
        return r;
    }
    // Merge another branch into this project's branch on GitHub; the project then pulls the result.
    mergeBranch(from: string, resolutions?: Record<string, Resolution>): Promise<MergeBranchesResult> {
        const b = this.need();
        const { author, committer } = commitIdentity(this.d.auth, { name: this.d.displayName() });
        return mergeBranches(this.d.call, b.repo, b.branch, from, { resolutions, author, committer });
    }

    async branches() { const b = this.need(); return (await listBranches(this.d.call, b.repo)).map(x => ({ ...x, current: x.name === b.branch })); }
    async switchTo(name: string) { const b = this.need(), r = await checkout(this.d.call, b, await this.local(), name, this.d.ws); if (r.ok) this.save(r.binding); return r; }
    async newBranch(name: string) {
        name = name.trim();
        if (!name || /^refs\//.test(name) || /[\s\x00-\x1f]/.test(name)) throw new Error('A branch name has no spaces and does not start with refs/.');
        return this.save(await branchFromHere(this.d.call, this.need(), name));
    }
    async deleteBranch(name: string) { const b = this.need(); if (name === b.branch) throw new Error('This is the branch the project is on'); await deleteBranch(this.d.call, b.repo, name); }

    async discard(paths?: string[]) { const b = this.need(); return discard(this.d.call, b, statusOf(b.files, await this.local()), this.d.ws, paths); }
    async stash(message = '') { const b = this.need(), local = await this.local(); return stashSave(this.d.store, this.d.projectId, this.d.call, b, statusOf(b.files, local), local, this.d.ws, message); }
    stashes(): Promise<StashEntry[]> { return stashList(this.d.store, this.d.projectId); }
    async popStash(id: string) { return stashPop(this.d.store, this.d.projectId, this.need(), await this.local(), this.d.ws, id); }
    dropStash(id: string) { return stashDrop(this.d.store, this.d.projectId, id); }

    async history(n = 20): Promise<{ sha: string; message: string; author: string; date: string }[]> {
        const b = this.need(), r = await this.d.call('GET', `/repos/${b.repo}/commits?sha=${encodeURIComponent(b.branch)}&per_page=${Math.max(1, Math.min(100, Math.floor(n) || 20))}`);
        if (r.status < 200 || r.status >= 300) throw new Error(`GitHub could not list commits (${r.status}): ${String(r.json?.message ?? '').slice(0, 200)}`);
        return r.json.map((c: any) => ({ sha: c.sha, message: String(c.commit?.message ?? '').split('\n')[0], author: c.commit?.author?.name ?? c.author?.login ?? '', date: c.commit?.author?.date ?? '' }));
    }

    // Publishing: GitHub Pages for the project's branch, and its address on the Worker's sites domain when the repo is one the Worker serves.
    async pages(): Promise<{ info: PagesInfo; site: { url: string } | { reason: string }; branch: string }> {
        const b = this.need();
        // The Worker serves sites for the shared account's repos only: with the user's own token the repository is at its GitHub address.
        const shared = this.d.auth.mode === 'shared' ? this.d.auth.proxy : null;
        const site = !shared && !this.d.sitesSuffix ? { reason: 'Addresses on the Worker are for the shared GitHub account; your repository is served at its GitHub address' }
            : siteUrl(b.repo, await (this.d.sitesSuffix ? this.d.sitesSuffix() : sitesSuffix(shared!)));
        return { info: await pagesInfo(this.d.call, b.repo), site, branch: b.branch };
    }
    async publish() {
        const b = this.need();
        await enablePages(this.d.call, b.repo, b.branch);
        return this.pages();
    }

    // A unified diff of one changed file against its base version; binary files are named, not shown.
    async diff(path: string): Promise<string> {
        const b = this.need(), local = (await this.local())[path];
        const baseBytes = b.files[path] ? await fetchBlob(this.d.call, b.repo, b.files[path]) : null;
        if ((baseBytes && !isText(baseBytes)) || (local && !isText(local.bytes))) return `Binary file ${path} ${!local ? 'deleted' : !baseBytes ? 'added' : 'changed'}`;
        return createTwoFilesPatch(`a/${path.replace(/[\r\n\t]/g, ' ')}`, `b/${path.replace(/[\r\n\t]/g, ' ')}`,   // a name with a line break would write a line of its own into the header (F-R28-6)
             baseBytes ? dec(baseBytes) : '', local ? dec(local.bytes) : '', '', '', { context: 3 });
    }
}

// The controller for the open project, from the page's settings.
export async function gitControllerFromSettings(projectId: string, overrides: Partial<GitDeps> = {}): Promise<GitController> {
    const { call, auth } = await ghCallFromSettings();
    return new GitController({ projectId, call, auth, readFiles: workspaceBytes, ws: await workspaceWriter(), store: idbKv(),
        displayName: () => { try { return localStorage.getItem('fg_git_name') || ''; } catch { return ''; } }, ...overrides });
}
