import { findLocalModel, useLocalModel, type LocalModel, type ModelState } from '../tui/tui-local-model.js';

const json = (body: any, status = 200) => ({ ok: status < 400, status, json: async () => body }) as any;
// A machine where only some of the usual servers are up: `up` maps "host:port" to routes. Every request is recorded.
const machine = (up: Record<string, Record<string, any>>) => {
    const seen: Array<{ url: string; auth?: string }> = [];
    const fetch = (async (url: any, init: any) => {
        seen.push({ url: String(url), auth: init?.headers?.Authorization });
        const m = /^https?:\/\/([^/]+)(\/.*)$/.exec(String(url));
        const routes = m && up[m[1]];
        if (!routes) throw Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
        return m![2] in routes ? json(routes[m![2]]) : json({}, 404);
    }) as any;
    return { fetch, seen };
};
const vllm = { '/v1/models': { data: [{ id: 'Qwen/Qwen3-32B', max_model_len: 20000 }] } };
const ollama = { '/v1/models': { data: [{ id: 'nomic-embed-text' }, { id: 'qwen3:8b' }] }, '/api/tags': { models: [] },
    '/api/show': { model_info: { 'qwen3.context_length': 40960 } } };

describe('findLocalModel', () => {
    it('takes the first server of the usual ports that lists a model, with the real window, and names the others', async () => {
        const { fetch } = machine({ 'localhost:11434': ollama, 'localhost:8000': vllm });
        const r = await findLocalModel({ fetch });
        expect(r.found).toMatchObject({ server: 'vLLM', baseUrl: 'http://localhost:8000/v1', apiFormat: 'vllm', model: { id: 'Qwen/Qwen3-32B', contextTokens: 20000, contextK: 20 } });
        expect(r.also).toEqual(['Ollama at http://localhost:11434/v1']);
    });
    it('skips an embedding model when the server lists it first', async () => {
        const r = await findLocalModel({ fetch: machine({ 'localhost:11434': ollama }).fetch });
        expect(r.found?.model.id).toBe('qwen3:8b');
        expect(r.found?.model.contextTokens).toBe(40960);
    });
    it('--model picks the server that lists it, and an unlisted one is reported', async () => {
        const { fetch } = machine({ 'localhost:8000': vllm, 'localhost:11434': ollama });
        expect((await findLocalModel({ fetch, wanted: 'nomic-embed-text' })).found).toMatchObject({ server: 'Ollama', model: { id: 'nomic-embed-text' } });
        const miss = await findLocalModel({ fetch, wanted: 'nope' });
        expect(miss.found).toBeNull();
        expect(miss.error).toMatch(/nope is not listed by vLLM \(Qwen\/Qwen3-32B\) or Ollama/);
    });
    it('a slow server at the deadline does not discard the answer of one that is up', async () => {
        const up = machine({ 'localhost:8000': vllm }).fetch;
        const fetch = ((url: any, init: any) => String(url).includes(':8000') ? up(url, init) : new Promise(() => {})) as any;
        const r = await findLocalModel({ fetch, deadlineMs: 50, timeoutMs: 10_000 });
        expect(r.found).toMatchObject({ server: 'vLLM' });
    });
    it('gives up after the whole-search deadline, not only each request\'s own timeout (ZE30 D7)', async () => {
        const hang = (() => new Promise(() => {})) as any;
        const r = await findLocalModel({ fetch: hang, timeoutMs: 60_000, deadlineMs: 30 });
        expect(r.found).toBeNull();
        expect(r.error).toBeTruthy();
    });
    it('reports when nothing answers, and why a named address failed', async () => {
        const none = await findLocalModel({ fetch: machine({}).fetch });
        expect(none.found).toBeNull();
        expect(none.error).toMatch(/no model server answered at http:\/\/localhost:8000\/v1, .*:11434.*:1234.*:8080/);
        const named = await findLocalModel({ fetch: machine({ 'gpu:8000': { '/v1/models': {} } }).fetch, apiUrl: 'http://gpu:8000/v1' });
        expect(named.error).toMatch(/lists no models/);
    });
    it('does not ask an address off the network at the Local privacy level (the guard is not installed yet)', async () => {
        const m = machine({ 'gpu.example.com:8000': vllm, 'gpu:8000': vllm });
        const r = await findLocalModel({ fetch: m.fetch, apiUrl: 'https://gpu.example.com:8000/v1', key: 'sk', level: 'local' });
        expect(r.found).toBeNull();
        expect(r.error).toMatch(/not on this machine or your local network/);
        expect(m.seen).toEqual([]);
        expect((await findLocalModel({ fetch: m.fetch, apiUrl: 'http://gpu:8000/v1', level: 'local' })).found).not.toBeNull();   // a LAN name is fine
    });
    it('asks an Ollama server for the context of at most four models at a time', async () => {
        const models = Array.from({ length: 40 }, (_, i) => ({ id: `m-${i}` }));
        let running = 0, peak = 0;
        const fetch = (async (url: any, init: any) => {
            const u = String(url);
            if (!u.startsWith('http://localhost:11434')) throw new Error('connect ECONNREFUSED');
            if (u.endsWith('/v1/models')) return json({ data: models });
            if (u.endsWith('/api/tags')) return json({ models: [] });
            if (u.endsWith('/api/show')) {
                running++; peak = Math.max(peak, running);
                await new Promise(r => setTimeout(r, 1));
                running--;
                return json({ model_info: { 'x.context_length': 8192 } });
            }
            return json({}, 404);
        }) as any;
        const r = await findLocalModel({ fetch, wanted: 'm-0' });
        expect(r.found?.model.id).toBe('m-0');
        expect(peak).toBeGreaterThan(0);
        expect(peak).toBeLessThanOrEqual(4);
    });
    it('sends the key only to an address that was named, never to the ports it probes', async () => {
        const probed = machine({ 'localhost:8000': vllm });
        await findLocalModel({ fetch: probed.fetch, key: 'sk-secret' });
        expect(probed.seen.length).toBeGreaterThan(0);
        expect(probed.seen.filter(s => s.auth)).toEqual([]);
        const named = machine({ 'gpu:8000': vllm });
        await findLocalModel({ fetch: named.fetch, key: 'sk-secret', apiUrl: 'http://gpu:8000/v1' });
        expect(named.seen.every(s => s.auth === 'Bearer sk-secret')).toBe(true);
    });
});

