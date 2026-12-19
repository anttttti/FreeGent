// git-pages.ts — publishing a project's branch with GitHub Pages: enable or re-point Pages through the API, read its state, and work out the
// address on the Worker's sites domain (cf-worker/worker.js "Published sites"). The commit that makes the site is an ordinary push.
import { need, type GhCall } from './git-remote.js';

export interface PagesInfo { enabled: boolean; buildType?: string; githubUrl?: string; branch?: string; path?: string; build?: 'built' | 'building' | 'errored' | null; buildError?: string }

export async function pagesInfo(call: GhCall, repo: string): Promise<PagesInfo> {
    const r = await call('GET', `/repos/${repo}/pages`);
    if (r.status === 404) return { enabled: false };
    if (r.status < 200 || r.status >= 300) throw new Error(`GitHub Pages: could not read the settings (${r.status}): ${String(r.json?.message ?? '').slice(0, 200)}`);
    const info: PagesInfo = { enabled: true, buildType: r.json.build_type, githubUrl: r.json.html_url, branch: r.json.source?.branch, path: r.json.source?.path, build: null };
    const b = await call('GET', `/repos/${repo}/pages/builds/latest`).catch(() => null);   // best effort: a new site has no build yet
    if (b && b.status === 200) { info.build = b.json.status ?? null; if (b.json.error?.message) info.buildError = String(b.json.error.message).slice(0, 300); }
    return info;
}

// Turn Pages on for `branch` (or point it there), then report the state. A private repository on a plan without Pages answers 422/403: shown as is.
export async function enablePages(call: GhCall, repo: string, branch: string, wantPath?: string): Promise<PagesInfo> {
    const cur = await pagesInfo(call, repo);
    // A site an Actions workflow builds has no source branch to set: a PUT would fail or fight the workflow (R20-6).
    if (cur.enabled && cur.buildType === 'workflow') throw new Error('This GitHub Pages site is published by a GitHub Actions workflow: change the workflow, not the branch setting.');
    // A site already served from a folder (/docs) keeps it unless the caller names another: publishing must not move it to the root.
    const path = wantPath ?? (cur.enabled && cur.path ? cur.path : '/');
    if (!cur.enabled) await need(call, 'POST', `/repos/${repo}/pages`, { source: { branch, path } });
    else if (cur.branch !== branch || cur.path !== path) await need(call, 'PUT', `/repos/${repo}/pages`, { source: { branch, path } });
    return pagesInfo(call, repo);
}

// https://<owner>--<repo><suffix>, or why there is none. GitHub serves a repo's site under a case-sensitive path and a host name has no case, so the
// repository name must already be lowercase letters, digits and hyphens; the owner is matched case-insensitively.
export function siteUrl(repo: string, suffix: string | null | undefined): { url: string } | { reason: string } {
    if (!suffix) return { reason: 'This Worker has no sites domain set up (SITES_SUFFIX)' };
    const [owner, name] = repo.split('/');
    if (!owner || !name) return { reason: 'Not an owner/name repository' };
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return { reason: `The repository name “${name}” has characters a site address cannot (use lowercase letters, digits and hyphens)` };
    if (!/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/.test(owner)) return { reason: `The owner “${owner}” cannot be part of a site address` };
    return { url: `https://${owner.toLowerCase()}--${name}${suffix}/` };
}

// Where the Worker says sites live (GET /keys → sitesSuffix); null when it has none or cannot be asked (offline, privacy level).
export async function sitesSuffix(worker: string): Promise<string | null> {
    try {
        const r = await fetch(`${worker.replace(/\/$/, '')}/keys`, { signal: AbortSignal.timeout(15_000) });   // a Worker that never answers must not leave the git panel busy
        const s = (await r.json())?.sitesSuffix;
        return typeof s === 'string' && /^\.[a-z0-9]+(?:[.-][a-z0-9]+)*$/i.test(s) ? s : null;
    } catch { return null; }
}
