// Detects what an OpenAI-compatible model server is: its models, its API flavour and the context window, so that the
// Settings → Models forms need not be filled in by hand. One address and key go in; nothing is scanned: the usual local addresses are asked only by the terminal UI's --detect-local
// (tui-local-model.ts) and the Add model form's Detect local button.

/** contextK is the window in K (1024 tokens, rounded) for the forms; contextTokens is what the server reported, for a limit that must not be exceeded. */
export interface DetectedModel { id: string; contextK?: number; contextTokens?: number }
export interface DetectResult {
    ok: boolean;
    models: DetectedModel[];
    apiFormat: 'openai' | 'vllm' | 'ollama';
    server: string;          // 'vLLM' | 'Ollama' | 'llama.cpp' | 'LM Studio' | 'OpenAI-compatible'
    error?: string;
    /** The address the model list was read from (…/v1): the one to save, so that generation goes where detection went. */
    baseUrl?: string;
}

export const LOCAL_ENDPOINT_PRESETS = [
    { label: 'vLLM', url: 'http://localhost:8000/v1' },
    { label: 'Ollama', url: 'http://localhost:11434/v1' },
    { label: 'LM Studio', url: 'http://localhost:1234/v1' },
    // Strata (github.com/niko1221/strata) also serves OpenAI-compatible on :8080 and makes an API key by default: a 401 here asks for the key in the form.
    { label: 'llama.cpp / Strata', url: 'http://localhost:8080/v1' },
];

/** Each address is asked at once, with one deadline for all: an Ollama that lists a hundred models is asked for each one's context size, and one slow server
 *  must not discard or hold back the answer of one that is up. */
export async function detectAll(urls: string[], key: string, { deadlineMs = 10_000, ...opts }: Parameters<typeof detectEndpoint>[2] & { deadlineMs?: number } = {}): Promise<DetectResult[]> {
    let t: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<DetectResult>(res => { t = setTimeout(() => res({ ok: false, error: `no answer within ${deadlineMs / 1000} s` } as DetectResult), deadlineMs); (t as any).unref?.(); });
    try { return await Promise.all(urls.map(u => Promise.race([detectEndpoint(u, key, opts), late]))); }
    finally { clearTimeout(t); }
}

const ctxOf = (tokens: any): Pick<DetectedModel, 'contextK' | 'contextTokens'> => {
    const n = Number(tokens);
    return Number.isFinite(n) && n > 0 ? { contextK: Math.max(1, Math.round(n / 1024)), contextTokens: Math.floor(n) } : {};
};

async function getJson(f: typeof fetch, url: string, headers: Record<string, string>, timeoutMs: number, init: RequestInit = {}): Promise<any> {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
        const r = await f(url, { ...init, headers: { ...headers, ...(init.headers as any) }, signal: ctl.signal });
        if (!r.ok) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
        return await r.json().catch(() => { throw Object.assign(new Error('not JSON'), { notJson: true }); });
    } finally { clearTimeout(t); }
}

