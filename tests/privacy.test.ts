import { describe, it, expect, afterEach, vi } from 'vitest';
import { isLocalAddress, privacyBlockReason, proxiedTarget, providerBlockedByPrivacy, sandboxCspMeta, parsePrivacyLevel, getPrivacyLevel, type PrivacyContext } from '../privacy.js';
import { resolveProxy, DEFAULT_CF_WORKER, installPrivacyGuard } from '../proxy.js';

const hosted: PrivacyContext = { pageOrigin: 'https://freegent.ai', workerOrigins: [DEFAULT_CF_WORKER, 'https://mine.workers.dev'] };
const lan: PrivacyContext = { pageOrigin: 'http://192.168.1.28:5000', workerOrigins: [DEFAULT_CF_WORKER] };

describe('isLocalAddress', () => {
    it('accepts loopback, private ranges, link-local, .local and LAN names', () => {
        for (const h of ['localhost', 'app.localhost', '127.0.0.1', '10.1.2.3', '192.168.0.9', '172.16.0.1', '172.31.255.1', '169.254.1.1', '[::1]', 'fd12::1', 'fe80::1', 'nas.local', 'mybox', '::ffff:10.0.0.1'])
            expect(isLocalAddress(h), h).toBe(true);
    });
    it('rejects public hosts and look-alikes', () => {
        for (const h of ['api.groq.com', '8.8.8.8', '172.32.0.1', '172.15.0.1', '192.169.0.1', '11.0.0.1', 'localhost.evil.com', '2606:4700::1', ''])
            expect(isLocalAddress(h), h).toBe(false);
    });
    it('reads an address as the URL parser does: a bare integer or a hex or octal form is an IPv4 address, not a single-label LAN name (pm examination 165)', () => {
        for (const h of ['2130706433', '0x7f.1', '0177.0.0.1', '3232235777', '0xc0a80101'])   // 127.0.0.1, 127.0.0.1, 127.0.0.1, 192.168.1.1, 192.168.1.1
            expect(isLocalAddress(h), h).toBe(true);
        for (const h of ['134744072', '0x8080808', '010100000010', '4294967296'])   // 8.8.8.8 twice, 65.0.0.8 (octal), and one past the IPv4 range (no address)
            expect(isLocalAddress(h), h).toBe(false);
    });
});

describe('privacyBlockReason', () => {
    it('an http address that does not parse is not contacted at a restricting level (ZE31c); a non-URL string is not its business', () => {
        expect(privacyBlockReason('https://', 'local', hosted)).toMatch(/not an address that can be checked/);
        expect(privacyBlockReason('https://', 'routed', hosted)).toBeNull();
        expect(privacyBlockReason('not a url', 'local', hosted)).toBeNull();   // resolves as a relative path: not an address
        expect(privacyBlockReason('not a url', 'local', { ...hosted, pageOrigin: '' })).toBeNull();   // no base, no scheme: the catch, and it is no http address
    });
    it('routed blocks nothing', () => {
        expect(privacyBlockReason('https://proxy.freegent.ai/', 'routed', hosted)).toBeNull();
        expect(privacyBlockReason('https://api.groq.com/x', 'routed', hosted)).toBeNull();
    });
    it('provider blocks the hosted and a custom Worker, not providers or the web', () => {
        expect(privacyBlockReason(`${DEFAULT_CF_WORKER}/keys`, 'provider', hosted)).toMatch(/Provider-only.*Cloudflare Worker/);
        expect(privacyBlockReason('https://mine.workers.dev/?url=x', 'provider', hosted)).toMatch(/Cloudflare Worker/);
        expect(privacyBlockReason('https://api.groq.com/openai/v1/chat/completions', 'provider', hosted)).toBeNull();
        expect(privacyBlockReason('https://example.com/page', 'provider', hosted)).toBeNull();
    });
    it('provider does not mistake a look-alike host for the Worker', () => {
        expect(privacyBlockReason('https://proxy.freegent.ai.example.com/', 'provider', hosted)).toBeNull();
    });
    it('local allows this machine, the LAN and the page origin only', () => {
        expect(privacyBlockReason('http://localhost:11434/v1/chat/completions', 'local', hosted)).toBeNull();
        expect(privacyBlockReason('http://192.168.1.50:8000/v1', 'local', hosted)).toBeNull();
        expect(privacyBlockReason('/assets/x.wasm', 'local', hosted)).toBeNull();
        expect(privacyBlockReason('data:text/plain,hi', 'local', hosted)).toBeNull();
        expect(privacyBlockReason('blob:https://freegent.ai/abc', 'local', hosted)).toBeNull();
        expect(privacyBlockReason('https://api.groq.com/openai/v1/chat/completions', 'local', hosted)).toMatch(/Local.*not on this machine/);
        expect(privacyBlockReason(`${DEFAULT_CF_WORKER}/`, 'local', hosted)).toMatch(/Local/);
        expect(privacyBlockReason('https://api.groq.com/x', 'local', lan)).not.toBeNull();
    });
});

