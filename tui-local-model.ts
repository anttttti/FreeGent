// --detect-local (terminal UI): the model server that answers on this machine becomes the first model of the run. endpoint-detect.ts says what is
// listening; this picks the model and puts it first for this run only: the undo that useLocalModel returns takes it out again before the profile is saved.
import { detectEndpoint, LOCAL_ENDPOINT_PRESETS, type DetectResult, type DetectedModel } from './endpoint-detect.js';
import { KEYS } from './storage-keys.js';
import { isLocalAddress } from './privacy.js';

export interface LocalModel { server: string; baseUrl: string; apiFormat: DetectResult['apiFormat']; model: DetectedModel }
export interface LocalSearch { found: LocalModel | null; also: string[]; error?: string }

/** The usual ports of vLLM, Ollama, LM Studio and llama.cpp (or the one address named), asked at once; the first that lists a model wins. `wanted` is a model
 *  ID the server must list. The key goes only to a named address: a server that was found by probing never gets one (a stray listener on :8080 is not sent a cloud key). */
const DETECT_DEADLINE_MS = 10_000;
export async function findLocalModel(opts: { apiUrl?: string; key?: string; wanted?: string; level?: string; fetch?: typeof fetch; timeoutMs?: number; deadlineMs?: number } = {}): Promise<LocalSearch> {
    // At the Local privacy level an address off this machine and network is not asked (the guard is installed only after setup(), so the check is made here).
    if (opts.apiUrl && opts.level === 'local') {
        let host = ''; try { host = new URL(opts.apiUrl).hostname; } catch {}
        if (!isLocalAddress(host)) return { found: null, also: [], error: `${opts.apiUrl} is not on this machine or your local network, and Privacy is Local` };
    }
    const urls = opts.apiUrl ? [opts.apiUrl] : LOCAL_ENDPOINT_PRESETS.map(p => p.url);
    // Each request has its own timeout, but an Ollama that lists a hundred models is asked for each one's context size: the whole search has a deadline too, so boot does not wait for it (ZE30 D7).
    const deadline = new Promise<DetectResult[]>(res => { const t = setTimeout(() => res(urls.map(() => ({ ok: false, error: `no answer within ${DETECT_DEADLINE_MS / 1000} s` } as DetectResult))), opts.deadlineMs ?? DETECT_DEADLINE_MS); (t as any).unref?.(); });
    // The deadline applies to each server on its own: one slow server must not discard the answer of one that is up.
    const results = await Promise.all(urls.map((u, i) => Promise.race([detectEndpoint(u, opts.apiUrl ? opts.key : '', { fetch: opts.fetch, timeoutMs: opts.timeoutMs ?? 1500 }), deadline.then(r => r[i])])));
    const up = results.filter(r => r.ok);
    if (!up.length) return { found: null, also: [], error: opts.apiUrl ? results[0].error : `no model server answered at ${urls.join(', ')}` };
    const hit = up.find(r => !opts.wanted || r.models.some(m => m.id === opts.wanted));
    if (!hit) return { found: null, also: [], error: `${opts.wanted} is not listed by ${up.map(r => `${r.server} (${r.models.map(m => m.id).join(', ')})`).join(' or ')}` };
    // Without --model: the first model that is not an embedding or reranking one (Ollama lists those with the chat models).
    const model = opts.wanted ? hit.models.find(m => m.id === opts.wanted)! : hit.models.find(m => !/embed|rerank/i.test(m.id)) ?? hit.models[0];
    return { found: { server: hit.server, baseUrl: hit.baseUrl!, apiFormat: hit.apiFormat, model }, also: up.filter(r => r !== hit).map(r => `${r.server} at ${r.baseUrl}`) };
}

/** What the run needs of the model state (the window's functions of the same names). */
export interface ModelState {
    localStorage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
    getMainModelList(): string[]; saveMainModelList(list: string[]): void;
    getPausedMainModels(): string[]; savePausedMainModels(list: string[]): void;
    getDefaultMainModelList(): string[];
}

/** Registers the model as a custom one (its own address, API format and window, so the global OpenAI-compatible address stays as it was), puts it first and returns
 *  the function that takes it out again. The undo keeps what else changed in the session (other models moved, paused or added). */