// Why a request failed, in words a person can act on.
export function explainDetectError(e: any, url: string, pageProtocol = ''): string {
    if (e?.notJson) return 'The server answered, but not with a JSON model list at /models. Check the address (it usually ends in /v1).';
    if (e?.status === 401 || e?.status === 403) return `The server refused the request (HTTP ${e.status}): an API key is needed, or the key is wrong.`;
    if (e?.status === 404) return 'Nothing answered at /models. Check the address (it usually ends in /v1).';
    if (e?.status) return `The server answered HTTP ${e.status}.`;
    if (e?.name === 'AbortError') return 'The server did not answer in time.';
    if (pageProtocol === 'https:' && /^http:\/\//i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url))
        return 'The browser blocks a plain-http address from an https page (mixed content). Use https for the server, or open FreeGent over http.';
    if (/^https:\/\//i.test(url))
        return 'Could not connect over https. If the server has no TLS certificate (vLLM and llama.cpp serve plain http unless started with --ssl-keyfile/--ssl-certfile; its log then shows "Invalid HTTP request"), use http:// for localhost, or put a TLS proxy (Caddy, tailscale serve) in front.';
    return 'Could not connect. Is the server running, and does it allow this page\'s origin (CORS)? Ollama: set OLLAMA_ORIGINS.';
}

export async function detectEndpoint(rawUrl: string, key = '', opts: { fetch?: typeof fetch; timeoutMs?: number; pageProtocol?: string } = {}): Promise<DetectResult> {
    const f = opts.fetch ?? fetch;
    const timeoutMs = opts.timeoutMs ?? 6000;
    const base = rawUrl.trim().replace(/[?#].*$/, '').replace(/\/+$/, '');   // a query or fragment would swallow the /v1/models appended below
    const fail = (error: string): DetectResult => ({ ok: false, models: [], apiFormat: 'openai', server: '', error });
    if (!/^https?:\/\//i.test(base)) return fail('Enter an address starting with http:// or https://.');
    const root = base.replace(/\/(?:v1|api)$/, '');
    const v1 = /\/v1$/.test(base) ? base : `${root}/v1`;
    const headers: Record<string, string> = key ? { Authorization: `Bearer ${key}` } : {};

    let list: any;
    try { list = await getJson(f, `${v1}/models`, headers, timeoutMs); }
    catch (e: any) { return fail(explainDetectError(e, base, opts.pageProtocol)); }
    // Rows that are not objects (a null among them) are dropped; a list with no usable id is an answer to report, not a crash in the form (Y006).
    const data: any[] = (Array.isArray(list?.data) ? list.data : Array.isArray(list?.models) ? list.models : []).filter((m: any) => m && typeof m === 'object');
    if (!data.length) return fail('The server answered, but lists no models (is a model loaded?).');
    const models: DetectedModel[] = data.map(m => ({ id: String(m.id ?? m.name ?? m.model), ...ctxOf(m.max_model_len) })).filter(m => m.id && m.id !== 'undefined');
    if (!models.length) return fail('The server lists models, but none has an id (the list has no "id" or "name" fields).');

    let server = 'OpenAI-compatible';
    let apiFormat: DetectResult['apiFormat'] = 'openai';
    if (data.some(m => m.max_model_len != null)) { server = 'vLLM'; apiFormat = 'vllm'; }
    else {
        // Ollama: its native tag list; the context of a model comes from /api/show.
        try {
            const tags = await getJson(f, `${root}/api/tags`, headers, timeoutMs);
            if (Array.isArray(tags?.models)) {
                server = 'Ollama'; apiFormat = 'ollama';
                // Four requests at a time: a server that lists a hundred models is not asked for all of them at once.
                let next = 0;
                const lane = async () => { for (let i = next++; i < models.length; i = next++) { const m = models[i];
                    try {
                        const info = await getJson(f, `${root}/api/show`, headers, timeoutMs, { method: 'POST', body: JSON.stringify({ model: m.id }), headers: { 'Content-Type': 'application/json' } });
                        const ctxKey = Object.keys(info?.model_info ?? {}).find(k => k.endsWith('.context_length'));
                        Object.assign(m, ctxOf(ctxKey ? info.model_info[ctxKey] : undefined));
                    } catch { /* the context stays unknown */ }
                } };
                await Promise.all(Array.from({ length: Math.min(4, models.length) }, lane));
            }
        } catch { /* not Ollama */ }
        if (server === 'OpenAI-compatible') {
            try {
                const lm = await getJson(f, `${root}/api/v0/models`, headers, timeoutMs);
                if (Array.isArray(lm?.data)) {
                    server = 'LM Studio';
                    for (const m of models) Object.assign(m, ctxOf(lm.data.find((x: any) => x.id === m.id)?.max_context_length));
                }
            } catch { /* not LM Studio */ }
        }
        if (server === 'OpenAI-compatible') {
            try {
                const props = await getJson(f, `${root}/props`, headers, timeoutMs);
                const n = props?.default_generation_settings?.n_ctx ?? props?.n_ctx;
                if (n != null) { server = 'llama.cpp'; for (const m of models) Object.assign(m, ctxOf(n)); }
            } catch { /* not llama.cpp */ }
        }
    }
    return { ok: true, models, apiFormat, server, baseUrl: v1 };
}