describe('proxiedTarget', () => {
    it('reads the destination of a local-server proxy call from the query or the POST body', () => {
        const o = 'http://192.168.1.28:5000';
        expect(proxiedTarget(`${o}/api/proxy?url=${encodeURIComponent('https://example.com/a')}`, undefined, o)).toBe('https://example.com/a');
        expect(proxiedTarget(`${o}/api/proxy`, JSON.stringify({ url: 'https://api.groq.com/x', method: 'POST' }), o)).toBe('https://api.groq.com/x');
        expect(proxiedTarget(`${o}/api/execute`, '{"url":"https://x"}', o)).toBeNull();
        expect(proxiedTarget('https://other.example/api/proxy?url=https://x', undefined, o)).toBeNull();
        expect(proxiedTarget(`${o}/api/proxy`, 'not json', o)).toBeNull();
    });
});

describe('providerBlockedByPrivacy', () => {
    it('routed blocks nothing', () => expect(providerBlockedByPrivacy('nvidia', 'routed', { staticHost: true })).toBe(false));
    it('provider drops NVIDIA and Kilo on a static host only', () => {
        expect(providerBlockedByPrivacy('nvidia', 'provider', { staticHost: true })).toBe(true);
        expect(providerBlockedByPrivacy('kilo', 'provider', { staticHost: true })).toBe(true);
        expect(providerBlockedByPrivacy('numes', 'provider', { staticHost: true })).toBe(true);
        expect(providerBlockedByPrivacy('nvidia', 'provider', { staticHost: false })).toBe(false);
        expect(providerBlockedByPrivacy('groq', 'provider', { staticHost: true })).toBe(false);
    });
    it('local keeps only custom and vllm models at local addresses', () => {
        expect(providerBlockedByPrivacy('groq', 'local', { staticHost: false })).toBe(true);
        expect(providerBlockedByPrivacy('custom', 'local', { staticHost: true, url: 'http://localhost:11434/v1' })).toBe(false);
        expect(providerBlockedByPrivacy('vllm', 'local', { staticHost: true })).toBe(false);
        expect(providerBlockedByPrivacy('custom', 'local', { staticHost: true, url: 'https://api.openai.com/v1' })).toBe(true);
    });
});

