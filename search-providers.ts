// search-providers.js — FreeGent: web-search backends (Tavily / Brave / Wikipedia)
// Depends on: config.js globals (getTavilyKey, getBraveKey, getSearchProxy, getSearchProvider),
//             state.js (activeAbortController live binding).
import { getSearchProxy, getTavilyKey, getBraveKey, hasCfBraveKey, getSearchProvider, hasCfTavilyKey } from './config.js';
import { annotateUrl } from './fetch-blacklist.js';
import { activeAbortController } from './state.js';
import { combineSignals } from './abort.js';
import { getPrivacyLevel } from './privacy.js';
import { redactText } from './secrets.js';
import { storedCredentialValues } from './stored-credentials.js';

// The manual proxy is a Routed-level setting (Settings disables it below that) and resolveProxy() ignores it there; the Brave branch read it
// directly, so at Local privacy a saved LAN proxy still received every query (codex R251).
const _manualSearchProxy = (): string => getPrivacyLevel() === 'routed' ? getSearchProxy() : '';

// Combines the user-facing abort controller with a per-request hard timeout so
// search fetches always terminate even if the global controller is null or stale.
const SEARCH_TIMEOUT_MS = 30_000;
// Every network-backed search source gets it: the alternate web, academic and package sources in tools.ts had only Stop, so a source that
// stalled held the turn until the user stopped it (codex R252).
export function _searchSignal(): AbortSignal { return combineSignals(activeAbortController?.signal, SEARCH_TIMEOUT_MS)!; }

