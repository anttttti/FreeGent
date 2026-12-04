// The Worker's GitHub route: the shared GITHUB_TOKEN goes only to an unlocked request for an allowed owner's
// repo on a listed endpoint; a client's own token passes through; nothing else can use the operator's token.
import worker from '../cf-worker/worker.js';

const ORIGIN = 'https://freegent.ai';
const ENV = { FG_DEV_KEY: 'pw', GITHUB_TOKEN: 'ghs_shared', GITHUB_ALLOWED_OWNERS: 'Sites-Org', FG_RATE_LIMITER: { limit: async () => ({ success: true }) } };
const gh = (method: string, path: string, opts: { key?: string; auth?: string; env?: any } = {}) => {
    const hdrs: Record<string, string> = {};
    if (opts.auth) hdrs.Authorization = opts.auth;
    const req = new Request('https://fg-proxy.example.workers.dev/', { method: 'POST',
        headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', ...(opts.key ? { 'X-FG-Dev-Key': opts.key } : {}) },
        body: JSON.stringify({ url: 'https://api.github.com' + path, method, headers: hdrs, body: method === 'GET' ? undefined : '{}' }) });
    return worker.fetch(req, opts.env ?? ENV);
};

describe('Worker GitHub route', () => {
    let upstream: any;
    beforeEach(() => { upstream = vi.fn().mockResolvedValue(new Response('{}', { status: 200 })); vi.stubGlobal('fetch', upstream); });
    const sent = () => ({ url: upstream.mock.calls[0][0], init: upstream.mock.calls[0][1] });

    it('injects the shared token for an unlocked request, with a User-Agent, and does not follow redirects', async () => {
        const r = await gh('PATCH', '/repos/sites-org/blog/git/refs/heads/main', { key: 'pw' });
        expect(r.status).toBe(200);
        const { init } = sent();
        expect(init.method).toBe('PATCH');
        expect(init.headers.Authorization).toBe('Bearer ghs_shared');
        expect(init.headers['User-Agent']).toBe('FreeGent');
        expect(init.redirect).toBe('manual');
    });

    it('without the Developer key there is no shared token and the call is refused before GitHub', async () => {
        expect((await gh('GET', '/repos/sites-org/blog/commits')).status).toBe(401);
        expect(upstream).not.toHaveBeenCalled();
    });

    it('a client token passes through untouched, for any repo, without the Developer key', async () => {
        const r = await gh('DELETE', '/repos/someone/else/git/refs/heads/x', { auth: 'Bearer ghp_own' });
        expect(r.status).toBe(200);
        expect(sent().init.headers.Authorization).toBe('Bearer ghp_own');
    });

    it.each([
        ['another owner', 'GET', '/repos/other-org/blog/commits'],
        ['repo deletion', 'DELETE', '/repos/sites-org/blog'],
        ['repo settings', 'PATCH', '/repos/sites-org/blog'],
        ['hooks', 'POST', '/repos/sites-org/blog/hooks'],
        ['actions secrets', 'GET', '/repos/sites-org/blog/actions/secrets'],
        ['a PUT outside a PR merge', 'PUT', '/repos/sites-org/blog/collaborators/x'],
        ['deleting a non-ref git path', 'DELETE', '/repos/sites-org/blog/git/blobs/abc'],
        ['the user endpoints', 'GET', '/user'],
        ['an encoded slash', 'GET', '/repos/sites-org/blog/git/refs%2f..%2f..%2fhooks'],
        ['a dot segment', 'GET', '/repos/sites-org/blog/git/refs/../../hooks'],
    ])('the shared token is refused for %s', async (_n, method, path) => {
        const r = await gh(method, path, { key: 'pw' });
        expect(r.status).toBe(403);
        expect(upstream).not.toHaveBeenCalled();
    });

    it('allows branch, merge, pull request and repo creation in an allowed org; no owners configured means nothing', async () => {
        for (const [m, p] of [['POST', '/repos/sites-org/blog/merges'], ['PUT', '/repos/sites-org/blog/pulls/4/merge'], ['DELETE', '/repos/sites-org/blog/git/refs/heads/fg/ann'],
            ['GET', '/repos/sites-org/blog/compare/main...fg/ann'], ['POST', '/orgs/sites-org/repos'], ['GET', '/rate_limit']])
            expect((await gh(m, p, { key: 'pw' })).status, m + ' ' + p).toBe(200);
        expect((await gh('GET', '/repos/sites-org/blog/commits', { key: 'pw', env: { ...ENV, GITHUB_ALLOWED_OWNERS: '' } })).status).toBe(403);
        expect((await gh('GET', '/rate_limit', { key: 'pw', env: { ...ENV, GITHUB_ALLOWED_OWNERS: '' } })).status).toBe(403);   // "unset = never injected" includes this one
    });

    it('an unlocked call on a Worker with no GITHUB_TOKEN is refused, not sent unauthenticated', async () => {
        const { GITHUB_TOKEN, ...noToken } = ENV;
        const r = await gh('GET', '/repos/sites-org/blog/commits', { key: 'pw', env: noToken });
        expect(r.status).toBe(503);
        expect(upstream).not.toHaveBeenCalled();
    });

    it('other hosts still take only GET and POST', async () => {
        const req = new Request('https://fg-proxy.example.workers.dev/', { method: 'POST', headers: { Origin: ORIGIN, 'Content-Type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'X-FG-Dev-Key': 'pw' },
            body: JSON.stringify({ url: 'https://api.groq.com/openai/v1/x', method: 'DELETE', headers: {} }) });
        expect((await worker.fetch(req, ENV)).status).toBe(405);
    });
});

describe('Worker published sites', () => {
    const SITE_ENV = { ...ENV, SITES_SUFFIX: '.freegent.page' };
    let upstream: any;
    beforeEach(() => { upstream = vi.fn().mockResolvedValue(new Response('<p>hi</p>', { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'a=b', 'x-fg-evil': '1' } })); vi.stubGlobal('fetch', upstream); });
    const site = (host: string, path = '/', method = 'GET', env: any = SITE_ENV) => worker.fetch(new Request(`https://${host}${path}`, { method, headers: { 'CF-Connecting-IP': '203.0.113.9' } }), env);

    it('serves owner--repo.<suffix> from the owner\'s GitHub Pages, without cookies, without needing an Origin', async () => {
        const r = await site('sites-org--blog.freegent.page', '/post/1.html?x=1');
        expect(r.status).toBe(200);
        expect(await r.text()).toBe('<p>hi</p>');
        expect(upstream.mock.calls[0][0]).toBe('https://sites-org.github.io/blog/post/1.html?x=1');
        expect(upstream.mock.calls[0][1].method).toBe('GET');
        expect(r.headers.get('set-cookie')).toBeNull();
        expect(r.headers.get('x-fg-evil')).toBeNull();
        expect(r.headers.get('x-content-type-options')).toBe('nosniff');
    });

    it('is not a relay: another owner, a missing suffix setting, a malformed label and a non-GET are all refused before GitHub', async () => {
        expect((await site('other-org--blog.freegent.page')).status).toBe(403);                      // falls through to the origin check
        expect((await site('sites-org--blog.freegent.page', '/', 'GET', ENV)).status).toBe(403);      // SITES_SUFFIX unset: the feature is off
        expect((await site('sites-org-blog.freegent.page')).status).toBe(403);                         // no "--"
        expect((await site('sites-org--blog.freegent.ai')).status).toBe(403);                          // other domain
        expect((await site('sites-org--blog.freegent.page', '/', 'POST')).status).toBe(405);
        expect((await site('sites-org--blog.freegent.page', '/a%2fb')).status).toBe(400);
        expect(upstream).not.toHaveBeenCalled();
    });

    it('keeps GitHub\'s /repo -> /repo/ redirect on the site\'s own host, and refuses any other redirect', async () => {
        upstream.mockResolvedValueOnce(new Response(null, { status: 301, headers: { location: 'https://sites-org.github.io/blog/docs/' } }));
        const r = await site('sites-org--blog.freegent.page', '/docs');
        expect(r.status).toBe(301);
        expect(r.headers.get('location')).toBe('/docs/');
        upstream.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }));
        expect((await site('sites-org--blog.freegent.page', '/go')).status).toBe(502);
        upstream.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://sites-org.github.io/other-repo/' } }));
        expect((await site('sites-org--blog.freegent.page', '/go2')).status).toBe(502);
    });

    it('a redirect that would turn into a protocol-relative URL is not followed', async () => {
        upstream.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://sites-org.github.io/blog//evil.example/x' } }));
        expect((await site('sites-org--blog.freegent.page', '/go')).status).toBe(502);
    });

    it('/keys tells the page where sites live', async () => {
        const r = await worker.fetch(new Request('https://proxy.example/keys', { headers: { Origin: ORIGIN, 'CF-Connecting-IP': '203.0.113.9' } }), SITE_ENV);
        expect((await r.json()).sitesSuffix).toBe('.freegent.page');
    });

    it('the shared token may update a repo\'s Pages source', async () => {
        const r = await gh('PUT', '/repos/sites-org/blog/pages', { key: 'pw' });
        expect(r.status).toBe(200);
    });
});