describe('the Local-privacy CSP allows the pinned 7-Zip runtime (codex R100-06)', () => {
    it('every pinned 7z-wasm URL sits under a CSP source that ends in the version directory', async () => {
        const { readFileSync } = await import('node:fs');
        const pins = readFileSync(`${process.cwd()}/shiro/wasi-artifact-pins.ts`, 'utf8');
        const urls = [...pins.matchAll(/"url": "(https:\/\/cdn\.jsdelivr\.net\/npm\/7z-wasm@[^"]+)"/g)].map(m => m[1]);
        expect(urls.length).toBeGreaterThan(0);
        const csp = sandboxCspMeta('local', 'https://app.test');
        const sources = csp.match(/https:\/\/cdn\.jsdelivr\.net\/[^\s;]+/g) ?? [];
        for (const u of urls) expect(sources.some(src => src.endsWith('/') && u.startsWith(src)), u).toBe(true);   // CSP: a path source is a prefix only with a trailing slash
        expect(sources.some(src => src === 'https://cdn.jsdelivr.net/npm/7z-wasm@')).toBe(false);
    });
    it('lets the Local level reach each pinned processing program by its own directory, not the CDN host', async () => {
        const { TOOLS } = await import('../exec-sandbox/tool-pins.js');
        const sources = (sandboxCspMeta('local', 'https://app.test').match(/https:\/\/[^\s;]+/g) ?? []).filter(src => !src.startsWith('https://app.test'));
        for (const t of Object.values(TOOLS)) for (const f of Object.values(t.files)) expect(sources.some(src => src.endsWith('/') && f.url.startsWith(src)), f.url).toBe(true);
        expect(sources.filter(src => /^https:\/\/(cdn\.jsdelivr\.net|extensions\.duckdb\.org)\/?$/.test(src))).toEqual([]);   // never a whole host
    });
});