export async function tavilySearch(query: any): Promise<{ error: string; authFailed?: boolean; source?: undefined; results?: undefined; } | { source: string; results: any; error?: undefined; }> {
    const localKey  = getTavilyKey();
    const cfProxy   = typeof getEffectiveProxy === 'function' ? getEffectiveProxy() : '';

    // Use CF Worker POST proxy when the Worker has a key for this session or when the user's
    // own key needs a proxy to cross origins.  Fall back to a direct browser fetch
    // only when no proxy is available and the user has a local key.
    let resp: Response;
    try {
        if (cfProxy) {
            // Route through CF Worker POST proxy so it can inject its Worker key
            // (when localKey is absent) or just handle CORS (when localKey is present).
            const authHeaders: Record<string, string> = localKey
                ? { 'Authorization': `Bearer ${localKey}` }
                : {};   // Worker injects TAVILY_API_KEY when Authorization is empty
            resp = await fetch(cfProxy, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({
                    url:     'https://api.tavily.com/search',
                    method:  'POST',
                    headers: { 'Content-Type': 'application/json', ...authHeaders },
                    body:    JSON.stringify({ query, search_depth: 'basic', max_results: 5, include_answer: false }),
                }),
                signal:  _searchSignal(),
            });
        } else if (localKey) {
            // No proxy available — direct browser fetch (works only if Tavily allows CORS, or in dev)
            resp = await fetch('https://api.tavily.com/search', {
                method:  'POST',
                headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${localKey}` },
                body:    JSON.stringify({ query, search_depth: 'basic', max_results: 5, include_answer: false }),
                signal:  _searchSignal(),
            });
        } else {
            return { error: 'Tavily API key not configured.' };
        }
        if (!resp.ok) {
            if (resp.status === 401 || resp.status === 403) {
                let detail = '';
                try { detail = (await resp.json())?.detail?.error ?? ''; } catch {}
                // A 401 body can reflect the submitted Authorization value: it must not reach the tool result (codex R615).
                const hint = redactText(detail || 'invalid or expired API key — check Settings → Credentials', storedCredentialValues());
                return { error: `Tavily ${resp.status}: ${hint}`, authFailed: true };
            }
            return { error: `Tavily HTTP ${resp.status}` };
        }
        const data = await resp.json();
        // A reply with no results list is not "nothing found": Auto mode must try the next provider (codex R225).
        if (!Array.isArray(data?.results)) return { error: 'Tavily returned a reply without a results list' };
        const _an = typeof annotateUrl === 'function' ? annotateUrl : (u: string) => u;
        return {
            source:  'Tavily',
            results: data.results.filter((r: any) => r?.url).map((r: any) => ({ title: _clean(String(r.title ?? '')), url: _an(r.url), snippet: _clean((r.content || '').slice(0, 400)) }))
        };
    } catch (e: any) { return { error: `Tavily: ${e.message}` }; }
}

// Text a provider returns about a page can quote a key the page leaked; it reaches the model like any other tool result, so it is redacted like the error texts above.
const _clean = (text: string): string => redactText(text, storedCredentialValues());

export async function braveSearch(query: any): Promise<any> {
    const localKey    = getBraveKey();
    const manualProxy = _manualSearchProxy();   // user-configured custom proxy (legacy)
    const cfProxy     = typeof getEffectiveProxy === 'function' ? getEffectiveProxy() : '';
    const cfHasKey    = typeof hasCfBraveKey === 'function' && hasCfBraveKey();

    try {
        let resp: Response;

        if (manualProxy) {
            // Legacy path: user has a custom Brave proxy (e.g. self-hosted).
            // It expects ?q=query and optionally X-Brave-Key header.
            const headers: Record<string, string> = {};
            if (localKey) headers['X-Brave-Key'] = localKey;
            resp = await fetch(`${manualProxy.replace(/#.*$/, '')}${manualProxy.replace(/#.*$/, '').includes('?') ? '&' : '?'}q=${encodeURIComponent(query)}`, {
                headers,
                signal: _searchSignal(),
            });
        } else if (localKey || cfHasKey) {
            // Route through CF Worker POST proxy to Brave Search API.
            // Worker injects X-Subscription-Token from BRAVE_API_KEY when no local key.
            const braveHeaders: Record<string, string> = {};
            if (localKey) braveHeaders['X-Subscription-Token'] = localKey;
            const braveUrl = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=10`;
            // No proxy (headless): no CORS either, so call Brave directly with the user's key.
            if (!cfProxy && localKey) resp = await fetch(braveUrl, { headers: braveHeaders, signal: _searchSignal() });
            else if (!cfProxy) return { error: 'Brave search requires a proxy URL. Set it in Settings → Privacy (CORS Proxy / CF Worker URL).' };
            else resp = await fetch(cfProxy, {
                method:  'POST',
                headers: { 'Content-Type': 'application/json' },
                body:    JSON.stringify({ url: braveUrl, method: 'GET', headers: braveHeaders }),
                signal: _searchSignal(),
            });
        } else {
            return { error: 'Brave search requires a Brave API key (Settings → Credentials) or a proxy URL (Settings → Privacy).' };
        }

        if (!resp.ok) return { error: `Brave HTTP ${resp.status}` };
        const data = await resp.json();
        // Brave Search API v1 returns { web: { results: [...] } }; legacy proxies
        // may return { results: [...] } directly — support both.
        // A search with no web hits has no `web` section at all; any other reply without a list is not a search result, and is an error so
        // Auto mode tries the next provider instead of stopping at `results: undefined` (codex R224).
        const results = data?.web?.results ?? data?.results ?? (data?.type === 'search' && data.web === undefined ? [] : undefined);
        if (!Array.isArray(results)) return { error: 'Brave returned a reply without a results list' };
        const _an = typeof annotateUrl === 'function' ? annotateUrl : (u: string) => u;
        // The fields of the other providers (title, url, snippet), not Brave's whole result object (thumbnail, profile, meta_url, extra_snippets…): fewer tokens, and deep-research reads `snippet`, which Brave's own field name (`description`) left empty.
        return { source: 'Brave', results: results.filter((r: any) => r && typeof r === 'object' && r.url).map((r: any) => ({ title: _clean(String(r.title ?? '')), url: _an(r.url), snippet: _clean(String(r.description ?? r.snippet ?? r.content ?? '').slice(0, 400)) })) };
    } catch (e: any) { return { error: `Brave: ${e.message}` }; }
}

export async function wikipediaSearch(query: any): Promise<{ error: string; source?: undefined; results?: undefined; } | { source: string; results: any[]; error?: undefined; }> {
    try {
        // Full-text search, not `opensearch` (a title-prefix lookup): it returned nothing for 16 of 27 ordinary questions ("who invented the transistor"), and the no-result note then told the model to stop.
        const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=3&format=json&origin=*`;
        const r = await fetch(searchUrl, { signal: _searchSignal() });
        if (!r.ok) return { error: `Wikipedia HTTP ${r.status}` };
        const titles: string[] = ((await r.json())?.query?.search ?? []).map((x: any) => x.title);
        if (!titles?.length) return { source: 'Wikipedia', results: [] };
        let failedSummaries = 0, firstFailure = '';
        const summaries = await Promise.all(titles.slice(0, 3).map(async t => {
            try {
                const sr = await fetch(
                    `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(t)}`,
                    { signal: _searchSignal() }
                );
                if (!sr.ok) { failedSummaries++; firstFailure ||= `HTTP ${sr.status}`; return null; }
                const d = await sr.json();
                // A summary with no title, link or text is no result; counted as a failed one so an all-empty set is an error (codex R235).
                if (!d?.title || !d?.content_urls?.desktop?.page || !d?.extract) { failedSummaries++; firstFailure ||= 'summary without title, link or text'; return null; }
                const _u = d.content_urls.desktop.page;
                const _an = typeof annotateUrl === 'function' ? annotateUrl : (u: string) => u;
                return { title: _clean(String(d.title ?? '')), url: _an(_u), snippet: _clean(String(d.extract || '').slice(0, 1200)) };
            } catch (e: any) { failedSummaries++; firstFailure ||= String(e?.message ?? e).slice(0, 80); return null; }
        }));
        const usable = summaries.filter(Boolean);
        // Articles were found and none could be read: that is a failed search, not an empty one (and not "Wikipedia found nothing", codex R130).
        if (!usable.length && failedSummaries) return { error: `Wikipedia: found ${Math.min(titles.length, 3)} article(s) but could not retrieve their summaries (${firstFailure})` };
        return { source: 'Wikipedia', results: usable };
    } catch (e) { return { error: `Wikipedia: ${(e as any).message}` }; }
}

// Ordered fallback chain for 'auto' mode: try each configured provider in turn,
// return the first success. On auth failure (401/403), skip that provider
// immediately — retrying with the same bad key won't help.
export async function performWebSearch(query: any): Promise<any> {
    const sp        = getSearchProvider();
    const tavilyKey = getTavilyKey();
    const braveKey  = getBraveKey();
    const proxy     = _manualSearchProxy();
    const cfTavily  = typeof hasCfTavilyKey === 'function' && hasCfTavilyKey();
    const cfBrave   = typeof hasCfBraveKey  === 'function' && hasCfBraveKey();

    const hasTavily = !!(tavilyKey || cfTavily);
    const hasBrave  = !!(braveKey  || cfBrave || proxy);

    // Explicit provider: honour it, no fallback (user made a deliberate choice).
    if (sp !== 'auto') {
        if (sp === 'tavily')    return hasTavily ? tavilySearch(query) : { error: 'Tavily key not set.' };
        if (sp === 'brave')     return braveSearch(query);
        if (sp === 'wikipedia') return wikipediaSearch(query);
        return wikipediaSearch(query);
    }

    // Auto mode: build the candidate list from what's actually configured,
    // then try each in sequence until one succeeds.
    type SearchFn = () => Promise<any>;
    const candidates: Array<{ name: string; fn: SearchFn }> = [];
    if (hasTavily) candidates.push({ name: 'Tavily',    fn: () => tavilySearch(query) });
    if (hasBrave)  candidates.push({ name: 'Brave',     fn: () => braveSearch(query) });
    candidates.push(               { name: 'Wikipedia', fn: () => wikipediaSearch(query) });

    const errors: string[] = [];
    for (const { name, fn } of candidates) {
        const result = await fn();
        if (!result.error) {
            // Wikipedia only (no Tavily/Brave configured) and nothing found: say so, or the model
            // retries many reworded queries against an index that can't answer news/events/local ones.
            if (name === 'Wikipedia' && !errors.length && candidates.length === 1 && !result.results?.length) {
                return { ...result, note: 'No web search provider is available, so only Wikipedia was searched (encyclopedia articles, not current events or local info) and it found nothing. Do not retry with reworded queries. Tell the user live web search needs a Tavily or Brave key in Settings, or the Developer key entered in Settings; or use fetch_url on a known page.' };
            }
            // Earlier providers failed and Wikipedia answered: say why, so the model/user can see it.
            if (errors.length) return { ...result, skipped_providers: errors };
            return result;                         // success — done
        }
        errors.push(`${name}: ${result.error}`);
        // Auth failures are permanent for this key — no point retrying later providers
        // differently, but we do still continue to the next provider in the chain.
        console.warn(`[performWebSearch] ${name} failed, trying next provider. Error: ${result.error}`);
    }
    // All providers exhausted — return a combined error so the model knows what happened.
    return { error: `All search providers failed:\n${errors.map(e => `  • ${e}`).join('\n')}` };
}

// Window bridge for classic scripts.

