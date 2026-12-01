import { describe, it, expect, afterEach, vi } from 'vitest';
import { resolveProxy, DEFAULT_CF_WORKER, tuiRouted, installPassHeader } from '../proxy.js';
import { getPrivacyLevel } from '../privacy.js';

const env = (hostname: string, headless = false) => {
    vi.stubGlobal('window', { _fgHeadless: headless, location: { hostname, origin: `https://${hostname}` } });
    // A page whose visitor chose Routed; with nothing saved the level is Provider-only (no Worker).
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === 'fg_privacy_level' ? 'routed' : null), setItem() {} });
};
afterEach(() => vi.unstubAllGlobals());

describe('resolveProxy', () => {
    it('headless never proxies, except via a manual proxy for get/post', () => {
        env('localhost', true);
        for (const k of ['get', 'post', 'local'] as const) expect(resolveProxy(k)).toBe('');
        expect(resolveProxy('get', 'https://p.example/')).toBe('https://p.example/');
    });
    it('static host: get/post use the CF Worker, local (MCP) goes direct', () => {
        env('freegent.ai');
        expect(resolveProxy('get')).toBe(DEFAULT_CF_WORKER);
        expect(resolveProxy('post')).toBe(DEFAULT_CF_WORKER);
        expect(resolveProxy('local')).toBe('');
    });
    it('dev server / LAN: same-origin /api/proxy for every kind', () => {
        env('192.168.1.28');
        for (const k of ['get', 'post', 'local'] as const) expect(resolveProxy(k)).toBe('https://192.168.1.28/api/proxy');
    });
    it('manual proxy wins for get/post (post strips a trailing slash) but never for local', () => {
        env('freegent.ai');
        expect(resolveProxy('get', 'https://p.example/')).toBe('https://p.example/');
        expect(resolveProxy('post', 'https://p.example/')).toBe('https://p.example');
        expect(resolveProxy('local', 'https://p.example/')).toBe('');
    });
});

describe('the TUI at Routed', () => {
    const tui = (store: Record<string, string>, tuiFlag = true) => {
        vi.stubGlobal('window', { _fgHeadless: true, _fgTui: tuiFlag, location: { hostname: 'localhost', origin: 'http://localhost' } });
        vi.stubGlobal('localStorage', { getItem: (k: string) => store[k] ?? null, setItem() {}, removeItem() {} });
    };
    it('goes through the Worker with a Developer key, except for local (MCP) calls', () => {
        tui({ fg_privacy_level: 'routed', fg_dev_key: 'k' });
        expect(tuiRouted()).toBe(true);
        expect(resolveProxy('get')).toBe(DEFAULT_CF_WORKER);
        expect(resolveProxy('post')).toBe(DEFAULT_CF_WORKER);
        expect(resolveProxy('local')).toBe('');
    });
    it.each([
        ['no Developer key (the Worker would refuse a terminal)', { fg_privacy_level: 'routed' }, true],
        ['no saved level', { fg_dev_key: 'k' }, true],
        ['Provider-only', { fg_privacy_level: 'provider', fg_dev_key: 'k' }, true],
        ['the CLI or a benchmark (not the TUI)', { fg_privacy_level: 'routed', fg_dev_key: 'k' }, false],
    ])('stays direct with %s', (_why, store, isTui) => {
        tui(store, isTui);
        expect(tuiRouted()).toBe(false);
        for (const k of ['get', 'post', 'local'] as const) expect(resolveProxy(k)).toBe('');
    });
    it('the privacy level is the saved one in the TUI, Routed in every other headless run', () => {
        tui({ fg_privacy_level: 'local' });
        expect(getPrivacyLevel()).toBe('local');
        tui({});
        expect(getPrivacyLevel()).toBe('routed');
        tui({ fg_privacy_level: 'local' }, false);
        expect(getPrivacyLevel()).toBe('routed');
    });
    it('sends the Developer key and the site origin to the Worker only', async () => {
        tui({ fg_privacy_level: 'routed', fg_dev_key: 'k' });
        const seen: Array<[string, Headers]> = [];
        const win = (globalThis as any).window;
        win.fetch = async (url: string, init: any) => { seen.push([url, new Headers(init?.headers)]); return new Response('{}'); };
        installPassHeader();
        await win.fetch(`${DEFAULT_CF_WORKER}/keys`);
        await win.fetch('https://api.groq.com/openai/v1/chat/completions', { headers: { Authorization: 'Bearer x' } });
        expect(seen[0][1].get('X-FG-Dev-Key')).toBe('k');
        expect(seen[0][1].get('Origin')).toBe('https://freegent.ai');
        expect(seen[1][1].get('X-FG-Dev-Key')).toBeNull();
        expect(seen[1][1].get('Origin')).toBeNull();
    });
});
