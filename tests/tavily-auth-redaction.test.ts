// codex R615: a Tavily 401 body that reflects the submitted key must not reach the tool result.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { tavilySearch, braveSearch } from '../search-providers.ts';

afterEach(() => { localStorage.clear(); vi.unstubAllGlobals(); });

describe('tavilySearch auth failure', () => {
    it('redacts the stored key from the provider\'s error detail', async () => {
        const key = ['tvly', 'dev-AbCdEf0123456789XyZ'].join('-');
        localStorage.setItem('fg_tavily_key', key);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ detail: { error: `Unauthorized: invalid key ${key}` } }), { status: 401 })));
        const r: any = await tavilySearch('anything');
        expect(r.authFailed).toBe(true);
        expect(r.error).toContain('Tavily 401');
        expect(r.error).not.toContain(key);
    });
});

describe('tavilySearch results', () => {
    it('drops a result with no url', async () => {
        localStorage.setItem('fg_tavily_key', ['tvly', 'dev-AbCdEf0123456789XyZ'].join('-'));
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results: [{ title: 'a', url: 'https://a.example/', content: 'x' }, { title: 'b', content: 'y' }] }), { status: 200 })));
        const r: any = await tavilySearch('anything');
        expect(r.results.map((x: any) => x.title)).toEqual(['a']);
    });
});

describe('provider result text', () => {
    it('does not carry a stored key a page quoted', async () => {
        const key = ['tvly', 'dev-AbCdEf0123456789XyZ'].join('-');
        localStorage.setItem('fg_tavily_key', key);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results: [{ title: 'a', url: 'https://a.example/', content: `leaked ${key} in a log` }] }), { status: 200 })));
        const r: any = await tavilySearch('anything');
        expect(r.results[0].snippet).not.toContain(key);
    });
    it('a manual Brave proxy that already has a query string gets &q=', async () => {
        localStorage.setItem('fg_search_proxy', 'https://proxy.example/brave?key=abc');
        const seen: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (u: any) => { seen.push(String(u)); return new Response(JSON.stringify({ web: { results: [] } }), { status: 200 }); }));
        await braveSearch('cats and dogs');
        expect(seen[0]).toBe('https://proxy.example/brave?key=abc&q=cats%20and%20dogs');
    });
});