describe('sandboxCspMeta / parsePrivacyLevel', () => {
    it('a public page origin is not a form target at the local level; a local one is (review of de2c857)', () => {
        const action = (origin: string) => /form-action ([^;"]*)/.exec(sandboxCspMeta('local', origin))![1];
        expect(action('https://freegent.ai')).not.toContain('freegent.ai');
        expect(action('http://192.168.1.5:5000')).toContain('192.168.1.5:5000');
        expect(sandboxCspMeta('local', 'https://freegent.ai')).toContain('img-src data: blob: http://localhost:* http://127.0.0.1:* https://localhost:* https://127.0.0.1:* http://[::1]:* https://[::1]:* https://freegent.ai');   // other kinds keep the page
    });
    it('only the local level adds a CSP', () => {
        expect(sandboxCspMeta('routed')).toBe('');
        expect(sandboxCspMeta('provider')).toBe('');
        expect(sandboxCspMeta('local')).toMatch(/Content-Security-Policy.*connect-src/);
    });
    // codex R267/R269: images, fonts, frames and scripts were unrestricted, and all of cdn.jsdelivr.net was reachable.
    it('local limits every kind of request, and the CDN to the runtime paths', () => {
        const csp = sandboxCspMeta('local', 'http://localhost:5000');
        expect(csp).toMatch(/default-src 'none'/);
        for (const d of ['img-src', 'font-src', 'media-src', 'frame-src', 'script-src', 'form-action']) expect(csp).toMatch(new RegExp(`${d} [^;]*`));
        expect(csp).not.toMatch(/https:\/\/cdn\.jsdelivr\.net[ ;"]/);
        expect(csp).toMatch(/https:\/\/cdn\.jsdelivr\.net\/pyodide\//);
        expect(csp.match(/img-src[^;]*/)![0]).not.toMatch(/jsdelivr|https:\/\/(?!localhost|127|\[::1\])/);
    });
    it('unknown values are no saved level; the old name "default" reads as routed', () => {
        expect(parsePrivacyLevel('provider')).toBe('provider');
        expect(parsePrivacyLevel('local')).toBe('local');
        expect(parsePrivacyLevel('routed')).toBe('routed');
        expect(parsePrivacyLevel('default')).toBe('routed');
        expect(parsePrivacyLevel('strict')).toBeNull();
        expect(parsePrivacyLevel(null)).toBeNull();
    });
    it('defaults to Routed without a Developer key and preserves explicit privacy choices', () => {
        stubPage('freegent.ai', null);
        expect(getPrivacyLevel()).toBe('routed');
        localStorage.setItem('fg_dev_key', 'k');
        expect(getPrivacyLevel()).toBe('routed');
        localStorage.setItem('fg_privacy_level', 'local');
        expect(getPrivacyLevel()).toBe('local');
        localStorage.setItem('fg_privacy_level', 'provider');
        expect(getPrivacyLevel()).toBe('provider');
        localStorage.setItem('fg_privacy_level', 'default');
        expect(getPrivacyLevel()).toBe('routed');
    });
});

function stubPage(hostname: string, level: string | null, manual = '') {
    const store: Record<string, string> = {};
    if (level) store.fg_privacy_level = level;
    if (manual) store.fg_search_proxy = manual;
    const fetchSpy = vi.fn(async () => new Response('ok'));
    const win: any = { _fgHeadless: false, location: { hostname, origin: `https://${hostname}` }, fetch: fetchSpy };
    vi.stubGlobal('window', win);
    vi.stubGlobal('localStorage', { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } });
    return { win, fetchSpy };
}
afterEach(() => vi.unstubAllGlobals());

describe('resolveProxy at each privacy level', () => {
    it('routed uses the hosted Worker', () => {
        stubPage('freegent.ai', 'routed');
        expect(resolveProxy('post')).toBe(DEFAULT_CF_WORKER);
    });
    it('provider and local use no Worker on a static host, and ignore a custom Worker URL', () => {
        for (const level of ['provider', 'local']) {
            stubPage('freegent.ai', level, 'https://mine.workers.dev');
            for (const k of ['get', 'post', 'local'] as const) expect(resolveProxy(k, 'https://mine.workers.dev'), `${level}/${k}`).toBe('');
        }
    });
    it('provider and local keep the local server proxy', () => {
        stubPage('192.168.1.28', 'provider');
        expect(resolveProxy('post')).toBe('https://192.168.1.28/api/proxy');
    });
});

describe('installPrivacyGuard', () => {
    it('lets everything through when routed', async () => {
        const { win, fetchSpy } = stubPage('freegent.ai', 'routed');
        installPrivacyGuard();
        await win.fetch('https://proxy.freegent.ai/keys');
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    it('provider refuses the Worker (hosted and custom) but not a provider', async () => {
        const { win, fetchSpy } = stubPage('freegent.ai', 'provider', 'https://mine.workers.dev');
        installPrivacyGuard();
        await expect(win.fetch(`${DEFAULT_CF_WORKER}/keys`)).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await expect(win.fetch('https://mine.workers.dev/?url=x')).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await win.fetch('https://api.groq.com/openai/v1/chat/completions', { method: 'POST', body: '{}' });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
    it('local refuses public hosts, including ones behind the local server proxy', async () => {
        const { win, fetchSpy } = stubPage('localhost', 'local');
        installPrivacyGuard();
        await expect(win.fetch('https://api.groq.com/x')).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await expect(win.fetch('https://localhost/api/proxy?url=' + encodeURIComponent('https://example.com'))).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await expect(win.fetch('https://localhost/api/proxy', { method: 'POST', body: JSON.stringify({ url: 'https://api.groq.com/x' }) })).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await win.fetch('https://localhost/api/proxy', { method: 'POST', body: JSON.stringify({ url: 'http://192.168.1.50:8000/v1/chat/completions' }) });
        // e653578#2: a query url and an envelope url that differ: the guard judges both, since the server uses the one its method reads
        await expect(win.fetch('https://localhost/api/proxy?url=' + encodeURIComponent('http://192.168.1.50:8000/x'), { method: 'POST', body: JSON.stringify({ url: 'https://api.groq.com/x' }) })).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await win.fetch('http://localhost:11434/v1/chat/completions');
        expect(fetchSpy).toHaveBeenCalledTimes(2);
    });
    // codex R228: a prebuilt Request carried the proxy envelope inside it, where the guard never looked.
    it('local reads the envelope of a prebuilt Request, and refuses a body it cannot read', async () => {
        const { win, fetchSpy } = stubPage('localhost', 'local');
        installPrivacyGuard();
        const req = (url: string) => new Request('https://localhost/api/proxy', { method: 'POST', body: JSON.stringify({ url }) });
        await expect(win.fetch(req('https://api.groq.com/x'))).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        await win.fetch(req('http://192.168.1.50:8000/v1/chat/completions'));
        await expect(win.fetch('https://localhost/api/proxy', { method: 'POST', body: new Blob(['{"url":"https://api.groq.com/x"}']) })).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
});
