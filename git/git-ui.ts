// git-ui.ts — the Git panel (project toolbar → Git): link a project to a GitHub branch, see changes, commit and push, pull, branches, stash, history,
// and settle merge conflicts. All behaviour is in git-controller.ts; this file only draws it and routes clicks.
import { escapeHtml } from '../html-escape.js';
import { resolveSegments, type Pick } from '../merge3.js';
import { projectKey } from './git-project.js';
import type { GitController, GitSummary } from './git-controller.js';
import type { ConflictInfo, Resolution } from './git-merge.js';

type Conflicts = { title: string; ours: string; theirs: string; list: ConflictInfo[]; retry: (r: Record<string, Resolution>) => Promise<string | null> };
const ID = 'fg-git-overlay';

export { projectKey };

export async function openGitPanel(opts: { controller?: GitController } = {}): Promise<void> {
    let ctl: GitController;
    try { ctl = opts.controller ?? await (await import('./git-controller.js')).gitControllerFromSettings(projectKey()); }
    catch (e: any) { alert(`Git: ${e?.message ?? e}`); return; }

    document.getElementById(ID)?.remove();   // here, after the await above: two quick presses of the Git button must not leave two panels
    const ov = document.createElement('div');
    ov.className = 'fg-modal-overlay'; ov.id = ID;
    document.body.appendChild(ov);
    let view: 'main' | 'branches' | 'stash' | 'history' | 'publish' = 'main';
    let note = '', error = '', busy = false, sum: GitSummary | null = null, conflicts: Conflicts | null = null;
    let extra = '';   // HTML for the open sub-view
    const picks = new Map<string, Pick>();   // "path#n" -> choice
    let selection: Set<string> | null = null;   // paths chosen for the next commit; null = every changed file (an empty set = none)

    const run = async (label: string, f: () => Promise<void>, keep = false) => {
        if (busy) return;
        busy = true; error = ''; note = label; draw();
        try { await f(); note = ''; if (!keep) selection = null; } catch (e: any) { error = String(e?.message ?? e); note = ''; }   // after an action that changes files, they are others: tick all again; opening a read-only view keeps the ticks
        busy = false; await load(false); draw();
    };
    const load = async (remote: boolean) => { try { sum = await ctl.summary(remote); } catch (e: any) { error = error || String(e?.message ?? e); } };

    const row = (s: string, p: string) => `<div class="fg-git-row"><label><input type="checkbox" data-path="${escapeHtml(p)}"${!selection || selection.has(p) ? ' checked' : ''}> <b>${s}</b> <code>${escapeHtml(p)}</code></label>` +
        `<span><button type="button" class="fg-modal-btn" data-act="diff" data-path="${escapeHtml(p)}">Diff</button> <button type="button" class="fg-modal-btn" data-act="discard" data-path="${escapeHtml(p)}">Discard</button></span></div><pre class="fg-git-diff" data-diff-for="${escapeHtml(p)}" hidden></pre>`;

    const remoteLine = (s: GitSummary) => !s.remote ? (s.remoteError ? `Remote unavailable: ${escapeHtml(s.remoteError)}` : '') :
        ({ same: 'Up to date with the remote.', 'remote-ahead': `The remote has ${s.remote.remoteAhead} new commit${s.remote.remoteAhead === 1 ? '' : 's'}: Pull.`,
           'remote-behind': 'The remote branch is behind where this project last synced (it was reset).', diverged: 'The branch and this project have diverged: it cannot be pulled automatically.' } as any)[s.remote.relation];

    const conflictView = (c: Conflicts) => {
        let h = `<p><b>${escapeHtml(c.title)}</b></p><p style="font-size:12px;opacity:.8">Choose for each conflict. “${escapeHtml(c.ours)}” is the version on the left of the merge, “${escapeHtml(c.theirs)}” the incoming one. Nothing is changed until you press Apply.</p>`;
        for (const f of c.list) {
            h += `<div class="fg-git-conflict"><code>${escapeHtml(f.path)}</code> <small>${f.kind === 'delete-edit' ? 'deleted on one side, edited on the other' : f.kind === 'binary' ? 'binary file' : 'overlapping edits'}</small>`;
            let n = 0;
            const choices = (key: string, both: boolean) => ['ours', 'theirs', ...(both ? ['both'] : [])].map(v =>
                `<label style="margin-right:10px"><input type="radio" name="${escapeHtml(key)}" data-pick="${escapeHtml(key)}" value="${v}"${(picks.get(key) ?? 'ours') === v ? ' checked' : ''}> ${v === 'ours' ? escapeHtml(c.ours) : v === 'theirs' ? escapeHtml(c.theirs) : 'both'}</label>`).join('');
            if (f.kind === 'text') {
                for (const s of f.segments!) {
                    if (typeof s === 'string') continue;
                    const key = `${f.path}#${n++}`;
                    h += `<div class="fg-git-hunk"><pre>${escapeHtml(s.conflict.ours.slice(0, 1500))}</pre><pre>${escapeHtml(s.conflict.theirs.slice(0, 1500))}</pre><div>${choices(key, true)}</div></div>`;
                }
            } else h += `<div>${choices(f.path, false)}</div>`;
            h += '</div>';
        }
        return h + `<div style="margin-top:8px"><button type="button" class="fg-modal-btn fg-modal-btn-ok" data-act="apply-resolutions">Apply</button> <button type="button" class="fg-modal-btn" data-act="cancel-conflicts">Cancel</button></div>`;
    };

    let typedMsg = '';   // the commit message survives a redraw (a failed commit or a pull kept the files but erased the words, R116-2)
    const draw = () => {
        const typed = ov.querySelector('#fg-git-msg') as HTMLTextAreaElement | null;
        if (typed) typedMsg = typed.value;
        const b = sum?.binding;
        let body = '';
        if (conflicts) body = conflictView(conflicts);
        else if (!sum) body = '<p>Loading…</p>';
        else if (!b) {
            body = `<p>Link this project to a GitHub repository. ${sum.auth === 'own' ? 'Commits are made as your GitHub account (your token).' : sum.auth === 'shared' ? '<b>Shared identity:</b> commits go through this Worker\'s GitHub account; everyone on it shares it. Add your own token in Settings → Credentials to commit as yourself.' : '<b>No GitHub access yet:</b> add your token in Settings → Credentials, or save a Developer key to use the shared one.'}</p>` +
                `<p><input id="fg-git-repo" placeholder="owner/repository" style="width:60%"> <input id="fg-git-branch" placeholder="branch" value="main" style="width:25%"></p>` +
                `<button type="button" class="fg-modal-btn fg-modal-btn-ok" data-act="link"${sum.auth === 'none' ? ' disabled' : ''}>Link</button>`;
        } else {
            const st = sum.status!, n = st.added.length + st.modified.length + st.deleted.length;
            body = `<p><b>${escapeHtml(b.repo)}</b> @ <code>${escapeHtml(b.branch)}</code> <small>(${sum.auth === 'own' ? 'your account' : 'shared identity'}, based on ${escapeHtml(b.base.slice(0, 7))})</small><br><small>${remoteLine(sum)}</small></p>`;
            if (view === 'main') {
                body += n ? `<div class="fg-git-files">${st.added.map(p => row('A', p)).join('')}${st.modified.map(p => row('M', p)).join('')}${st.deleted.map(p => row('D', p)).join('')}</div>` +
                    `<textarea id="fg-git-msg" rows="2" placeholder="Commit message" style="width:100%;margin-top:6px">${escapeHtml(typedMsg)}</textarea>` +
                    `<button type="button" class="fg-modal-btn fg-modal-btn-ok" data-act="commit">Commit &amp; push</button> ` : '<p>No changes.</p>';
                body += `<div style="margin-top:8px"><button type="button" class="fg-modal-btn" data-act="pull">Pull</button> <button type="button" class="fg-modal-btn" data-act="show-branches">Branches</button> <button type="button" class="fg-modal-btn" data-act="show-stash">Stash</button> <button type="button" class="fg-modal-btn" data-act="show-history">History</button> <button type="button" class="fg-modal-btn" data-act="show-publish">Publish</button> <button type="button" class="fg-modal-btn" data-act="unlink">Unlink</button></div>`;
            } else body += `<p><button type="button" class="fg-modal-btn" data-act="back">← Back</button></p>${extra}`;
            if (sum.auth === 'shared') body += `<p style="font-size:12px;margin-top:10px">Your name on commits: <input id="fg-git-name" value="${escapeHtml((() => { try { return localStorage.getItem('fg_git_name') || ''; } catch { return ''; } })())}" placeholder="display name" style="width:40%"> <span style="opacity:.7">(shown as author; the shared account stays the committer)</span></p>`;
        }
        ov.innerHTML = `<div class="fg-modal" style="max-width:640px"><div class="fg-modal-header"><span class="fg-modal-title">Git</span></div>` +
            `<div class="fg-modal-body" style="overflow:auto;max-height:65vh">${error ? `<p class="fg-git-error" style="color:#c0392b">${escapeHtml(error)}</p>` : ''}${note ? `<p><i>${escapeHtml(note)}</i></p>` : ''}${body}</div>` +
            `<div class="fg-modal-btns"><button type="button" class="fg-modal-btn fg-modal-btn-cancel" data-act="close">Close</button></div></div>`;
        ov.querySelectorAll<HTMLButtonElement>('button[data-act]').forEach(x => { if (busy && x.dataset.act !== 'close') x.disabled = true; });
    };

    const askConflicts = (title: string, ours: string, theirs: string, list: ConflictInfo[], retry: Conflicts['retry']) => { picks.clear(); conflicts = { title, ours, theirs, list, retry }; };
    const gatherResolutions = (c: Conflicts): Record<string, Resolution> => {
        const out: Record<string, Resolution> = {};
        for (const f of c.list) {
            if (f.kind === 'text') out[f.path] = { text: resolveSegments(f.segments!, n => picks.get(`${f.path}#${n}`) ?? 'ours') };
            else out[f.path] = (picks.get(f.path) ?? 'ours') as 'ours' | 'theirs';
        }
        return out;
    };
    // The pull itself, without run(): merge-from calls it from inside its own run(), where a second run() would return at once.
    const pullCore = async (res?: Record<string, Resolution>) => {
        const r = await ctl.pull(res);
        if (r.ok === true) { note = ''; return; }
        if (r.reason === 'conflicts') { askConflicts('The remote changed files you also edited', 'my edits', 'remote', r.conflicts, async x => { const q = await ctl.pull(x); return q.ok === true ? null : q.reason === 'conflicts' ? 'Still conflicting' : `Cannot pull: ${q.reason}`; }); return; }
        throw new Error(r.reason === 'diverged' ? 'The branch and this project have diverged (the remote was rewritten). Link the project again to start from the remote branch.' : 'The remote branch is behind this project: it was reset. Link the project again to start from it.');
    };
    const doPull = (res?: Record<string, Resolution>) => run('Pulling…', () => pullCore(res));

    ov.addEventListener('change', e => {
        const t = e.target as HTMLInputElement;
        if (t.dataset?.pick) picks.set(t.dataset.pick, t.value as Pick);
        else if (t.dataset?.path && t.type === 'checkbox') {
            const all = [...(sum?.status?.added ?? []), ...(sum?.status?.modified ?? []), ...(sum?.status?.deleted ?? [])];
            if (!selection) selection = new Set(all);
            if (t.checked) selection.add(t.dataset.path); else selection.delete(t.dataset.path);
            if (selection.size === all.length) selection = null;
        } else if (t.id === 'fg-git-name') { try { localStorage.setItem('fg_git_name', t.value.trim()); } catch {} }
    });
    ov.addEventListener('click', async e => {
        const el = (e.target as HTMLElement).closest('button[data-act]') as HTMLButtonElement | null;
        if (!el || el.disabled) return;
        const act = el.dataset.act!, path = el.dataset.path ?? '';
        const v = (id: string) => (ov.querySelector('#' + id) as HTMLInputElement | null)?.value ?? '';
        switch (act) {
            case 'close': ov.remove(); return;
            case 'back': view = 'main'; extra = ''; draw(); return;
            case 'link': { const repo = v('fg-git-repo').trim(), br = v('fg-git-branch').trim() || 'main'; await run('Linking…', async () => { await ctl.link(repo, br); }); return; }   // read first: run() redraws the panel
            case 'unlink': if (confirm('Unlink this project from GitHub? Files stay as they are.')) { ctl.unlink(); await load(false); draw(); } return;
            case 'diff': {
                const pre = [...ov.querySelectorAll<HTMLElement>('pre[data-diff-for]')].find(x => x.dataset.diffFor === path);
                if (!pre) return;   // the list was redrawn since the click
                if (pre.hidden) { pre.textContent = 'Loading…'; pre.hidden = false; try { pre.textContent = (await ctl.diff(path)).slice(0, 20000); } catch (x: any) { pre.textContent = String(x?.message ?? x); } } else pre.hidden = true;
                return;
            }
            case 'discard': if (confirm(`Discard your changes to ${path}? The file goes back to the last synced version.`)) await run('Discarding…', async () => { await ctl.discard([path]); }); return;
            case 'commit': {
                const msg = v('fg-git-msg'), only = selection ? [...selection] : undefined;
                await run('Committing…', async () => {
                    const r = await ctl.commit(msg, only);
                    if (r.ok === false) throw new Error(r.reason === 'moved' ? 'The branch changed on GitHub since this project last synced. Pull first (your edits are merged in), then commit again.' : r.reason === 'nothing' ? 'Nothing to commit' : r.reason === 'empty-workspace' ? 'This workspace has none of the repository\'s files, so committing would delete them all. Use Discard on its files to bring them back from the last sync.' : `Cannot commit: ${r.reason}`);
                    selection = null; note = ''; error = ''; typedMsg = '';
                });
                return;
            }
            case 'pull': await doPull(); return;
            case 'show-branches': await run('Loading branches…', async () => {
                const bs = await ctl.branches(); view = 'branches';
                extra = `<div>${bs.map(x => `<div class="fg-git-row"><span>${x.current ? '● ' : ''}<code>${escapeHtml(x.name)}</code></span><span>${x.current ? '' : `<button type="button" class="fg-modal-btn" data-act="switch" data-path="${escapeHtml(x.name)}">Switch</button> <button type="button" class="fg-modal-btn" data-act="merge-from" data-path="${escapeHtml(x.name)}">Merge into current</button>`}</span></div>`).join('')}</div>` +
                    `<p><input id="fg-git-newbranch" placeholder="new-branch-name" style="width:50%"> <button type="button" class="fg-modal-btn" data-act="new-branch">New branch from here</button></p>`;
            }, true); return;
            case 'switch': await run('Switching…', async () => {
                const r = await ctl.switchTo(path);
                if (r.ok === false) throw new Error(r.reason === 'dirty' ? 'There are uncommitted changes: commit, stash or discard them before switching branch.' : `Branch ${path} no longer exists`);
                view = 'main'; extra = '';
            }); return;
            case 'new-branch': { const name = v('fg-git-newbranch').trim(); if (!name) return; await run('Creating branch…', async () => { await ctl.newBranch(name); view = 'main'; extra = ''; }); return; }
            case 'merge-from': await run('Merging…', async () => {
                const mine = sum!.binding!.branch;
                const r = await ctl.mergeBranch(path);
                if (r.ok === true) { note = ''; view = 'main'; extra = ''; error = ''; await pullCore(); return; }
                if (r.reason === 'conflicts') { askConflicts(`Merging ${path} into ${mine}`, mine, path, r.conflicts, async x => { const q = await ctl.mergeBranch(path, x); if (q.ok !== true) return q.reason === 'conflicts' ? 'Still conflicting' : `Cannot merge: ${q.reason}`; view = 'main'; extra = ''; await pullCore(); return null; }); return; }
                throw new Error(r.reason === 'moved' ? `${mine} changed while merging: try again` : `Branch ${path} not found`);
            }); return;
            case 'show-stash': await run('Loading stash…', async () => {
                const ss = await ctl.stashes(); view = 'stash';
                extra = `<p><input id="fg-git-stashmsg" placeholder="stash message (optional)" style="width:60%"> <button type="button" class="fg-modal-btn" data-act="stash-save">Stash changes</button></p>` +
                    (ss.length ? ss.map(s => `<div class="fg-git-row"><span>${escapeHtml(s.message || '(no message)')} <small>${new Date(s.created).toLocaleString()} · ${Object.keys(s.changes).length} files</small></span><span><button type="button" class="fg-modal-btn" data-act="stash-pop" data-path="${escapeHtml(s.id)}">Apply</button> <button type="button" class="fg-modal-btn" data-act="stash-drop" data-path="${escapeHtml(s.id)}">Delete</button></span></div>`).join('') : '<p>No stashes.</p>');
            }, true); return;
            case 'stash-save': { const m = v('fg-git-stashmsg'); await run('Stashing…', async () => { if (!(await ctl.stash(m))) throw new Error('Nothing to stash'); view = 'main'; extra = ''; }); return; }
            case 'stash-pop': await run('Applying stash…', async () => {
                const r = await ctl.popStash(path);
                if (r.ok === false) throw new Error(r.reason === 'conflicts' ? `Not applied: these files changed since the stash: ${r.conflicts!.join(', ')}` : 'Stash not found');
                view = 'main'; extra = '';
            }); return;
            case 'stash-drop': if (confirm('Delete this stash?')) await run('Deleting…', async () => { await ctl.dropStash(path); view = 'main'; extra = ''; }); return;
            case 'show-history': await run('Loading history…', async () => {
                const h = await ctl.history(); view = 'history';
                extra = h.map(c => `<div class="fg-git-row"><span><code>${escapeHtml(c.sha.slice(0, 7))}</code> ${escapeHtml(c.message)}</span><small>${escapeHtml(c.author)} · ${escapeHtml(c.date.slice(0, 10))}</small></div>`).join('') || '<p>No commits.</p>';
            }, true); return;
            case 'show-publish': case 'do-publish': await run(act === 'do-publish' ? 'Publishing…' : 'Checking Pages…', async () => {
                const dirty = sum?.status && (sum.status.added.length + sum.status.modified.length + sum.status.deleted.length) > 0;
                const p = act === 'do-publish' ? await ctl.publish() : await ctl.pages();
                view = 'publish';
                const link = (u: string) => /^https?:\/\//i.test(u) ? `<a href="${escapeHtml(u)}" target="_blank" rel="noopener noreferrer">${escapeHtml(u)}</a>` : `<code>${escapeHtml(u)}</code>`;   // an address from a response is a link only when it is http(s)
                extra = `<p>${p.info.enabled ? `GitHub Pages serves <code>${escapeHtml(p.info.branch ?? '')}</code>${p.info.build ? ` — build: <b>${escapeHtml(p.info.build)}</b>` : ''}.` : 'GitHub Pages is not enabled for this repository.'}</p>` +
                    (p.info.buildError ? `<p class="fg-git-error" style="color:#c0392b">${escapeHtml(p.info.buildError)}</p>` : '') +
                    (p.info.githubUrl ? `<p>GitHub address: ${link(p.info.githubUrl)}</p>` : '') +
                    ('url' in p.site ? (p.info.enabled ? `<p>Address on this Worker: ${link(p.site.url)}</p>` : `<p>After publishing: <code>${escapeHtml(p.site.url)}</code></p>`) : `<p style="opacity:.7">${escapeHtml(p.site.reason)}.</p>`) +
                    (dirty ? '<p style="font-size:12px">You have uncommitted changes: Commit &amp; push to publish them.</p>' : '') +
                    `<button type="button" class="fg-modal-btn fg-modal-btn-ok" data-act="do-publish">${p.info.enabled && p.info.branch === p.branch ? 'Check again' : `Publish <code>${escapeHtml(p.branch)}</code>`}</button>`;
            }, true); return;
            case 'cancel-conflicts': conflicts = null; draw(); return;
            case 'apply-resolutions': {
                const c = conflicts!; conflicts = null;
                await run('Applying…', async () => { const msg = await c.retry(gatherResolutions(c)); if (msg) throw new Error(msg); });
                return;
            }
        }
    });

    draw();
    await load(true);
    draw();
}

Object.assign(window, { openGitPanel });
