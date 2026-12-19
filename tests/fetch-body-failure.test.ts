// A relayed body that fails after the response arrived (the Worker's 48 MB cap, a dropped stream) is not a sign that the site blocks us:
// it must not put the whole hostname on the 7-day blacklist (Sol 6.2 review of dcf9d6c).
import { describe, it, expect, beforeAll, vi } from 'vitest';
const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../tools.ts'); });

describe('fetch_url and a body that fails mid-stream', () => {
    it('leaves the host off the blacklist', async () => {
        const { blacklistHas } = await import('../fetch-blacklist.ts') as any;
        const origFetch = W.fetch;
        W.fetch = vi.fn(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([65])); c.error(new TypeError('network error')); } }), { status: 200, headers: { 'content-type': 'text/plain' } }));
        try {
            const r = await W._runToolCalls([{ name: 'fetch_url', args: { url: 'https://bigfile.example.org/a.txt' } }], null, { forWorker: false, repeatCache: new Map() });
            expect(JSON.stringify(r[0].result)).toMatch(/error/);
            expect(blacklistHas('https://bigfile.example.org/b.txt')).toBe(false);
        } finally { W.fetch = origFetch; }
    });
});

describe('fetch_url and a refusal by Settings → Privacy (R104-F2)', () => {
    it('leaves a host that was never contacted off the blacklist, while a network failure still lists it', async () => {
        const { blacklistHas } = await import('../fetch-blacklist.ts') as any;
        const origFetch = W.fetch;
        const run = async (host: string, err: Error) => {
            W.fetch = vi.fn(async () => { throw err; });
            await W._runToolCalls([{ name: 'fetch_url', args: { url: `https://${host}/a` } }], null, { forWorker: false, repeatCache: new Map() });
            return blacklistHas(`https://${host}/b`);
        };
        try {
            const refused = Object.assign(new Error('Blocked by Settings → Privacy'), { name: 'PrivacyBlockedError' });
            expect(await run('never-contacted.example', refused)).toBe(false);
            expect(await run('unreachable.example', new TypeError('network error'))).toBe(true);
        } finally { W.fetch = origFetch; }
    });
});

describe('fetch_url and an error status', () => {
    const run = async (status: number, host: string) => {
        const { blacklistHas } = await import('../fetch-blacklist.ts') as any;
        const origFetch = W.fetch;
        W.fetch = vi.fn(async () => new Response('x', { status, headers: { 'content-type': 'text/html' } }));
        try {
            await W._runToolCalls([{ name: 'fetch_url', args: { url: `https://${host}/a` } }], null, { forWorker: false, repeatCache: new Map() });
            return blacklistHas(`https://${host}/b`);
        } finally { W.fetch = origFetch; }
    };
    it('leaves the host off the blacklist after a 404 or 500 (a missing page is not a block)', async () => {
        expect(await run(404, 'missing-page.example')).toBe(false);
        expect(await run(500, 'broken-page.example')).toBe(false);
    });
    it('puts the host on the blacklist after a 403, 429 or 503 (the site refuses us)', async () => {
        expect(await run(403, 'forbidden.example')).toBe(true);
        expect(await run(429, 'limited.example')).toBe(true);
        expect(await run(503, 'unavailable.example')).toBe(true);
    });
});

describe('the blacklist and a root dot', () => {
    it('treats evil.example. as evil.example', async () => {
        const { blacklistAdd, blacklistHas, blacklistRemove } = await import('../fetch-blacklist.ts') as any;
        blacklistAdd('https://dotted.example/x');
        try { expect(blacklistHas('https://dotted.example./y')).toBe(true); } finally { blacklistRemove('https://dotted.example/x'); }
    });
});
