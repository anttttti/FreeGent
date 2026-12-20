// git-transport.ts — the `call` that git-remote.ts runs on: one GitHub REST request from the page.
//   own token  -> straight to api.github.com (GitHub sends CORS headers); commits are that account's.
//   shared     -> through the proxy envelope (POST {url, method, headers, body}); the Worker adds its GITHUB_TOKEN for a request
//                 that carries the Developer key (proxy.ts adds that header on the default Worker), so everyone on it commits as one user.
//   none       -> refused here with a message that says what to set.
// GETs are conditional (ETag): a 304 costs no rate limit and returns the cached body.
import type { GhCall, Person, PushArgs } from './git-remote.js';

export type GhAuth = { mode: 'own'; token: string; via?: string } | { mode: 'shared'; proxy: string; devKey?: string } | { mode: 'none' };
export interface GhRate { remaining: number | null; reset: number | null }   // reset: epoch seconds

const API = 'https://api.github.com';
const num = (v: string | null) => (v === null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// Own token wins; else the shared one when a Developer key and a Worker exist. The local dev server's /api/proxy is not a Worker (it holds no
// shared GitHub token); a key it holds is a placeholder in the settings (__fgsk__…), which only that proxy can swap for the real one: send through it.
const isWorkerProxy = (proxy?: string) => !!proxy && !/\/api\/proxy\/?$/.test(proxy);
export function chooseGhAuth(s: { token?: string; devKey?: string; proxy?: string }): GhAuth {
    // A placeholder is only meaningful to the local dev proxy, which swaps it for the server's key: a Worker (or any other host) must never be sent one
    // (the dev server refuses to forward a server key to a non-local host), so with a Worker as the proxy it falls through to the shared token or none.
    const placeholder = !!s.token && /^__fgsk__/.test(s.token);
    if (s.token && !placeholder) return { mode: 'own', token: s.token };
    if (placeholder && s.proxy && !isWorkerProxy(s.proxy)) return { mode: 'own', token: s.token!, via: s.proxy };
    if (s.devKey && isWorkerProxy(s.proxy)) return { mode: 'shared', proxy: s.proxy!, devKey: s.devKey };
    return { mode: 'none' };
}

export function makeGhCall(auth: GhAuth, opts: { fetch?: typeof fetch; onRate?: (r: GhRate) => void; timeoutMs?: number } = {}): GhCall {
    const rawFetch = opts.fetch ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
    // A stalled connection ended no request and blocked the whole git operation: the answer's start is waited for 60 s.
    const doFetch: typeof fetch = async (input, init) => {
        const ctl = new AbortController(), ms = opts.timeoutMs ?? 60_000, timer = setTimeout(() => ctl.abort(), ms);
        try { return await rawFetch(input, { ...init, signal: ctl.signal }); }
        catch (e: any) { throw ctl.signal.aborted ? new Error(`GitHub did not answer within ${Math.round(ms / 1000)} s`) : e; }
        finally { clearTimeout(timer); }
    };
    const etags = new Map<string, { etag: string; json: any }>();   // per call function, so per identity
    const call = async (method: Parameters<GhCall>[0], path: string, body?: any, fresh = false): Promise<{ status: number; json: any }> => {
        if (auth.mode === 'none') throw new Error('GitHub needs a token: add your own in Settings → Credentials, or set a Developer key to use the shared one');
        const url = API + path;
        const cached = method === 'GET' && !fresh ? etags.get(path) : undefined;
        const headers: Record<string, string> = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' };
        if (cached) headers['If-None-Match'] = cached.etag;
        const payload = body === undefined ? undefined : JSON.stringify(body);
        if (payload !== undefined) headers['Content-Type'] = 'application/json';   // also inside a proxy envelope: the proxy forwards these headers as they are
        const envelope = (proxy: string, outer: Record<string, string>) => doFetch(proxy, { method: 'POST', headers: { 'Content-Type': 'application/json', ...outer },
            body: JSON.stringify({ url, method, headers: { ...headers, 'User-Agent': 'FreeGent' }, ...(payload !== undefined ? { body: payload } : {}) }) });   // GitHub refuses a request with no User-Agent, and a page cannot set one
        let resp: Response;
        if (auth.mode === 'own' && !auth.via) {
            headers.Authorization = `Bearer ${auth.token}`;
            resp = await doFetch(url, { method, headers, body: payload });
        } else if (auth.mode === 'own') {
            headers.Authorization = `Bearer ${auth.token}`;   // a placeholder the dev proxy replaces
            resp = await envelope(auth.via!, {});
        } else {
            // The Developer key goes to the Worker it unlocks (installPassHeader adds it only for the default one: a custom Worker needs it here).
            resp = await envelope(auth.proxy, auth.devKey ? { 'X-FG-Dev-Key': auth.devKey } : {});
        }
        const remaining = num(resp.headers.get('x-ratelimit-remaining')), reset = num(resp.headers.get('x-ratelimit-reset'));
        if (remaining !== null || reset !== null) opts.onRate?.({ remaining, reset });
        if (resp.status === 304 && cached) return { status: 200, json: cached.json };
        if (resp.status === 304 && method === 'GET' && !fresh) return call(method, path, body, true);   // the entry was evicted while this request was out: ask again without the validator (R116-3)
        // The 60 s above end with the answer's start: a server that sends headers and stalls the body held the operation for good (F-R22-3).
        let _bodyTimer: ReturnType<typeof setTimeout>;
        const text = await Promise.race([resp.text(), new Promise<never>((_, rej) => { _bodyTimer = setTimeout(() => { resp.body?.cancel?.().catch?.(() => {}); rej(new Error(`GitHub did not finish its answer within ${Math.round((opts.timeoutMs ?? 60_000) / 1000)} s`)); }, opts.timeoutMs ?? 60_000); })]).finally(() => clearTimeout(_bodyTimer));
        let json: any = null;
        try { json = text ? JSON.parse(text) : null; } catch { json = { message: text.slice(0, 200) }; }
        // GitHub says "rate limit" in a 403 or 429; the reset time tells the user when to retry.
        if ((resp.status === 403 || resp.status === 429) && (remaining === 0 || /rate limit/i.test(String(json?.message)))) {
            const when = reset ? ` Resets at ${new Date(reset * 1000).toISOString().slice(11, 16)} UTC.` : '';
            throw new Error(`GitHub rate limit reached.${when}${auth.mode === 'shared' ? ' The shared token is used by everyone on this Worker: add your own in Settings → Credentials.' : ''}`);
        }
        // Through a proxy a refusal arrives as {error}: show its words, not a bare status.
        if ((auth.mode === 'shared' || (auth.mode === 'own' && auth.via)) && json && typeof json.error === 'string' && resp.status >= 400) json = { ...json, message: json.error };   // the Worker and the dev proxy answer {error}
        const etag = resp.headers.get('etag');
        if (method === 'GET' && resp.status === 200 && etag) {
            etags.delete(path); etags.set(path, { etag, json });
            while (etags.size > 300) etags.delete(etags.keys().next().value as string);   // every blob ever fetched stayed for the life of the page (T3)
        }
        return { status: resp.status, json };
    };
    return (method, path, body) => call(method, path, body);
}

// The page's call: settings → auth → call. Lazy imports keep config.ts out of tests of the pure parts above.
export async function ghCallFromSettings(opts: { onRate?: (r: GhRate) => void } = {}): Promise<{ call: GhCall; auth: GhAuth }> {
    const [{ ls, getLocalApiProxy }, { getDevKey }] = await Promise.all([import('../config.js'), import('../proxy.js')]);
    const auth = chooseGhAuth({ token: ls('fg_github_token'), devKey: getDevKey(), proxy: getLocalApiProxy() });
    return { call: makeGhCall(auth, opts), auth };
}

// Who a commit says it is by. Own token: no author or committer at all, so GitHub uses the token's account (the one identity the API can vouch for).
// Shared token: the person's display name as author (self-declared: the Developer key identifies the group), the token owner stays the committer.
// The email is never one that could belong to a real GitHub account.
export function commitIdentity(auth: GhAuth, p: { name?: string; coAuthors?: Person[] } = {}): Pick<PushArgs, 'author' | 'committer' | 'coAuthors'> {
    const out: Pick<PushArgs, 'author' | 'committer' | 'coAuthors'> = {};
    if (p.coAuthors?.length) out.coAuthors = p.coAuthors;
    const name = (p.name || '').trim().slice(0, 80);
    if (auth.mode === 'shared' && name) out.author = { name, email: `${name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'user'}@users.noreply.freegent.ai` };
    return out;
}
