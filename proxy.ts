// proxy.ts — FreeGent: the one place that decides which proxy a request goes through.
//
//   'get'   plain-GET path (fetch_url, search, arXiv): manual proxy → headless '' → CF Worker on a
//           static host → same-origin /api/proxy.
//   'post'  LLM-POST path: same as 'get' (the Worker only forwards allow-listed LLM hosts for POST).
//   'local' the local dev server only — manual proxy and the CF Worker are never used. MCP uses
//           this: MCP servers are arbitrary user-chosen hosts the Worker's POST allow-list would
//           refuse, and the user's MCP credentials must not go through a shared proxy. On a static
//           host or headless it is '' (direct fetch), which is a deliberate policy, not an omission.
import { isStaticHost } from './static-hosts.js';
import { getPrivacyLevel, parsePrivacyLevel, privacyBlockReason, proxiedTarget, proxiedTargets, PRIVACY_LABELS } from './privacy.js';

export const DEFAULT_CF_WORKER = 'https://proxy.freegent.ai';
type ProxyKind = 'get' | 'post' | 'local';

export function resolveProxy(kind: ProxyKind, manual = ''): string {
    // Settings → Privacy: below "Default" no hosted or custom Worker is used. The local server's own
    // /api/proxy stays, because it runs on this machine and holds the credentials-file keys.
    const restricted = getPrivacyLevel() !== 'routed';
    if (restricted) manual = '';
    if (kind !== 'local' && manual) return kind === 'post' ? manual.replace(/\/$/, '') : manual;
    // Headless (fg-run, benchmarks) has no local server and no CORS: fetch directly. The TUI at Routed with a Developer key goes through the Worker, as the WebUI does.
    if ((window as any)._fgHeadless) return kind !== 'local' && tuiRouted() ? DEFAULT_CF_WORKER : '';
    try {
        if (isStaticHost(window.location.hostname)) return kind === 'local' || restricted ? '' : DEFAULT_CF_WORKER;
        // Same-origin /api/proxy also covers LAN-IP access (https://192.168.1.28:5000), avoiding CORS.
        return `${window.location.origin}/api/proxy`;
    } catch { return ''; }
}

/** The origins of the Workers this app talks to: the default one and the one set in Settings → Privacy (a bare host is read as https://, codex R764). */
export function workerOrigins(): string[] {
    let manual = '';
    // A trailing dot is the same host (privacyBlockReason drops it from the request side), so it is dropped here too (R104-F1).
    try { const v = (localStorage.getItem('fg_search_proxy') || '').trim(); if (v) manual = new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).origin.replace(/\.(?=(?::\d+)?$)/, ''); } catch { /* unusable setting */ }
    return [new URL(DEFAULT_CF_WORKER).origin, manual].filter(Boolean);
}
/** True when `url` is on one of our Workers' origins: only those may answer with X-FG-Session-Required or X-FG-Guest (S9). */
export function isWorkerUrl(url: string): boolean {
    try { return workerOrigins().includes(new URL(url).origin); } catch { return false; }
}

/** True when `url` is on the default Worker's origin. A string prefix test also matched
 *  https://proxy.freegent.ai.example.com and would have sent the Developer key there. */
export function isDefaultWorkerUrl(url: string): boolean {
    try { return new URL(url).origin === new URL(DEFAULT_CF_WORKER).origin; }
    catch { return false; }
}

/** The Developer key (localStorage fg_dev_key; was fg_pass, moved on first read). Unlocks the Worker's
 *  keys (Worker keys) and turns on developer logging (dev-log.ts). Empty string when unset. */
export const DEV_KEY_LS = 'fg_dev_key';
export function getDevKey(): string {
    try {
        let v = localStorage.getItem(DEV_KEY_LS);
        if (v === null) {
            const old = localStorage.getItem('fg_pass');
            if (old !== null) { localStorage.setItem(DEV_KEY_LS, old); localStorage.removeItem('fg_pass'); v = old; }
        }
        return v ?? '';
    } catch { return ''; }
}

