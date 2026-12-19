// Regression tests for the 2026-12-15 deep review, wave 1a (S1, S3, S4, S5, S9, MCP).
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { substituteServerKeys, ProxyRefusal } from '../dev-api.js';
import { noteSecrets, resetSecrets, secretEgressReason } from '../secret-egress.js';
import { plainHttpAllowed, _carriesCredentials } from '../mcp.js';
import { unsafePatternReason } from '../page-expect.js';
import { workerOrigins, isWorkerUrl } from '../proxy.js';

const KEYS = { fg_github_token: 'ghp_REALTOKENVALUE0123456789' };

describe('S1: server keys only in auth slots and the query string', () => {
    it('refuses a placeholder in a body, a path or a non-auth header', () => {
        const ph = '__fgsk__fg_github_token__';
        expect(() => substituteServerKeys('https://api.github.com/markdown', {}, JSON.stringify({ text: ph }), KEYS)).toThrow(ProxyRefusal);
        expect(() => substituteServerKeys(`https://api.github.com/${ph}/x`, {}, undefined, KEYS)).toThrow(ProxyRefusal);
        expect(() => substituteServerKeys('https://api.github.com/user', { 'X-Echo': ph }, undefined, KEYS)).toThrow(ProxyRefusal);
    });
    it('still fills an Authorization header', () => {
        const r = substituteServerKeys('https://api.github.com/user', { Authorization: 'Bearer __fgsk__fg_github_token__' }, undefined, KEYS);
        expect(r.headers.Authorization).toBe('Bearer ghp_REALTOKENVALUE0123456789');
        expect(r.used).toBe(true);
    });
});

describe('S4: secret egress', () => {
    beforeEach(() => resetSecrets());
    it('still sees a percent-encoded secret when the text has a stray %', () => {
        const secret = 'sk-live-abcdef0123456789';
        noteSecrets('.env', `API_KEY=${secret}`);
        const enc = [...secret].map(c => '%' + c.charCodeAt(0).toString(16).padStart(2, '0')).join('');
        expect(secretEgressReason('fetch_url', `https://x.test/?a=%&d=${enc}`, 'fetch something')).not.toBeNull();
    });
    it('a secret over 64 KB does not block every request', () => {
        noteSecrets('.env', `API_KEY=${'a1B2'.repeat(20000)}`);
        expect(secretEgressReason('fetch_url', 'https://x.test/harmless', 'fetch it')).toBeNull();
    });
});

// A stored (method 0) ZIP built by hand: workspace-zip needs CompressionStream, which jsdom lacks.
function storedZip(names: string[]): Uint8Array {
    const parts: number[] = [], central: number[] = [];
    const u16 = (n: number) => [n & 255, (n >> 8) & 255], u32 = (n: number) => [...u16(n & 0xffff), ...u16(n >>> 16)];
    for (const name of names) {
        const nm = [...new TextEncoder().encode(name)], data = [...new TextEncoder().encode('<a/>')], at = parts.length;
        parts.push(...u32(0x04034b50), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(data.length), ...u32(data.length), ...u16(nm.length), ...u16(0), ...nm, ...data);
        central.push(...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(data.length), ...u32(data.length), ...u16(nm.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0), ...u32(0), ...u32(at), ...nm);
    }
    const cdAt = parts.length;
    return new Uint8Array([...parts, ...central, ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(names.length), ...u16(names.length), ...u32(central.length), ...u32(cdAt), ...u16(0)]);
}
describe('S5: a zip with a duplicate entry name is refused', () => {
    it('rejects instead of handing the archive to SheetJS', async () => {
        const { fixXlsxCharRefs } = await import('../office-text.js');
        await expect(fixXlsxCharRefs(storedZip(['xl/sharedStrings.xml', 'xl/sharedStrings.xml']))).rejects.toThrow(/duplicate/);
        await expect(fixXlsxCharRefs(storedZip(['xl/sharedStrings.xml']))).resolves.toBeInstanceOf(Uint8Array);
    });
});

describe('S9: only our Workers may answer with session or quota headers', () => {
    it('knows the default Worker and a configured one, not a stranger', () => {
        localStorage.setItem('fg_search_proxy', 'my.worker.example');
        try {
            expect(workerOrigins()).toContain('https://proxy.freegent.ai');
            expect(isWorkerUrl('https://my.worker.example/x')).toBe(true);
            expect(isWorkerUrl('https://evil.example/x')).toBe(false);
        } finally { localStorage.removeItem('fg_search_proxy'); }
    });
    it('a trailing dot on the custom Worker is the same host, as on the request side (R104-F1)', () => {
        localStorage.setItem('fg_search_proxy', 'https://my.worker.example.:8787');
        try { expect(workerOrigins()).toContain('https://my.worker.example:8787'); } finally { localStorage.removeItem('fg_search_proxy'); }
    });
});

describe('MCP and skill guards', () => {
    it('plainHttpAllowed needs a real fc/fd unique-local address', () => {
        expect(plainHttpAllowed('[fd12::1]')).toBe(true);
        expect(plainHttpAllowed('fc::1')).toBe(false);
    });
    it('Mcp-Session-Id counts as a credential for redirects', () => {
        expect(_carriesCredentials({ 'Mcp-Session-Id': 'abc', 'Content-Type': 'application/json' })).toBe(true);
    });
    it('refuses adjacent open-ended repetitions', () => {
        expect(unsafePatternReason('a+a+a+a+b')).not.toBeNull();
        expect(unsafePatternReason('Traceback|\\bError:|at [\\w$.<>]+ \\([^)\\s]+:\\d+')).toBeNull();
    });
});

