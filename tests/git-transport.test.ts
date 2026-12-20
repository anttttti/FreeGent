import { chooseGhAuth, makeGhCall, commitIdentity } from '../git/git-transport.ts';

const res = (status: number, body: any, headers: Record<string, string> = {}) => new Response(body === null ? null : JSON.stringify(body), { status, headers });

describe('chooseGhAuth', () => {
    it('a placeholder token with no proxy at all is no auth, not a literal placeholder sent to GitHub (agy review of 6a15c93)', () => {
        expect(chooseGhAuth({ token: '__fgsk__fg_github_token__' })).toEqual({ mode: 'none' });
    });
    it('own token wins, then the shared one needs a Developer key and a proxy, else none', () => {
        expect(chooseGhAuth({ token: 'ghp_x', devKey: 'k', proxy: 'https://w' })).toEqual({ mode: 'own', token: 'ghp_x' });
        expect(chooseGhAuth({ devKey: 'k', proxy: 'https://w' })).toEqual({ mode: 'shared', proxy: 'https://w', devKey: 'k' });
        expect(chooseGhAuth({ devKey: 'k' })).toEqual({ mode: 'none' });
        expect(chooseGhAuth({ proxy: 'https://w' })).toEqual({ mode: 'none' });
    });
});

describe('makeGhCall', () => {
    it('own token: a direct request with the token, JSON body, and no proxy envelope', async () => {
        const f = vi.fn().mockResolvedValue(res(201, { sha: 's' }));
        const r = await makeGhCall({ mode: 'own', token: 'ghp_x' }, { fetch: f as any })('POST', '/repos/o/r/git/blobs', { content: 'a' });
        expect(r).toEqual({ status: 201, json: { sha: 's' } });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe('https://api.github.com/repos/o/r/git/blobs');
        expect(init.headers.Authorization).toBe('Bearer ghp_x');
        expect(init.body).toBe('{"content":"a"}');
    });

    it('a 304 with no cached copy (the entry was evicted while the request was out) asks again without the validator (R116-3)', async () => {
        const f = vi.fn().mockResolvedValueOnce(res(304, null)).mockResolvedValueOnce(res(200, { ok: 1 }));
        const r = await makeGhCall({ mode: 'own', token: 'ghp_x' }, { fetch: f as any })('GET', '/repos/o/r');
        expect(r).toEqual({ status: 200, json: { ok: 1 } });
        expect(f).toHaveBeenCalledTimes(2);
        expect(f.mock.calls[1][1].headers['If-None-Match']).toBeUndefined();
    });

    it('shared: the request goes in the proxy envelope with no token of its own, and a Worker refusal keeps its words', async () => {
        const f = vi.fn().mockResolvedValue(res(403, { error: 'GitHub: this path or repo is not allowed with the shared token.' }));
        const r = await makeGhCall({ mode: 'shared', proxy: 'https://proxy.example' }, { fetch: f as any })('PATCH', '/repos/o/r/git/refs/heads/main', { sha: 'x', force: false });
        const [url, init] = f.mock.calls[0];
        expect(url).toBe('https://proxy.example');
        const env = JSON.parse(init.body);
        expect(env).toMatchObject({ url: 'https://api.github.com/repos/o/r/git/refs/heads/main', method: 'PATCH', body: '{"sha":"x","force":false}' });
        expect(env.headers.Authorization).toBeUndefined();
        expect(env.headers['Content-Type']).toBe('application/json');      // the inner GitHub request is JSON too
        expect(env.headers['User-Agent']).toBe('FreeGent');
        expect(r.json.message).toMatch(/not allowed with the shared token/);
    });

    it('sends If-None-Match after a 200 with an ETag, and a 304 returns the cached body', async () => {
        const f = vi.fn().mockResolvedValueOnce(res(200, [{ n: 1 }], { etag: 'W/"abc"' })).mockResolvedValueOnce(res(304, null));
        const call = makeGhCall({ mode: 'own', token: 't' }, { fetch: f as any });
        await call('GET', '/repos/o/r/branches');
        const second = await call('GET', '/repos/o/r/branches');
        expect(f.mock.calls[1][1].headers['If-None-Match']).toBe('W/"abc"');
        expect(second).toEqual({ status: 200, json: [{ n: 1 }] });
    });

    it('reports the rate limit and throws a message with the reset time (and the shared-token hint) when it is used up', async () => {
        const seen: any[] = [];
        const hdr = { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1793491225' };
        const f = vi.fn().mockResolvedValue(res(403, { message: 'API rate limit exceeded' }, hdr));
        await expect(makeGhCall({ mode: 'shared', proxy: 'https://p' }, { fetch: f as any, onRate: r => seen.push(r) })('GET', '/rate_limit'))
            .rejects.toThrow(/rate limit reached\. Resets at \d\d:\d\d UTC\. The shared token is used by everyone/);
        expect(seen).toEqual([{ remaining: 0, reset: 1793491225 }]);
        await expect(makeGhCall({ mode: 'own', token: 't' }, { fetch: f as any })('GET', '/x')).rejects.not.toThrow(/shared token/);
    });

    it('none refuses before any request', async () => {
        const f = vi.fn();
        await expect(makeGhCall({ mode: 'none' }, { fetch: f as any })('GET', '/x')).rejects.toThrow(/Developer key/);
        expect(f).not.toHaveBeenCalled();
    });
});

describe('commitIdentity', () => {
    it('own token sends no author or committer, so GitHub uses the token account; a display name is ignored', () => {
        expect(commitIdentity({ mode: 'own', token: 't' }, { name: 'Ann' })).toEqual({});
        expect(commitIdentity({ mode: 'own', token: 't' }, { coAuthors: [{ name: 'Bo', email: 'b@x' }] })).toEqual({ coAuthors: [{ name: 'Bo', email: 'b@x' }] });
    });
    it('shared token sends the display name as author with a placeholder email, and never a committer', () => {
        expect(commitIdentity({ mode: 'shared', proxy: 'p' }, { name: ' Ann  Lee ' })).toEqual({ author: { name: 'Ann  Lee', email: 'ann-lee@users.noreply.freegent.ai' } });
        expect(commitIdentity({ mode: 'shared', proxy: 'p' }, {})).toEqual({});
    });
});

describe('which proxy GitHub calls use', () => {
    it('the Developer key goes with a shared call to its Worker, also a custom one', async () => {
        const f = vi.fn().mockResolvedValue(res(200, {}));
        await makeGhCall({ mode: 'shared', proxy: 'https://my.worker', devKey: 'k1' }, { fetch: f as any })('GET', '/x');
        expect(f.mock.calls[0][1].headers['X-FG-Dev-Key']).toBe('k1');
    });
    it('the local dev server is no Worker (no shared token there); a placeholder key is sent through it, with a User-Agent', async () => {
        expect(chooseGhAuth({ devKey: 'k', proxy: 'https://localhost:5000/api/proxy' })).toEqual({ mode: 'none' });
        expect(chooseGhAuth({ token: '__fgsk__fg_github_token__', proxy: 'https://localhost:5000/api/proxy' })).toEqual({ mode: 'own', token: '__fgsk__fg_github_token__', via: 'https://localhost:5000/api/proxy' });
        expect(chooseGhAuth({ token: 'ghp_x', proxy: 'https://localhost:5000/api/proxy' })).toEqual({ mode: 'own', token: 'ghp_x' });
        // a placeholder is never sent to a Worker: the dev server refuses to forward a server key to another host
        expect(chooseGhAuth({ token: '__fgsk__fg_github_token__', proxy: 'https://my.worker' })).toEqual({ mode: 'none' });
        expect(chooseGhAuth({ token: '__fgsk__fg_github_token__', devKey: 'k', proxy: 'https://my.worker' })).toEqual({ mode: 'shared', proxy: 'https://my.worker', devKey: 'k' });
        const f = vi.fn().mockResolvedValue(res(200, {}));
        await makeGhCall({ mode: 'own', token: '__fgsk__fg_github_token__', via: 'https://localhost:5000/api/proxy' }, { fetch: f as any })('GET', '/user');
        expect(f.mock.calls[0][0]).toBe('https://localhost:5000/api/proxy');
        const env = JSON.parse(f.mock.calls[0][1].body);
        expect(env.headers).toMatchObject({ Authorization: 'Bearer __fgsk__fg_github_token__', 'User-Agent': 'FreeGent' });
    });
});

describe('the dev proxy\'s refusals keep their words', () => {
    it('{error} from /api/proxy becomes the message, as it does from the Worker', async () => {
        const f = vi.fn().mockResolvedValue(res(403, { error: 'server key fg_github_token can\'t be sent to that host' }));
        const r = await makeGhCall({ mode: 'own', token: '__fgsk__fg_github_token__', via: 'https://localhost:5000/api/proxy' }, { fetch: f as any })('GET', '/user');
        expect(r.json.message).toMatch(/can't be sent/);
    });
    it('gives up on a request that gets no answer, with a message', async () => {
        const hang = ((_u: any, init: any) => new Promise((_, rej) => init.signal.addEventListener('abort', () => rej(new DOMException('aborted', 'AbortError'))))) as any;
        const call = makeGhCall({ mode: 'own', token: 't' } as any, { fetch: hang, timeoutMs: 20 });
        await expect(call('GET', '/user')).rejects.toThrow(/did not answer within 0 s|did not answer/);
    });
});