/** The TUI with Privacy set to Routed (--privacy, /set fg_privacy_level) and a Developer key: its requests go through the Worker, as in the WebUI.
 *  Unset, or without the key, it calls the providers directly like every headless run: the Worker serves FreeGent's own pages, and a terminal has no
 *  Turnstile session to show it for the keyless calls. */
export function tuiRouted(): boolean {
    try { return !!(window as any)._fgTui && parsePrivacyLevel(localStorage.getItem('fg_privacy_level')) === 'routed' && !!getDevKey(); } catch { return false; }
}

// Requests to the CF Worker carry the saved Developer key, if any.
export function installPassHeader(): void { window.fetch = withPassHeader(window.fetch); }
export function withPassHeader(_origFetch: typeof fetch): typeof fetch {
    return function (input: any, init?: any) {
        try {
            const url = typeof input === 'string' ? input : input?.url ?? String(input);
            const pass = getDevKey();
            if (pass && typeof url === 'string' && isDefaultWorkerUrl(url)) {
                const headers = new Headers(init?.headers ?? (typeof input === 'object' ? input.headers : undefined));
                headers.set('X-FG-Dev-Key', pass);
                // The Worker answers only FreeGent's own origins, and a terminal sends none: with the key it presents itself as the hosted site (a browser ignores this header).
                if ((window as any)._fgTui) headers.set('Origin', 'https://freegent.ai');
                return _origFetch.call(window, input, { ...init, headers });
            }
        } catch {}
        return _origFetch.call(window, input, init);
    } as typeof fetch;
}

/** Enforce Settings → Privacy on every window.fetch. "Provider-only" refuses the hosted and the custom Worker;
 *  "Local" refuses anything but this machine and the local network, looking inside requests to the local
 *  server's /api/proxy for the address it would fetch. The refusal is an Error with name PrivacyBlockedError. */
export function installPrivacyGuard(): void {
    if ((window as any)._fgPrivacyGuard) return;
    (window as any)._fgPrivacyGuard = true;
    window.fetch = withPrivacyGuard(window.fetch);
}
export function withPrivacyGuard(_origFetch: typeof fetch): typeof fetch {
    return function (input: any, init?: any) {
        let guarded = false;
        try {
            const level = getPrivacyLevel();
            if (level !== 'routed') {
                guarded = true;
                const url = typeof input === 'string' ? input : input?.url ?? String(input);
                const pageOrigin = window.location.origin;
                const ctx = { pageOrigin, workerOrigins: [DEFAULT_CF_WORKER, ...workerOrigins()] };
                const refuse = (why: string) => { const e = new Error(why); e.name = 'PrivacyBlockedError'; return Promise.reject(e); };
                const check = (body: unknown) => { const all = proxiedTargets(url, body, pageOrigin); for (const t of all.length ? all : [url]) { const r = privacyBlockReason(t, level, ctx); if (r) return r; } return null; };
                // A call to the local proxy whose envelope is not in init.body as a string: a prebuilt Request carries it inside, and its
                // target was never looked at (codex R228). The Request's copy is read first; a body that cannot be read as text is refused.
                if (proxiedTarget(url, '{"url":"x"}', pageOrigin) !== null && init?.body == null && typeof Request !== 'undefined' && input instanceof Request && input.method !== 'GET') {
                    return input.clone().text().then(body => { const why = check(body); return why ? refuse(why) : _origFetch.call(window, input, init); });
                }
                if (init?.body != null && typeof init.body !== 'string' && proxiedTarget(url, '{"url":"x"}', pageOrigin) !== null)
                    return refuse(`Blocked by Settings → Privacy (${PRIVACY_LABELS[level]}): a request to the local proxy whose target cannot be read.`);
                const why = check(init?.body);
                if (why) return refuse(why);
            }
        } catch (e: any) {
            // Below Routed a request the guard could not judge is refused, not sent (S11); at Routed there was nothing to judge.
            if (guarded) { console.warn('[privacy] the guard failed on a request and refused it:', e?.message); const err = new Error('Blocked by Settings → Privacy: the request could not be checked.'); err.name = 'PrivacyBlockedError'; return Promise.reject(err); }
            console.warn('[privacy] the guard failed on a request:', e?.message);
        }
        return _origFetch.call(window, input, init);
    } as typeof fetch;
}