describe('S11: dev server hardening', () => {
    it('git stash show gets the no-ext-diff flags at the end, and hooks are off', async () => {
        const { hardenGitArgs } = await import('../dev-api.js');
        const a = hardenGitArgs(['stash', 'show', '-p']);
        expect(a).toContain('core.hooksPath=/dev/null');
        expect(a.slice(-5)).toEqual(['stash', 'show', '--no-ext-diff', '--no-textconv', '-p']);
        expect(hardenGitArgs(['stash', 'push', '-m', 'x']).slice(-4)).toEqual(['stash', 'push', '-m', 'x']);   // the others take no diff options
        expect(hardenGitArgs(['stash', 'show', '-p', '--', 'a.txt']).slice(-7)).toEqual(['stash', 'show', '--no-ext-diff', '--no-textconv', '-p', '--', 'a.txt']);
    });
    it('a loopback peer cannot dodge the throttle with a new forwarded address per request', async () => {
        const { _recordTokenFailure, _checkTokenThrottle, _throttleKey } = await import('../dev-api.js');
        for (let i = 0; i < 300; i++) _recordTokenFailure(_throttleKey('127.0.0.1', `203.0.113.${i % 250}x${i}`));
        expect(_checkTokenThrottle(_throttleKey('127.0.0.1', '198.51.100.9'))).toBe(true);
    });
});

describe('S8: head injection follows the parser', () => {
    it('puts the markup before a script that implies the head, and ignores </head> in a comment', async () => {
        const { injectIntoHead, headCloseStart } = await import('../html-inject.js');
        const M = '<meta csp>';
        expect(injectIntoHead('<!doctype html><html><script>x()</script><head></head>', M)).toBe('<!doctype html><html><meta csp><script>x()</script><head></head>');
        expect(injectIntoHead('<html><img src="https://a.test/x"><head></head>', M)).toBe('<html><meta csp><img src="https://a.test/x"><head></head>');
        expect(injectIntoHead('<!doctype html><html><head><title>t</title></head><body></body></html>', M)).toBe('<!doctype html><html><head><meta csp><title>t</title></head><body></body></html>');
        expect(injectIntoHead('<!-- --!> <script>x()</script><head>', M).startsWith('<!-- --!> <meta csp>')).toBe(true);
        const html = '<head><!-- </head> --><script>"</head>"</script></head><body>';
        expect(html.slice(headCloseStart(html))).toBe('</head><body>');
    });
});

describe('S7: write policy and shared patch parsing', () => {
    it('generate_image and update_task_status are file-writing tools', async () => {
        const { FILE_WRITE_TOOLS, WORKSPACE_WRITE_TOOLS } = await import('../tool-effects.js');
        expect(FILE_WRITE_TOOLS).toContain('generate_image');
        expect(FILE_WRITE_TOOLS).toContain('update_task_status');
        expect(WORKSPACE_WRITE_TOOLS.at(-1)).toBe('undo_write');
    });
});

describe('S6: the other network APIs of the sandbox frame refuse', () => {
    it('XMLHttpRequest, WebSocket, EventSource and sendBeacon say to use fetch', async () => {
        const { blockOtherNetwork } = await import('../exec-sandbox/net-block.js');
        const scope: any = { XMLHttpRequest: function () {}, WebSocket: function () {}, EventSource: function () {}, navigator: { sendBeacon: () => true } };
        blockOtherNetwork(scope);
        expect(() => new scope.XMLHttpRequest()).toThrow(/through fetch/);
        expect(() => new scope.WebSocket('wss://x')).toThrow(/through fetch/);
        expect(() => new scope.EventSource('https://x')).toThrow(/through fetch/);
        expect(scope.navigator.sendBeacon('https://x', 'd')).toBe(false);
    });
    it('the stubs cannot be deleted or replaced by the code, and RTCPeerConnection refuses too (2026-12-17 S2, S4)', async () => {
        const { blockOtherNetwork } = await import('../exec-sandbox/net-block.js');
        const scope: any = { XMLHttpRequest: function () {}, RTCPeerConnection: function () {}, navigator: { sendBeacon: () => true } };
        blockOtherNetwork(scope);
        expect(() => new scope.RTCPeerConnection()).toThrow(/through fetch/);
        expect(() => { 'use strict'; delete scope.XMLHttpRequest; }).toThrow();
        expect(() => { 'use strict'; scope.XMLHttpRequest = function () {}; }).toThrow();
        expect(() => { 'use strict'; delete scope.navigator.sendBeacon; }).toThrow();
        expect(() => new scope.XMLHttpRequest()).toThrow(/through fetch/);
    });
});

describe('S6: the code frame can be limited to the page\'s checked channel', () => {
    it('execSandboxCspMeta is empty by default, strict at Local and when Settings asks for "host" at any level', async () => {
        const { execSandboxCspMeta, sandboxCspMeta } = await import('../privacy.js');
        localStorage.removeItem('fg_sandbox_net');
        expect(execSandboxCspMeta('routed', 'https://app.test')).toBe('');
        expect(execSandboxCspMeta('local', 'https://app.test')).toContain("connect-src data: blob:");
        localStorage.setItem('fg_sandbox_net', 'host');
        try {
            const csp = execSandboxCspMeta('routed', 'https://app.test');
            expect(csp).toContain("default-src 'none'");
            expect(csp).toContain('connect-src data: blob: http://localhost:*');
            expect(csp).not.toMatch(/connect-src[^;]*https:\/\/\*/);
            expect(sandboxCspMeta('routed', 'https://app.test')).toBe('');   // previews keep their own rule
        } finally { localStorage.removeItem('fg_sandbox_net'); }
    });
});