// The window's model state, kept in memory with the catalog check of getMainModelList (a spec must have a registered custom model).
const DEFAULTS = ['google|gemma-4-31b-it', 'groq|openai/gpt-oss-120b'];
function state(initial: Record<string, string> = {}) {
    const store = new Map(Object.entries(initial));
    const localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) };
    const arr = (k: string) => JSON.parse(store.get(k) ?? '[]');
    const w: ModelState = {
        localStorage,
        getMainModelList: () => store.has('fg_main_models') ? arr('fg_main_models').filter((s: string) => DEFAULTS.includes(s) || arr('fg_custom_models').some((m: any) => `${m.provider}|${m.model}` === s)) : [...DEFAULTS],
        saveMainModelList: l => void store.set('fg_main_models', JSON.stringify(l)),
        getPausedMainModels: () => arr('fg_paused_main'),
        savePausedMainModels: l => void store.set('fg_paused_main', JSON.stringify(l)),
        getDefaultMainModelList: () => [...DEFAULTS],
    };
    return { w, store, arr };
}
const local: LocalModel = { server: 'vLLM', baseUrl: 'http://localhost:8000/v1', apiFormat: 'vllm', model: { id: 'qwen3', contextK: 20, contextTokens: 20000 } };

describe('useLocalModel', () => {
    it('registers the model with its own address, format and window and puts it first', () => {
        const { w, store, arr } = state();
        useLocalModel(w, local);
        expect(w.getMainModelList()).toEqual(['custom|qwen3', ...DEFAULTS]);
        expect(arr('fg_custom_models')).toMatchObject([{ provider: 'custom', model: 'qwen3', url: 'http://localhost:8000/v1', apiFormat: 'vllm', contextK: 20, key: '' }]);
        expect(store.get('fg_openai_context')).toBe('20000');
        expect(store.has('fg_openai_url')).toBe(false);   // the global address is not touched
    });
    it('the undo leaves the profile as it was: an unstored ranking stays unstored, the window and the model entry go', () => {
        const { w, store } = state();
        useLocalModel(w, local)();
        expect([...store.keys()].sort()).toEqual(['fg_custom_models']);
        expect(store.get('fg_custom_models')).toBe('[]');
    });
    it('the undo keeps what changed in the session, restores an entry and a pause it replaced, and a window the user set', () => {
        const old = { provider: 'custom', model: 'qwen3', label: 'qwen3', note: 'headless', contextK: 128 };
        const { w, store } = state({ fg_main_models: JSON.stringify([DEFAULTS[1], 'custom|qwen3', DEFAULTS[0]]), fg_custom_models: JSON.stringify([old]), fg_paused_main: JSON.stringify(['custom|qwen3']), fg_openai_context: '50000' });
        const undo = useLocalModel(w, local, 'sk-named');
        expect(w.getMainModelList()).toEqual(['custom|qwen3', DEFAULTS[1], DEFAULTS[0]]);
        expect(w.getPausedMainModels()).toEqual([]);
        expect(JSON.parse(store.get('fg_custom_models')!)[0]).toMatchObject({ url: 'http://localhost:8000/v1', key: 'sk-named' });
        w.saveMainModelList(['custom|qwen3', DEFAULTS[0], DEFAULTS[1]]);   // the other two swapped in the session
        undo();
        expect(w.getMainModelList()).toEqual([DEFAULTS[0], 'custom|qwen3', DEFAULTS[1]]);   // the others as the session left them, the model back at its old place
        expect(JSON.parse(store.get('fg_custom_models')!)).toEqual([old]);
        expect(w.getPausedMainModels()).toEqual(['custom|qwen3']);
        expect(store.get('fg_openai_context')).toBe('50000');
        const { w: w2, store: s2 } = state({ fg_openai_context: '50000' });
        const undo2 = useLocalModel(w2, local);
        s2.set('fg_openai_context', '8000');   // changed in Settings during the run
        undo2();
        expect(s2.get('fg_openai_context')).toBe('8000');
    });
    it('goes before an older entry of the same model ID, which the router would otherwise pick first', () => {
        const older = { provider: 'vllm', model: 'qwen3', url: 'http://old:1/v1' };
        const { w, arr } = state({ fg_custom_models: JSON.stringify([older]) });
        const undo = useLocalModel(w, local);
        expect(arr('fg_custom_models').map((m: any) => m.url)).toEqual(['http://localhost:8000/v1', 'http://old:1/v1']);
        undo();
        expect(arr('fg_custom_models')).toEqual([older]);
    });
    it('the undo takes out a pause made in the session and does not double one that was there', () => {
        const a = state();
        const undoA = useLocalModel(a.w, local);
        a.w.savePausedMainModels(['custom|qwen3']);
        undoA();
        expect(a.w.getPausedMainModels()).toEqual([]);
        const b = state({ fg_paused_main: JSON.stringify(['custom|qwen3']) });
        const undoB = useLocalModel(b.w, local);
        b.w.savePausedMainModels(['custom|qwen3']);
        undoB();
        expect(b.w.getPausedMainModels()).toEqual(['custom|qwen3']);
    });
    it('a server that reports no window leaves the shared one alone', () => {
        const { w, store } = state({ fg_openai_context: '50000' });
        useLocalModel(w, { ...local, model: { id: 'x' } })();
        expect(store.get('fg_openai_context')).toBe('50000');
    });

    it('sets aside another custom model of the list that points at the same server, for this run, and puts it back at its place', () => {
        const same = { provider: 'custom', model: 'Qwen3-by-hand', label: 'x', note: 'headless' };                       // no address: the global one, here the default :8000
        const sameUrl = { provider: 'custom', model: 'qwen3-alias', label: 'y', url: 'http://127.0.0.1:8000/v1/' };      // the same server by another spelling
        const other = { provider: 'custom', model: 'elsewhere', label: 'z', url: 'http://gpu:8000/v1' };
        const { w, store } = state({ fg_custom_models: JSON.stringify([same, sameUrl, other]),
            fg_main_models: JSON.stringify([DEFAULTS[0], 'custom|Qwen3-by-hand', 'custom|elsewhere', 'custom|qwen3-alias', DEFAULTS[1]]) });
        const undo = useLocalModel(w, local);
        expect(w.getMainModelList()).toEqual(['custom|qwen3', DEFAULTS[0], 'custom|elsewhere', DEFAULTS[1]]);
        expect(undo.setAside).toEqual(['custom|Qwen3-by-hand', 'custom|qwen3-alias']);
        undo();
        expect(w.getMainModelList()).toEqual([DEFAULTS[0], 'custom|Qwen3-by-hand', 'custom|elsewhere', 'custom|qwen3-alias', DEFAULTS[1]]);
        expect(JSON.parse(store.get('fg_custom_models')!).map((m: any) => m.model)).toEqual(['Qwen3-by-hand', 'qwen3-alias', 'elsewhere']);
    });
    it('uses the configured global address when a model has none of its own', () => {
        const byHand = { provider: 'custom', model: 'by-hand', label: 'x' };
        const { w } = state({ fg_openai_url: 'http://gpu:9000/v1', fg_custom_models: JSON.stringify([byHand]), fg_main_models: JSON.stringify(['custom|by-hand']) });
        expect(useLocalModel(w, local).setAside).toEqual([]);                                  // the global address is another server
        const { w: w2 } = state({ fg_openai_url: 'http://localhost:8000/v1', fg_custom_models: JSON.stringify([byHand]), fg_main_models: JSON.stringify(['custom|by-hand']) });
        expect(useLocalModel(w2, local).setAside).toEqual(['custom|by-hand']);
    });
});
