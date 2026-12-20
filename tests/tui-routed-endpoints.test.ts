// The TUI at Routed with a Developer key sends hosted-provider calls through the Worker; a local model server and every other headless run stay direct.
const W = globalThis as any;
let router: any;
beforeAll(async () => { await import('../config.ts'); router = await import('../models/model-router.ts'); });
beforeEach(() => localStorage.clear());
afterEach(() => { delete W.window._fgHeadless; delete W.window._fgTui; localStorage.clear(); });

const setup = (headless: boolean, tui: boolean, routed: boolean) => {
    W.window._fgHeadless = headless; W.window._fgTui = tui;
    if (routed) { localStorage.setItem('fg_privacy_level', 'routed'); localStorage.setItem('fg_dev_key', 'k'); }
    localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'custom', model: 'qwen-t', name: 'Q', contextK: 32, url: 'http://localhost:8000/v1' }]));
};
const hosted = ['google', 'groq', 'openrouter', 'tokenharbor', 'kilo', 'vercel', 'moonmath', 'requesty', 'nous', 'nvidia'];

describe('endpoints in the TUI', () => {
    it('every hosted provider goes through the Worker at Routed with a Developer key', () => {
        setup(true, true, true);
        for (const p of hosted) expect(router.specToEndpoint(`${p}|m`).proxy, p).toBe(true);
    });
    it('a local model server stays direct', () => {
        setup(true, true, true);
        expect(router.specToEndpoint('custom|qwen-t').proxy).toBe(false);
    });
    it('the TUI with nothing saved calls the providers directly', () => {
        setup(true, true, false);
        for (const p of hosted) expect(router.specToEndpoint(`${p}|m`).proxy, p).toBe(false);
    });
    it('the CLI or a benchmark, with the same saved settings, calls them directly', () => {
        setup(true, false, true);
        for (const p of hosted) expect(router.specToEndpoint(`${p}|m`).proxy, p).toBe(false);
    });
});