export function useLocalModel(w: ModelState, l: LocalModel, key = ''): (() => void) & { setAside: string[] } {
    const ls = w.localStorage, id = l.model.id, spec = `custom|${id}`, tokens = l.model.contextTokens;
    const read = (k: string): any[] => { try { const a = JSON.parse(ls.getItem(k) || '[]'); return Array.isArray(a) ? a : []; } catch { return []; } };
    const isIt = (m: any) => m?.provider === 'custom' && m?.model === id;
    const before = { custom: read(KEYS.CUSTOM_MODELS).find(isIt), stored: ls.getItem(KEYS.MAIN_MODELS) !== null, context: ls.getItem(KEYS.OPENAI_CONTEXT),
        rank: w.getMainModelList().indexOf(spec), paused: w.getPausedMainModels().includes(spec) };
    // Another custom or vLLM model of the list that points at this very server (its own address, or the global one it falls back to) is the same server under a second
    // name (the ID the server reports can differ from the one configured by hand): it is set aside for this run, so the list does not call one server as two models.
    const norm = (u: string) => u.trim().replace(/\/+$/, '').toLowerCase().replace(/\/\/(127\.0\.0\.1|\[::1\])(?=[:/]|$)/, '//localhost');
    const mine = norm(l.baseUrl), globalUrl = ls.getItem(KEYS.OPENAI_URL) || 'http://localhost:8000/v1';   // the address _customEndpoint falls back to
    const customs = read(KEYS.CUSTOM_MODELS);
    const sameServer = (s: string) => {
        if (s === spec) return false;
        const e = customs.find((m: any) => (m?.provider === 'custom' || m?.provider === 'vllm') && `${m.provider}|${m.model}` === s);
        return !!e && norm(e.url || globalUrl) === mine;
    };
    const setAside = w.getMainModelList().map((s, rank) => ({ spec: s, rank })).filter(x => sameServer(x.spec));

    ls.setItem(KEYS.CUSTOM_MODELS, JSON.stringify([
        { provider: 'custom', model: id, label: id, released: '', contextK: l.model.contextK ?? 128, params: 0, media: ['text'], tools: true, thinking: false,
          note: 'local', url: l.baseUrl, key, apiFormat: l.apiFormat },
        // First: _customEndpoint takes the first custom or vllm entry of the model ID, so an older entry of the same ID (a --provider vllm run) must not shadow this one.
        ...read(KEYS.CUSTOM_MODELS).filter(m => !isIt(m))]));
    // The shared window is what the loop clamps to: the server's own number (the entry's K is rounded), left alone when the server did not say.
    if (tokens) ls.setItem(KEYS.OPENAI_CONTEXT, String(tokens));
    w.saveMainModelList([spec, ...w.getMainModelList().filter(s => s !== spec && !setAside.some(x => x.spec === s))]);
    if (before.paused) w.savePausedMainModels(w.getPausedMainModels().filter(s => s !== spec));

    const undo = () => {
        const custom = read(KEYS.CUSTOM_MODELS).filter(m => !isIt(m));
        ls.setItem(KEYS.CUSTOM_MODELS, JSON.stringify(before.custom ? [...custom, before.custom] : custom));
        const rest = w.getMainModelList().filter(s => s !== spec);
        // The model and what was set aside go back to their old places (ranks of the list as it was, so in ascending order).
        const back = [...setAside.filter(x => !rest.includes(x.spec)), ...(before.rank >= 0 ? [{ spec, rank: before.rank }] : [])].sort((a, b) => a.rank - b.rank);
        for (const x of back) rest.splice(Math.min(x.rank, rest.length), 0, x.spec);
        // A ranking that was never stored stays unstored while it is still the default, so later changes of the defaults reach this profile.
        if (!before.stored && JSON.stringify(rest) === JSON.stringify(w.getDefaultMainModelList())) ls.removeItem(KEYS.MAIN_MODELS);
        else w.saveMainModelList(rest);
        // Paused again in the session or not, the list holds the model once, and only when it was paused before the run.
        const paused = w.getPausedMainModels().filter(s => s !== spec);
        if (before.paused) paused.push(spec);
        if (paused.length !== w.getPausedMainModels().length || before.paused) w.savePausedMainModels(paused);
        if (tokens && ls.getItem(KEYS.OPENAI_CONTEXT) === String(tokens)) {
            if (before.context === null) ls.removeItem(KEYS.OPENAI_CONTEXT); else ls.setItem(KEYS.OPENAI_CONTEXT, before.context);
        }
    };
    return Object.assign(undo, { setAside: setAside.map(x => x.spec) });
}
