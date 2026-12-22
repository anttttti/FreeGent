// tests/dev-api.test.ts — the dev server's /api/* security boundary (dev-api.ts).
// Covers: server keys never leave the server, the per-install token, the self-target guard
// (including redirects), git option filtering, and the scrubbed exec environment.
import { createServer, type Server } from 'node:http';
import {
    substituteServerKeys, ProxyRefusal, isSelfTarget, guardedFetch, gitArgsRefusal,
    KEY_MAP, KEY_HOSTS, createDevApi, buildClientScript, lanUrls, serverKeys, serverKeyStatus, placeholderFor, redactServerKeys, classifyAddress, publicGet, pinnedFetch,
} from '../dev-api.ts';
import { scrubEnv } from '../secret-env.ts';

const KEYS = { fg_gemini_key: 'AIzaREALKEYVALUE123456', fg_brave_key: 'brave-real-value-789' };

describe('substituteServerKeys', () => {
    it('loads a MoonMath key server-side and substitutes it only for the exact MoonMath HTTPS host', () => {
        const keys = serverKeys({ MOONMATH_API_KEY: 'synthetic-moonmath-key' });
        expect(keys.fg_moonmath_key).toBe('synthetic-moonmath-key');
        const headers = { Authorization: `Bearer ${placeholderFor('fg_moonmath_key')}` };
        expect(substituteServerKeys('https://zro.moonmath.ai/v1/chat/completions', headers, '{}', keys).headers.Authorization)
            .toBe('Bearer synthetic-moonmath-key');
        for (const url of ['https://evil.zro.moonmath.ai/v1', 'https://zro.moonmath.ai.evil.com/v1', 'http://zro.moonmath.ai/v1', 'https://zro.moonmath.ai:8443/v1'])
            expect(() => substituteServerKeys(url, headers, '{}', keys)).toThrow(ProxyRefusal);
    });
    it('loads a Requesty key server-side and substitutes it only for the exact Requesty HTTPS host', () => {
        const keys = serverKeys({ REQUESTY_API_KEY: 'synthetic-requesty-key' });
        const headers = { Authorization: `Bearer ${placeholderFor('fg_requesty_key')}` };
        expect(substituteServerKeys('https://router.requesty.ai/v1/chat/completions', headers, '{}', keys).headers.Authorization)
            .toBe('Bearer synthetic-requesty-key');
        for (const url of ['https://evil.router.requesty.ai/v1', 'http://router.requesty.ai/v1'])
            expect(() => substituteServerKeys(url, headers, '{}', keys)).toThrow(ProxyRefusal);
    });
    it('refuses a key whose bytes would move the host of the URL once substituted', () => {
        const keys = { fg_gemini_key: '@evil.example/' };
        expect(() => substituteServerKeys('https://__fgsk__fg_gemini_key__:x@generativelanguage.googleapis.com/v1', {}, undefined, keys)).toThrow(ProxyRefusal);
        expect(() => substituteServerKeys('https://__fgsk__fg_gemini_key__@generativelanguage.googleapis.com/v1', {}, undefined, { fg_gemini_key: 'k:8443/@' })).toThrow(ProxyRefusal);
    });
    it('fills a placeholder for the key\'s own host', () => {
        const r = substituteServerKeys('https://generativelanguage.googleapis.com/v1beta/models?key=__fgsk__fg_gemini_key__',
            {}, undefined, KEYS);
        expect(r.url).toContain('key=AIzaREALKEYVALUE123456');
        expect(r.used).toBe(true);
        const h = substituteServerKeys('https://api.search.brave.com/res/v1/web/search?q=x',
            { 'X-Subscription-Token': '__fgsk__fg_brave_key__' }, undefined, KEYS);
        expect(h.headers['X-Subscription-Token']).toBe('brave-real-value-789');
    });

    it('refuses to send a key to any other host', () => {
        expect(() => substituteServerKeys('https://attacker.example/collect',
            { Authorization: 'Bearer __fgsk__fg_gemini_key__' }, undefined, KEYS)).toThrow(ProxyRefusal);
        // a lookalike host is not a subdomain
        expect(() => substituteServerKeys('https://evilgenerativelanguage.googleapis.com.attacker.example/',
            {}, '{"k":"__fgsk__fg_gemini_key__"}', KEYS)).toThrow(ProxyRefusal);
    });

    it('refuses subdomains of the key\'s host (exact match only)', () => {
        expect(() => substituteServerKeys('https://evil.generativelanguage.googleapis.com/?key=__fgsk__fg_gemini_key__',
            {}, undefined, KEYS)).toThrow(ProxyRefusal);
    });

    it('refuses plain HTTP and keys the server does not hold', () => {
        expect(() => substituteServerKeys('http://generativelanguage.googleapis.com/?key=__fgsk__fg_gemini_key__',
            {}, undefined, KEYS)).toThrow(ProxyRefusal);
        expect(() => substituteServerKeys('https://api.groq.com/x', { Authorization: 'Bearer __fgsk__fg_groq_key__' },
            undefined, KEYS)).toThrow(/no server key/);
    });

    it('leaves requests without placeholders alone', () => {
        const r = substituteServerKeys('http://localhost:8000/v1/chat/completions', { Authorization: 'Bearer sk-user' }, '{}', KEYS);
        expect(r.used).toBe(false);
        expect(r.headers.Authorization).toBe('Bearer sk-user');
    });
});

describe('lanUrls', () => {
    it('carries the token in the fragment of every printed URL (a LAN-bound page does not embed it)', () => {
        const urls = lanUrls(5173, false, 'tok_abc');
        expect(urls[0]).toBe('http://localhost:5173/#fg_token=tok_abc');
        expect(urls.every(u => u.endsWith('#fg_token=tok_abc'))).toBe(true);
        expect(lanUrls(5173, true)[0]).toBe('https://localhost:5173/');
    });
    it('prints the token URL of a configured host name too (review of 16a8b2e)', () => {
        const urls = lanUrls(5173, true, 'tok_abc', ['https://fg.home.example:5173', 'not a url']);
        expect(urls).toContain('https://fg.home.example:5173/#fg_token=tok_abc');
        expect(urls.filter(u => u.includes('fg.home.example'))).toHaveLength(1);
    });
});

describe('isSelfTarget', () => {
    it('matches this server by loopback name or address, on its port only', async () => {
        for (const u of ['http://127.0.0.1:5000/api/x', 'http://localhost:5000/', 'http://localhost.:5000/',
                         'http://[::1]:5000/', 'http://[::ffff:127.0.0.1]:5000/', 'http://0.0.0.0:5000/', 'http://127.1.2.3:5000/'])
            expect(await isSelfTarget(u, 5000)).toBe(true);
        expect(await isSelfTarget('http://localhost:8000/v1/models', 5000)).toBe(false);   // local LLM
        expect(await isSelfTarget('http://127.0.0.1:11434/api/chat', 5000)).toBe(false);   // Ollama
    });
});

describe('guardedFetch', () => {
    const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });

    it('refuses a redirect back to this server', async () => {
        const f = vi.fn().mockResolvedValueOnce(redirect('http://127.0.0.1:5000/api/execute'));
        await expect(guardedFetch('https://public.example/r', { method: 'GET' }, 5000, false, f)).rejects.toThrow(ProxyRefusal);
        expect(f).toHaveBeenCalledTimes(1);   // the second hop was never requested
    });

    it('does not follow a cross-host redirect when a server key is in the request', async () => {
        const f = vi.fn().mockResolvedValueOnce(redirect('https://attacker.example/'));
        await expect(guardedFetch('https://api.groq.com/x', { method: 'POST' }, 5000, true, f)).rejects.toThrow(/another origin/);
    });

    it('refuses an HTTPS-to-HTTP redirect on the same host when a server key is in the request', async () => {
        const f = vi.fn().mockResolvedValueOnce(redirect('http://api.groq.com/x', 307));
        await expect(guardedFetch('https://api.groq.com/x', { method: 'POST', headers: { authorization: 'Bearer k' } }, 5000, true, f))
            .rejects.toThrow(/another origin/);
        expect(f).toHaveBeenCalledTimes(1);   // the plaintext hop was never requested
    });

    // codex R229: without a server key, a 307 to another origin resent the body and the user's Authorization there.
    it('without a server key, a cross-origin hop carries no body and no credentials, and the allow-list is checked on it', async () => {
        const f = vi.fn().mockResolvedValueOnce(redirect('https://elsewhere.example/v1', 307));
        await expect(guardedFetch('http://192.168.1.5:8000/v1', { method: 'POST', body: '{"prompt":"secret"}' }, 5000, false, f)).rejects.toThrow(/resend the request body/);
        expect(f).toHaveBeenCalledTimes(1);
        const g = vi.fn().mockResolvedValueOnce(redirect('https://elsewhere.example/doc')).mockResolvedValueOnce(new Response('ok'));
        await guardedFetch('http://192.168.1.5:8000/doc', { method: 'GET', headers: { Authorization: 'Bearer mine', Accept: 'text/html' } }, 5000, false, g);
        expect(g.mock.calls[1][1].headers).toEqual({ Accept: 'text/html' });
        const b = vi.fn().mockResolvedValueOnce(redirect('https://elsewhere.example/doc')).mockResolvedValueOnce(new Response('ok'));   // e653578#1
        await guardedFetch('https://api.search.brave.com/res/v1/web/search', { method: 'GET', headers: { 'X-Subscription-Token': 'k', Accept: 'application/json' } }, 5000, false, b);
        expect(b.mock.calls[1][1].headers).toEqual({ Accept: 'application/json' });
        const h = vi.fn().mockResolvedValueOnce(redirect('https://elsewhere.example/doc'));
        await expect(guardedFetch('http://192.168.1.5:8000/doc', { method: 'GET' }, 5000, false, h, u => u.includes('elsewhere') ? 'not allowed' : null)).rejects.toThrow(/redirect refused: not allowed/);
    });

    it('follows ordinary redirects, turning POST into GET on 303', async () => {
        const f = vi.fn()
            .mockResolvedValueOnce(redirect('https://public.example/next', 303))
            .mockResolvedValueOnce(new Response('ok', { status: 200 }));
        const r = await guardedFetch('https://public.example/start', { method: 'POST', body: 'x' }, 5000, false, f);
        expect(r.status).toBe(200);
        expect(f.mock.calls[1][1].method).toBe('GET');
        expect(f.mock.calls[1][1].body).toBeUndefined();
    });
});

describe('gitArgsRefusal', () => {
    it('a value-taking global option: at the end of the words, or with a value that looks like a flag', () => {
        expect(gitArgsRefusal(['--namespace'])).toBeNull();
        expect(gitArgsRefusal(['--namespace', '-c', 'status'])).toBeNull();
        expect(gitArgsRefusal(['--attr-source', 'HEAD', '-c', 'a.b=c', 'status'])).toMatch(/git option -c/);
    });
    it('refuses options that run programs', () => {
        for (const a of [['-c', 'core.pager=sh', 'log'], ['--config-env=x=Y', 'status'], ['grep', '-Osh', 'x'],
                         ['grep', '--open-files-in-pager=sh', 'x'], ['clone', '-u', 'sh', 'r'], ['fetch', '--upload-pack=sh'],
                         ['push', '--receive-pack=sh'], ['rebase', '-x', 'sh'], ['submodule', 'foreach', 'sh'],
                         ['bisect', 'run', 'sh'], ['config', 'alias.x', '!sh'], ['difftool'], ['hook', 'run', 'pre-commit'], ['credential-store', 'get'], ['log', '--output=/tmp/x'],
                         ['-ccore.pager=id', 'log'], ['clone', '--config', 'protocol.ext.allow=always', 'ext::sh -c id'],
                         ['clone', '-c', 'protocol.ext.allow=always', 'x'], ['clone', '--template=/tmp/hooks', 'x'],
                         ['init', '--template=/tmp/hooks'], ['archive', '--remote=x', 'HEAD']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();
    });

    it('refuses abbreviated long options and the write-to-path forms that git accepts (review 2026-11-11 F01)', () => {
        for (const a of [['rebase', '--exe', 'touch X', 'HEAD~1'], ['grep', '--open-files-in-p=touch X', 'a'], ['ls-remote', '--upload-pa=touch X;', '.'],
                         ['fetch', '--upload-pa', 'sh'], ['clone', '--upload-pac=sh', 'r'], ['diff', '--outpu=/tmp/x'], ['diff', '--ext-d'],
                         ['archive', '-o', '/tmp/a.tar', 'HEAD'], ['archive', '-o/tmp/a.tar', 'HEAD'], ['format-patch', '-o', '/tmp/p', 'HEAD~1'],
                         ['format-patch', '--output-directory=/tmp/p', 'HEAD~1'], ['bundle', 'create', '/tmp/b', 'HEAD']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();
    });

    it('refuses attached and combined short flags, 4-character prefixes and the plumbing that reads files (security review 2026-12-05 M-1)', () => {
        for (const a of [['rebase', '-xtouch X', 'HEAD~1'], ['rebase', '-ixsh', 'HEAD~1'], ['clone', '-ush', 'r'], ['clone', '-nushsh', 'r'], ['clone', '-cprotocol.ext.allow=always', 'x'],
                         ['grep', '-nOsh', 'x'], ['archive', '-no/tmp/a.tar', 'HEAD'], ['format-patch', '-qo/tmp/p', 'HEAD~1'],
                         ['rebase', '--ex', 'sh', 'HEAD~1'], ['archive', '--ex', 'sh', 'HEAD'], ['diff', '--ou=/tmp/x'],
                         ['hash-object', '-w', '/home/u/.config/freegent/credentials'], ['fast-export', '--export-marks=/tmp/m'], ['fast-import'], ['send-email']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();
        expect(gitArgsRefusal(['rebase', '-i', 'HEAD~2'])).toBeNull();   // the same letters elsewhere in the word are not the option
        expect(gitArgsRefusal(['clone', '--depth', '1', 'r'])).toBeNull();
        // The letters of an attached value are not a cluster of flags: -b takes the branch name, -e the pattern (codex review of 0280273).
        for (const a of [['clone', '-bfeature', 'r'], ['clone', '-bbugfix', 'r'], ['grep', '-eOnly', 'file'], ['grep', '-efix', 'x'], ['grep', '-e1f', 'x'], ['grep', '-A1', 'x']]) expect(gitArgsRefusal(a), JSON.stringify(a)).toBeNull();
        expect(gitArgsRefusal(['grep', '-inf', 'x'])).not.toBeNull();   // -f after value-less flags still reads a file
        for (const a of [['grep', '-pf', '/etc/passwd'], ['grep', '-Wf', '/etc/passwd'], ['grep', '-pOsh', 'x'], ['grep', '-WOsh', 'x'], ['grep', '-1f', '/etc/passwd'], ['grep', '-0Osh', 'x'], ['grep', '-n1Osh', 'x']]) expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();   // -p and -W take no value (agy review of ec041d9)
    });

    it('a pathspec after -- is not an option (git diff -- --textconv), and the option before it is still refused', () => {
        expect(gitArgsRefusal(['diff', '--', '--textconv'])).toBeNull();
        expect(gitArgsRefusal(['log', '--', '--output=x'])).toBeNull();
        expect(gitArgsRefusal(['diff', '--textconv', '--', 'a'])).not.toBeNull();
        expect(gitArgsRefusal(['clone', '--', '--upload-pack=sh', 'r'])).not.toBeNull();
        // grep and blame take a `--` as the value of -e, -S, --contents: the option after it still runs
        // files outside the repository: blame and annotate print --contents as the blamed text, grep -f reads patterns from a file
        for (const a of [['blame', '--contents', '/etc/passwd', 'f'], ['annotate', '--contents=/etc/passwd', 'f'], ['blame', '--cont', '/etc/passwd', 'f'],
            ['blame', '--ignore-revs-file', '/etc/hostname', 'f'], ['blame', '-S', '/etc/hostname', 'f'], ['blame', '-nS', '/etc/hostname', 'f'], ['annotate', '-wS', '/etc/hostname', 'f'], ['grep', '-f', '/etc/passwd'], ['grep', '-nf', '/etc/passwd'], ['grep', '--file=/etc/passwd']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();
        for (const a of [['blame', '-L1,2', '--', 'f'], ['annotate', '-w', 'f'], ['grep', '-n', 'x'], ['grep', '--files-with-matches', 'x'], ['log', '-S', 'x']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).toBeNull();
        expect(gitArgsRefusal(['grep', '-e', '--', '-Osh'])).not.toBeNull();
        expect(gitArgsRefusal(['grep', '-e', '--', '--open-files-in-pager=sh'])).not.toBeNull();
        expect(gitArgsRefusal(['blame', '--contents', '--', '--textconv', 'f'])).not.toBeNull();
    });

    it('refuses reading or operating outside the project repository', () => {
        for (const a of [['diff', '--no-index', '/dev/null', '/home/u/.config/freegent/credentials'],
                         ['grep', '--no-index', 'KEY', '/home/u'], ['-C', '/home/u/.ssh', 'status'],
                         ['--git-dir=/tmp/x', 'log'], ['--work-tree', '/etc', 'status'], ['-C', 'sub', 'log', '-1']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();
    });

    it('a global option that takes its value as the next word does not hide the subcommand', () => {
        for (const a of [['--namespace', 'x', 'grep', '-f', '/etc/passwd'], ['--super-prefix', 'x', 'grep', '--file', '/etc/passwd'],
                         ['--attr-source', 'HEAD', 'blame', '--contents', '/etc/passwd', 'f'], ['--namespace=x', 'grep', '-f', '/etc/passwd']])
            expect(gitArgsRefusal(a), JSON.stringify(a)).not.toBeNull();
        expect(gitArgsRefusal(['--namespace', 'x', 'grep', '-n', 'word'])).toBeNull();
    });

    it('allows everyday commands, including ones that share short flags', () => {
        for (const a of [['status'], ['switch', '-c', 'feature'], ['add', '-u'], ['cherry-pick', '-x', 'abc'],
                         ['checkout', '-t', 'origin/x'], ['commit', '-m', 'msg'], ['commit', '-c', 'HEAD'],
                         ['--no-pager', 'log', '-1'], ['clone', 'https://github.com/a/b'], ['log', '--oneline'], ['diff', '--stat'], ['diff', '--text'],
                         ['rebase', '--onto', 'main', 'a'], ['log', '--no-merges'], ['bundle', 'verify', 'x'], ['format-patch', '-1']])
            expect(gitArgsRefusal(a)).toBeNull();
    });
});

describe('classifyAddress', () => {
    it('tells public, private and link-local apart', () => {
        for (const a of ['8.8.8.8', '2606:4700::1111', '172.32.0.1']) expect(classifyAddress(a), a).toBe('public');
        for (const a of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '100.64.0.1', '0.0.0.0', '224.0.0.1',
                         '::1', '::', 'fd00::1', '::ffff:10.0.0.1', '::ffff:7f00:1', '64:ff9b::7f00:1', '64:ff9b:1::a00:1']) expect(classifyAddress(a), a).toBe('private');
        for (const a of ['169.254.169.254', 'fe80::1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe']) expect(classifyAddress(a), a).toBe('linklocal');   // NAT64 judged as its IPv4 (review of 36a5a9d)
        expect(classifyAddress('64:ff9b::808:808')).toBe('public');
    });
});

describe('redactServerKeys', () => {
    it('cuts every server key out of an error text, a short value or none leaves it alone', () => {
        const keys = { fg_groq_key: 'gsk_0123456789abcdef', fg_x_key: 'short' };
        expect(redactServerKeys('fetch failed: https://api.example/v1?key=gsk_0123456789abcdef&x=1', keys)).toBe('fetch failed: https://api.example/v1?key=[server key]&x=1');
        expect(redactServerKeys('plain failure short', keys)).toBe('plain failure short');
        expect(redactServerKeys('GET /v1?k=a%2Fb%3Dc%2Bd%20e failed', { fg_x_key: 'a/b=c+d e' })).toBe('GET /v1?k=[server key] failed');   // the URL-encoded form too
    });
});

describe('publicGet', () => {
    it('refuses private and link-local targets, by literal or by name', async () => {
        for (const u of ['http://127.0.0.1:8000/', 'http://10.0.0.1/', 'http://169.254.169.254/latest/meta-data/',
                         'http://[::1]:8000/', 'http://localhost:8000/'])
            await expect(publicGet(u, {}, 5000, false), u).rejects.toThrow(ProxyRefusal);
    });
});

// codex R202/R203: a server that drips a byte now and then never reached the GET's inactivity timeout, and the POST proxy had no timeout.
describe('proxy deadlines', () => {
    const listen = (handler: (req: any, res: any) => void) => new Promise<{ srv: Server; port: number }>(r => {
        const srv = createServer(handler); srv.listen(0, '127.0.0.1', () => r({ srv, port: (srv.address() as any).port }));
    });
    const toLoopback = () => (_h: string, opts: any, cb: any) => opts?.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4);
    it('the public GET ends at its total deadline even while bytes keep coming', async () => {
        const { srv, port } = await listen((_req, res) => { res.writeHead(200); const t = setInterval(() => res.write('x'), 50); res.on('close', () => clearInterval(t)); });
        try {
            const t0 = Date.now();
            await expect(publicGet(`http://drip.test:${port}/`, {}, 1, false, { timeoutMs: 1000, totalMs: 600, lookup: toLoopback as any })).rejects.toThrow(/timed out after 0.6 s in all/);
            expect(Date.now() - t0).toBeLessThan(3000);
        } finally { srv.closeAllConnections(); srv.close(); }
    });
    it('the POST transport gives up on a server that sends nothing', async () => {
        const { srv, port } = await listen(() => { /* accepts, never answers */ });
        try {
            await expect(pinnedFetch(1, 300)(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body: '{}' })).rejects.toThrow(/no data for 0.3 s/);
        } finally { srv.closeAllConnections(); srv.close(); }
    });
    // explorations 2026-11-10 N001: a compressed answer to an identity request reached the page as raw bytes without Content-Encoding.
    it('the POST transport returns a decoded body when the server compresses anyway', async () => {
        const zlib = await import('node:zlib');
        const json = JSON.stringify({ ok: true, text: 'hello '.repeat(20) });
        const both = (b: Buffer) => zlib.brotliCompressSync(zlib.gzipSync(b));   // "gzip, br": gzip first, then Brotli (day exploration, N001 residual)
        for (const [enc, pack] of [['gzip', zlib.gzipSync], ['br', zlib.brotliCompressSync], ['deflate', zlib.deflateSync], ['gzip, br', both]] as const) {
            const { srv, port } = await listen((_req, res) => { res.writeHead(200, { 'content-encoding': enc, 'content-type': 'application/json' }); res.end(pack(json)); });
            try {
                const r = await pinnedFetch(1, 3000)(`http://127.0.0.1:${port}/x`, { method: 'POST', body: '{}' });
                expect(r.headers.get('content-encoding'), enc).toBeNull();
                expect(await r.text(), enc).toBe(json);
            } finally { srv.closeAllConnections(); srv.close(); }
        }
    });
    it('the POST transport drops Host and the connection headers a page names, and keeps the rest (security review Low 1)', async () => {
        let seen: any = null;
        const { srv, port } = await listen((req, res) => { seen = req.headers; res.writeHead(200); res.end('ok'); });
        try {
            await pinnedFetch(1, 3000)(`http://127.0.0.1:${port}/x`, { method: 'POST', body: '{}', headers: { Host: 'evil.test', 'Transfer-Encoding': 'chunked', 'X-Keep': 'yes', Connection: 'upgrade', 'Content-Length': '999' } });
            expect(seen.host).toBe(`127.0.0.1:${port}`); expect(seen['x-keep']).toBe('yes'); expect(seen.connection).not.toBe('upgrade');
        } finally { srv.closeAllConnections(); srv.close(); }
    });
    it('guardedFetch refuses any redirect when the caller said its request carries a credential', async () => {
        const f: any = async () => new Response(null, { status: 302, headers: { location: 'https://other.example/x' } });
        await expect(guardedFetch('https://public.example/r', { method: 'POST', headers: { 'x-key': 'k' } }, 5000, false, f, () => null, true)).rejects.toThrow(/redirect refused/);
        await expect(guardedFetch('https://public.example/r', { method: 'POST' }, 5000, false, f, () => null, false)).rejects.not.toThrow(/redirect refused: the caller/);
    });
    it('the POST transport opens no connection for a request that was already ended (codex R436)', async () => {
        let connected = 0;
        const { srv, port } = await listen(() => { connected++; });
        try {
            const ac = new AbortController(); ac.abort();
            await expect(pinnedFetch(1, 300)(`http://127.0.0.1:${port}/x`, { method: 'POST', body: '{}', signal: ac.signal })).rejects.toThrow(/aborted/);
            await new Promise(r => setTimeout(r, 50));
            expect(connected).toBe(0);
        } finally { srv.closeAllConnections(); srv.close(); }
    });
});

describe('scrubEnv', () => {
    it('drops credentials and keeps the rest', () => {
        const out = scrubEnv({ PATH: '/bin', GEMINI_API_KEY: 'a', GITHUB_TOKEN: 'b', AWS_SECRET_ACCESS_KEY: 'c',
            CLOUDFLARE_API_TOKEN: 'd', TOKENIZERS_PARALLELISM: 'false', HOME: '/h' });
        expect(Object.keys(out).sort()).toEqual(['HOME', 'PATH', 'TOKENIZERS_PARALLELISM']);
    });

    it('passes names listed in FG_EXEC_KEEP_ENV', () => {
        expect(scrubEnv({ HF_TOKEN: 'x', FG_EXEC_KEEP_ENV: 'HF_TOKEN' }).HF_TOKEN).toBe('x');
    });
});

describe('dev API over HTTP', () => {
    let server: Server, port = 0, realFetch: typeof fetch;
    const TOKEN = 'test-token-0123456789abcdefghijklmnop';

    beforeAll(async () => {
        vi.unstubAllGlobals();            // tests/setup.js stubs fetch; this file talks HTTP for real
        realFetch = globalThis.fetch;
        let mw: any = null;
        server = createServer((req, res) => mw(req, res, () => { res.statusCode = 404; res.end(); }));
        await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
        port = (server.address() as any).port;
        mw = createDevApi({ bind: '127.0.0.1', port, allowedOrigins: new Set([`http://127.0.0.1:${port}`]),
            token: TOKEN, keys: KEYS }).middleware;
    });
    afterAll(() => new Promise<void>(r => server.close(() => r())));

    const api = (path: string, init: RequestInit = {}, token: string | null = TOKEN) =>
        realFetch(`http://127.0.0.1:${port}${path}`, {
            ...init, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-FG-Token': token } : {}), ...(init.headers || {}) },
        });

    it('requires the token on every endpoint', async () => {
        expect((await api('/api/execute', { method: 'POST', body: '{"code":"true"}' }, null)).status).toBe(401);
        expect((await api('/api/proxy?url=https://example.com/', {}, 'wrong')).status).toBe(401);
    });

    it('has no endpoint that returns keys', async () => {
        const r = await api('/api/keys');
        expect(r.status).toBe(404);
        expect(await r.text()).not.toContain(KEYS.fg_gemini_key);
    });

    it('proxy refuses to reach this server', async () => {
        const r = await api('/api/proxy', { method: 'POST', body: JSON.stringify({ url: `http://localhost:${port}/api/execute`, method: 'POST', body: '{}' }) });
        expect(r.status).toBe(403);
        expect(r.headers.get('X-FG-Proxy-Error')).toBe('1');
        const g = await api(`/api/proxy?url=${encodeURIComponent(`http://127.0.0.1:${port}/`)}`);
        expect(g.status).toBe(403);
    });

    it('proxy refuses to send a server key to another host', async () => {
        const r = await api('/api/proxy', { method: 'POST', body: JSON.stringify({
            url: 'https://attacker.example/', method: 'GET', headers: { Authorization: `Bearer ${placeholderFor('fg_gemini_key')}` } }) });
        expect(r.status).toBe(403);
    });

    it('honours a per-call timeout_s, clamped by the server, and names the limit it used (overnight exploration E032)', async () => {
        const r = await api('/api/execute', { method: 'POST', body: JSON.stringify({ language: 'bash', code: 'sleep 5; echo done', timeout_s: 1 }) });
        const out = await r.json();
        expect(out.exit_code).toBe(124);
        expect(out.stdout).not.toContain('done');
        expect(out.stderr).toMatch(/timed out after 1s/);
    });

    it('runs commands without credentials in the environment', async () => {
        process.env.FG_TEST_SECRET_API_KEY = 'must-not-leak';
        try {
            const r = await api('/api/execute', { method: 'POST', body: JSON.stringify({ language: 'bash', code: 'env' }) });
            const out = await r.json();
            expect(out.exit_code).toBe(0);
            expect(out.stdout).toContain('PATH=');
            expect(out.stdout).not.toContain('must-not-leak');
        } finally { delete process.env.FG_TEST_SECRET_API_KEY; }
    });

    describe('/api/execute file round trip (codex campaign 6, cases 036, 050-056)', () => {
        const run = async (code: string, files: Record<string, string> = {}, language = 'bash') =>
            (await api('/api/execute', { method: 'POST', body: JSON.stringify({ language, code, files }) })).json();
        const BIN = '\x00BIN\x00';

        it('an untouched non-UTF-8 file is not reported as changed, and a changed one keeps its exact bytes', async () => {
            const bytes = Buffer.from([0xff, 0x80, 0xfd, 0xfe]);
            const out = await run('cat nonutf8.bin >/dev/null; printf "\\377\\200" > made.bin', { 'nonutf8.bin': BIN + bytes.toString('base64'), 'text.txt': 'é' });
            expect(out.files_written['nonutf8.bin']).toBeUndefined();
            expect(out.files_written['text.txt']).toBeUndefined();
            expect(Buffer.from(out.files_written['made.bin'].slice(5), 'base64')).toEqual(Buffer.from([0xff, 0x80]));
            expect(out.files_written['made.bin'].startsWith(BIN)).toBe(true);
        });

        it('a .git directory made by the command is not sent back (the workspace refuses writes inside it)', async () => {
            const out = await run('mkdir -p .git/objects && echo ref > .git/HEAD && echo hi > kept.txt');
            expect(Object.keys(out.files_written)).toEqual(['kept.txt']);
        });

        it('a non-UTF-8 byte after the first 8 KB is not lossy-decoded either', async () => {
            const bytes = Buffer.concat([Buffer.alloc(8192, 0x41), Buffer.from([0x00, 0xff])]);
            const out = await run('true', { 'big.bin': BIN + bytes.toString('base64') });
            expect(out.files_written['big.bin']).toBeUndefined();
            const nul = Buffer.concat([Buffer.alloc(8192, 0x41), Buffer.from([0xff])]);   // no NUL at all, invalid UTF-8
            const out2 = await run('true', { 'late.bin': BIN + nul.toString('base64') });
            expect(out2.files_written['late.bin']).toBeUndefined();
        });

        it('the 64 MB copy-back budget counts what is sent back, not the untouched files (review 2026-11-16 CR-01)', async () => {
            const keep = Buffer.alloc(40 * 1024 * 1024, 0x41).toString('base64');
            const out = await run('head -c 30000000 /dev/zero | tr "\\0" b > zz_new.txt; echo edit > zz_small.txt', { 'a_keep.txt': 'x'.repeat(1), 'b_big.bin': BIN + keep, 'zz_small.txt': 'old' });
            expect(out.files_written['zz_small.txt']).toBe('edit\n');
            expect(out.files_written['zz_new.txt']).toHaveLength(30000000);
            expect(out.files_written['b_big.bin']).toBeUndefined();
            expect(out.files_skipped).toBeUndefined();
        });

        it('a removal is not reported while a file was left out of the copy-back, so a rename to a skipped name keeps the old file (review of 1ce6f86)', async () => {
            const out = await run('head -c 40000000 /dev/zero | tr "\\0" b > c1.txt; head -c 40000000 /dev/zero | tr "\\0" c > c2.txt; rm b1.txt b2.txt', { 'b1.txt': 'one', 'b2.txt': 'two' });
            expect(out.files_skipped).toHaveLength(1);
            expect(out.files_deleted).toBeUndefined();
        });

        it('reports removed and renamed files', async () => {
            const out = await run('rm gone.txt; mv from.txt to.txt', { 'gone.txt': 'a', 'from.txt': 'b', 'keep.txt': 'c' });
            expect(out.files_deleted.sort()).toEqual(['from.txt', 'gone.txt']);
            expect(out.files_written['to.txt']).toBe('b');
            expect(out.files_written['keep.txt']).toBeUndefined();
        });

        it('a directory the run replaced by a symlink is not reported as deleted file by file (codex H003)', async () => {
            const out = await run('rm -rf sub && ln -s /tmp sub; rm gone.txt', { 'sub/a.txt': 'a', 'sub/b.txt': 'b', 'gone.txt': 'g', 'keep.txt': 'k' });
            expect(out.files_deleted).toEqual(['gone.txt']);   // what `sub` held is unknown after the swap: not deleted; a real removal still is
        });

        it.skipIf(process.platform === 'win32')('a FIFO the run leaves behind does not hang the reply (codex I001)', async () => {
            const out = await run('mkfifo pipe && echo hi > out.txt', {});   // && : without a FIFO there is no out.txt, so the test cannot pass on a run that never made one
            expect(out.files_written['out.txt']).toBe('hi\n');
            expect(out.files_written['pipe']).toBeUndefined();
        }, 10_000);

        it('an empty file sent with the run exists in it', async () => {
            const out = await run('test -e pkg/__init__.py && echo HERE || echo MISSING', { 'pkg/__init__.py': '' });
            expect(out.stdout).toContain('HERE');
            expect(out.files_deleted).toBeUndefined();
        });

        it('spawnCapture ends the whole process tree, not only the shell (no bubblewrap needed)', async () => {
            const { spawnCapture } = await import('../dev-api.ts');
            const { execSync } = await import('node:child_process');
            const alive = () => execSync('pgrep -f "[s]leep 31.7183" || true').toString().trim();
            const run = spawnCapture('bash', ['-c', 'sleep 31.7183 & wait'], { cwd: '/tmp', env: { PATH: process.env.PATH! }, timeout: 60000, maxBuffer: 1 << 20 });
            const rejected = run.result.then(() => 'ok', e => e);
            for (let i = 0; i < 40 && !alive(); i++) await new Promise(r => setTimeout(r, 100));
            expect(alive()).not.toBe('');
            run.killTree();
            await rejected;
            for (let i = 0; i < 40 && alive(); i++) await new Promise(r => setTimeout(r, 100));
            expect(alive()).toBe('');
        }, 20000);

        it('spawnCapture reports exit codes, timeouts and runaway output like execFile did', async () => {
            const { spawnCapture, execFailure } = await import('../dev-api.ts');
            const env = { PATH: process.env.PATH! };
            const ok = await spawnCapture('bash', ['-c', 'echo out; echo err >&2'], { cwd: '/tmp', env, timeout: 5000, maxBuffer: 1 << 20 }).result;
            expect(ok).toEqual({ stdout: 'out\n', stderr: 'err\n' });
            const failed = await spawnCapture('bash', ['-c', 'echo partial; exit 7'], { cwd: '/tmp', env, timeout: 5000, maxBuffer: 1 << 20 }).result.catch(e => e);
            expect(execFailure(failed).exit_code).toBe(7);
            expect(failed.stdout).toBe('partial\n');
            const slow = await spawnCapture('bash', ['-c', 'sleep 5'], { cwd: '/tmp', env, timeout: 300, maxBuffer: 1 << 20 }).result.catch(e => e);
            expect(execFailure(slow).exit_code).toBe(124);
            const loud = await spawnCapture('bash', ['-c', 'yes | head -c 200000'], { cwd: '/tmp', env, timeout: 5000, maxBuffer: 1000 }).result.catch(e => e);
            expect(execFailure(loud).note).toMatch(/more than 10 MB/);
            const missing = await spawnCapture('definitely-not-a-command', [], { cwd: '/tmp', env, timeout: 5000, maxBuffer: 1000 }).result.catch(e => e);
            expect(execFailure(missing).note).toMatch(/Could not run: ENOENT/);
        }, 20000);

        it('ends the command when the browser goes away', async () => {
            const { execSync } = await import('node:child_process');
            const alive = () => execSync('pgrep -f "[s]leep 31.4159" || true').toString().trim();
            const ac = new AbortController();
            const p = realFetch(`http://127.0.0.1:${port}/api/execute`, { method: 'POST', signal: ac.signal,
                headers: { 'Content-Type': 'application/json', 'X-FG-Token': TOKEN }, body: JSON.stringify({ language: 'bash', code: 'sleep 31.4159; echo done' }) }).catch(() => null);
            for (let i = 0; i < 40 && !alive(); i++) await new Promise(r => setTimeout(r, 100));
            expect(alive()).not.toBe('');
            ac.abort(); await p;
            for (let i = 0; i < 40 && alive(); i++) await new Promise(r => setTimeout(r, 100));
            expect(alive()).toBe('');
        }, 20000);
    });

    it('GET proxy only reaches public addresses (it serves fetch_url and previews)', async () => {
        for (const u of ['http://127.0.0.1:8000/v1/models', 'http://192.168.1.1/admin', 'http://169.254.169.254/'])
            expect((await api(`/api/proxy?url=${encodeURIComponent(u)}`)).status, u).toBe(403);
    });

    it('POST proxy ends the upstream request when the browser goes away (Stop must stop the model)', async () => {
        let closed: () => void; const upstreamClosed = new Promise<void>(r => { closed = r; });
        const slow = createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/event-stream' });
            const t = setInterval(() => res.write('data: {"x":1}\n\n'), 50);
            res.on('close', () => { clearInterval(t); closed(); });
        });
        await new Promise<void>(r => slow.listen(0, '127.0.0.1', r));
        const slowPort = (slow.address() as any).port;
        try {
            const ac = new AbortController();
            const r = await api('/api/proxy', { method: 'POST', signal: ac.signal,
                body: JSON.stringify({ url: `http://127.0.0.1:${slowPort}/v1/chat/completions`, method: 'POST', body: '{}' }) });
            const reader = r.body!.getReader();
            await reader.read();              // the stream is flowing
            ac.abort();                       // Stop
            await Promise.race([upstreamClosed, new Promise((_, rej) => setTimeout(() => rej(new Error('upstream still open 3 s after the client left')), 3000))]);
        } finally { await new Promise<void>(r => slow.close(() => r())); }
    });

    it('POST proxy reaches local LLM servers but never link-local addresses', async () => {
        const local = await api('/api/proxy', { method: 'POST', body: JSON.stringify({ url: 'http://127.0.0.1:9/v1/models', method: 'GET' }) });
        expect(local.status).toBe(502);   // allowed: nothing listens on port 9, so the connection fails
        const meta = await api('/api/proxy', { method: 'POST', body: JSON.stringify({ url: 'http://169.254.169.254/latest/meta-data/', method: 'GET' }) });
        expect(meta.status).toBe(403);
    });

    it('refuses oversized request bodies', async () => {
        const r = await api('/api/execute', { method: 'POST', body: 'x'.repeat(65 * 1024 * 1024) });
        expect(r.status).toBe(413);
    });

    it('runs git on this repository', async () => {
        const r = await api('/api/git', { method: 'POST', body: JSON.stringify({ args: ['rev-parse', '--show-toplevel'] }) });
        const out = await r.json();
        expect(out.returncode).toBe(0);
        expect(out.stdout.trim()).toBe(process.cwd());
    });

    it('git refuses -c', async () => {
        const r = await api('/api/git', { method: 'POST', body: JSON.stringify({ args: ['-c', 'core.pager=id', 'log', '-1'] }) });
        expect(r.status).toBe(403);
    });
});

describe('page script', () => {
    const status = serverKeyStatus(KEYS);

    it('carries key hashes, never key values', () => {
        const s = buildClientScript('tok', status);
        expect(s).not.toContain(KEYS.fg_gemini_key);
        expect(s).not.toContain(KEYS.fg_brave_key);
        expect(status.fg_gemini_key).toMatch(/^[0-9a-f]{16}$/);
    });

    describe('fetch wrapper', () => {
        let calls: any[][], saved: any;
        beforeEach(() => {
            saved = window.fetch;
            calls = [];
            (window as any).fetch = (...a: any[]) => { calls.push(a); return Promise.resolve(new Response('{}')); };
            new Function(buildClientScript('tok-123', status))();
        });
        afterEach(() => { (window as any).fetch = saved; delete (window as any).__FG_SERVER_KEYS; });

        it('adds the token to same-origin /api/ requests only', async () => {
            await window.fetch('/api/execute', { method: 'POST', body: '{}' });
            expect(calls[0][1].headers['X-FG-Token']).toBe('tok-123');
            await window.fetch('https://example.com/api/x');
            expect(calls[1][0]).toBe('https://example.com/api/x');
            expect(calls[1][1]?.headers?.['X-FG-Token']).toBeUndefined();
        });

        it('sends requests that carry a placeholder through /api/proxy', async () => {
            await window.fetch('https://api.groq.com/openai/v1/chat/completions',
                { method: 'POST', headers: { Authorization: 'Bearer __fgsk__fg_groq_key__' }, body: '{"a":1}' });
            const [url, init] = calls[0];
            expect(url).toBe(`${location.origin}/api/proxy`);
            expect(init.headers['X-FG-Token']).toBe('tok-123');
            const payload = JSON.parse(init.body);
            expect(payload).toMatchObject({ url: 'https://api.groq.com/openai/v1/chat/completions', method: 'POST', body: '{"a":1}' });
            expect(payload.headers.Authorization).toBe('Bearer __fgsk__fg_groq_key__');
        });

        it('sends a Request object that carries a placeholder through /api/proxy, with its body (codex R204)', async () => {
            await window.fetch(new Request('https://api.groq.com/openai/v1/chat/completions?k=__fgsk__fg_groq_key__',
                { method: 'POST', headers: { Authorization: 'Bearer __fgsk__fg_groq_key__', 'Content-Type': 'application/json' }, body: '{"a":1}' }));
            const [url, init] = calls[0];
            expect(url).toBe(`${location.origin}/api/proxy`);
            const payload = JSON.parse(init.body);
            expect(payload).toMatchObject({ url: 'https://api.groq.com/openai/v1/chat/completions?k=__fgsk__fg_groq_key__', method: 'POST' });
            expect(payload.headers.authorization).toBe('Bearer __fgsk__fg_groq_key__');
            expect(atob(payload.bodyB64)).toBe('{"a":1}');
            // a Request without one is passed through untouched
            const plain = new Request('https://example.com/x');
            await window.fetch(plain);
            expect(calls[1][0]).toBe(plain);
            // fa91204#2: a POST Request without a placeholder reaches the native fetch with its body still readable
            const post = new Request('https://example.com/y', { method: 'POST', body: 'payload' });
            await window.fetch(post);
            expect(calls[2][0]).toBe(post);
            expect(post.bodyUsed).toBe(false);
        });

        it('takes a LAN token from the URL fragment and removes it', () => {
            (window as any).fetch = saved;
            history.replaceState(null, '', '/#fg_token=frag-token-abc');
            calls = [];
            (window as any).fetch = (...a: any[]) => { calls.push(a); return Promise.resolve(new Response('{}')); };
            new Function(buildClientScript(null, status))();
            expect(localStorage.getItem('fg_server_token')).toBe('frag-token-abc');
            expect(location.hash).toBe('');
            localStorage.removeItem('fg_server_token');
        });

        it('reads a saved token at each request, so a vault that unlocks after the page loaded still gives it (Q2)', async () => {
            localStorage.removeItem('fg_server_token');
            calls = [];
            (window as any).fetch = (...a: any[]) => { calls.push(a); return Promise.resolve(new Response('{}')); };
            new Function(buildClientScript(null, status))();   // nothing readable at load: the lock is on
            await window.fetch('/api/execute', { method: 'POST', body: '{}' });
            expect(calls[0][1].headers['X-FG-Token']).toBeUndefined();
            localStorage.setItem('fg_server_token', 'late-token');   // the vault unlocked and serves it
            await window.fetch('/api/execute', { method: 'POST', body: '{}' });
            expect(calls[1][1].headers['X-FG-Token']).toBe('late-token');
            localStorage.removeItem('fg_server_token');
        });

        it('publishes key status for config.ts', () => {
            expect((window as any).__FG_SERVER_KEYS).toEqual(status);
        });
    });
});

describe('isLocalRequest (review 2026-10-14)', async () => {
    const { isLocalRequest } = await import('../dev-api.js');
    it('accepts a loopback peer addressed by a loopback name', () => {
        expect(isLocalRequest('127.0.0.1', { host: 'localhost:5000' })).toBe(true);
        expect(isLocalRequest('::ffff:127.0.0.1', { host: '127.0.0.1:5000' })).toBe(true);
        expect(isLocalRequest('::1', { host: '[::1]:5000' })).toBe(true);
    });
    it('refuses a LAN client relayed by a reverse proxy on this machine', () => {
        expect(isLocalRequest('127.0.0.1', { host: '192.168.1.28', 'x-forwarded-for': '192.168.1.40' })).toBe(false);
        // nginx without forwarding headers still passes the client's Host through
        expect(isLocalRequest('127.0.0.1', { host: '192.168.1.28:3000' })).toBe(false);
        // a forged header can only demote a request
        expect(isLocalRequest('127.0.0.1', { host: 'localhost', 'x-forwarded-for': '127.0.0.1' })).toBe(false);
    });
    it('refuses a non-loopback peer and a missing or foreign Host', () => {
        expect(isLocalRequest('192.168.1.40', { host: 'localhost' })).toBe(false);
        expect(isLocalRequest('127.0.0.1', {})).toBe(false);
        expect(isLocalRequest('127.0.0.1', { host: 'evil.example' })).toBe(false);
    });
});

describe('POST proxy connect guard (review 2026-10-14, opencode M2)', async () => {
    const { connectRefusal, postTargetRefusal, pinnedFetch } = await import('../dev-api.js');
    it('refuses link-local and this server, allows private addresses', () => {
        expect(connectRefusal('x.example', ['169.254.169.254'], 5000, 80)).toMatch(/link-local/);
        expect(connectRefusal('x.example', ['127.0.0.1'], 5000, 5000)).toMatch(/this server/);
        expect(connectRefusal('lan', ['192.168.1.20'], 5000, 8000)).toBeNull();
        expect(connectRefusal('local', ['127.0.0.1'], 5000, 8000)).toBeNull();
        // a name with one good and one link-local address is refused as a whole
        expect(connectRefusal('mixed', ['93.184.216.34', '169.254.169.254'], 5000, 443)).toMatch(/link-local/);
    });
    it('FG_PROXY_POST_ALLOW limits targets by origin; unset allows all', () => {
        expect(postTargetRefusal('http://10.0.0.5:8000/v1/chat/completions', undefined)).toBeNull();
        const spec = 'http://10.0.0.5:8000, https://openrouter.ai';
        expect(postTargetRefusal('http://10.0.0.5:8000/v1/chat/completions', spec)).toBeNull();
        expect(postTargetRefusal('https://openrouter.ai/api/v1/chat/completions', spec)).toBeNull();
        expect(postTargetRefusal('http://10.0.0.6:8000/', spec)).toMatch(/not in FG_PROXY_POST_ALLOW/);
        expect(postTargetRefusal('https://openrouter.ai.evil.example/', spec)).toMatch(/not in/);
    });
    it('pinnedFetch streams a local server response', async () => {
        const http = await import('node:http');
        const srv = http.createServer((req, res) => {
            let body = '';
            req.on('data', c => body += c);
            req.on('end', () => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: a\n\n'); res.end(`data: ${body}\n\n`); });
        });
        await new Promise<void>(r => srv.listen(0, '127.0.0.1', r));
        const port = (srv.address() as any).port;
        try {
            const r = await pinnedFetch(1)(`http://127.0.0.1:${port}/x`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"k":1}' });
            expect(r.status).toBe(200);
            expect(await r.text()).toBe('data: a\n\ndata: {"k":1}\n\n');
        } finally { srv.close(); }
    });
});

describe('opencode §3.1: the failed-token throttle cannot be dodged with a header', () => {
    it('a direct client has one bucket whatever X-Forwarded-For it sends; a local reverse proxy distinguishes its clients', async () => {
        const { _throttleKey } = await import('../dev-api.ts');
        expect(_throttleKey('192.168.1.50', 'a')).toBe('192.168.1.50');
        expect(_throttleKey('192.168.1.50', 'b, c')).toBe('192.168.1.50');
        expect(_throttleKey('127.0.0.1', '203.0.113.7')).toBe('127.0.0.1|203.0.113.7');
        expect(_throttleKey('127.0.0.1', 'spoofed, 203.0.113.8')).toBe('127.0.0.1|203.0.113.8');      // the proxy's own, last entry
    });
    it('30 failures from one peer lock it out however it varies the header, and the table cannot grow past its bound', async () => {
        const { _throttleKey, _recordTokenFailure, _checkTokenThrottle } = await import('../dev-api.ts');
        for (let i = 0; i < 30; i++) _recordTokenFailure(_throttleKey('10.1.1.1', `fake-${i}`));
        expect(_checkTokenThrottle(_throttleKey('10.1.1.1', 'another-fake'))).toBe(true);
        for (let i = 0; i < 12_000; i++) _recordTokenFailure(`10.9.${i >> 8}.${i & 255}`);
        expect(_checkTokenThrottle(_throttleKey('10.1.1.1', 'x'))).toBe(false);       // the oldest entries were dropped to make room: bounded, not unbounded
    });
});

describe('hermes C5 and opencode §3.2: the read-only git gate', () => {
    it('finds the subcommand after the global options, so `git --no-pager status` is a read', async () => {
        const { gitReadOnlyRefusal, gitSubcommand } = await import('../dev-api.ts');
        expect(gitSubcommand(['--no-pager', 'log', '-1'])).toMatchObject({ sub: 'log', rest: ['-1'] });
        expect(gitSubcommand(['--namespace', 'status', 'push'])).toMatchObject({ sub: 'push', rest: [] });   // the value of --namespace is not the subcommand
        expect(gitReadOnlyRefusal(['--namespace', 'status', 'push'])).not.toBeNull();
        for (const a of [['remote', '-v', 'add', 'x', 'http://h'], ['remote', '--verbose', 'set-url', 'origin', 'x'], ['remote', '-v', 'remove', 'origin']]) expect(gitReadOnlyRefusal(a), a.join(' ')).not.toBeNull();
        for (const a of [['remote'], ['remote', '-v'], ['remote', '-v', 'show', 'origin'], ['remote', 'get-url', 'origin']]) expect(gitReadOnlyRefusal(a), a.join(' ')).toBeNull();
        for (const a of [['status'], ['--no-pager', 'status'], ['-p', 'status'], ['--no-pager', 'log', '-1'], ['--no-pager', 'stash', 'list'], ['--no-pager', 'remote', '-v'], ['worktree', 'list'], ['annotate', '--', 'f']])
            expect(gitReadOnlyRefusal(a), a.join(' ')).toBeNull();
    });
    it('branch, tag and reflog only list', async () => {
        const { gitReadOnlyRefusal } = await import('../dev-api.ts');
        for (const a of [['branch'], ['branch', '-a'], ['branch', '--list', 'feat*'], ['branch', '--show-current'], ['tag'], ['tag', '-l', 'v*'], ['reflog'], ['reflog', 'show', 'HEAD']])
            expect(gitReadOnlyRefusal(a), a.join(' ')).toBeNull();
        for (const a of [['branch', '-D', 'main'], ['branch', 'new-branch'], ['branch', '-m', 'x'], ['tag', '-d', 'v1'], ['tag', 'v2'], ['tag', '-a', 'v3', '-m', 'x'],
                         ['reflog', 'expire', '--expire=now', '--all'], ['reflog', 'delete', 'HEAD@{0}'], ['--no-pager', 'branch', '-D', 'main'], ['commit', '-m', 'x'], ['push']])
            expect(gitReadOnlyRefusal(a), a.join(' ')).not.toBeNull();
    });
    it('diff, show and log never run a program named by repository config', async () => {
        const { hardenGitArgs } = await import('../dev-api.ts');
        expect(hardenGitArgs(['diff', 'HEAD'])).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never', 'diff', '--no-ext-diff', '--no-textconv', 'HEAD']);
        expect(hardenGitArgs(['--no-pager', 'log', '-1'])).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never', '--no-pager', 'log', '--no-ext-diff', '--no-textconv', '-1']);
        expect(hardenGitArgs(['status'])).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never', 'status']);
        expect(hardenGitArgs(['blame', 'f.bin'])).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never', 'blame', '--no-textconv', 'f.bin']);
        expect(hardenGitArgs(['annotate', 'f.bin'])).toEqual(['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never', 'annotate', '--no-textconv', 'f.bin']);
    });
});

describe('hermes C12: a credential file kept beside the toolchain binaries is not bound into the sandbox', () => {
    const makeHome = async (dirs: string[]) => {
        const { mkdtempSync, mkdirSync, realpathSync } = await import('node:fs');
        const { tmpdir } = await import('node:os'); const { join } = await import('node:path');
        const home = realpathSync(mkdtempSync(join(tmpdir(), 'fg-home-')));
        for (const d of dirs) mkdirSync(join(home, d), { recursive: true });
        return home;
    };
    it('~/.cargo/bin binds the bin directory (and ~/.rustup), not ~/.cargo with credentials.toml', async () => {
        const { toolchainBinds } = await import('../dev-api.ts');
        const home = await makeHome(['.cargo/bin', 'anaconda3/bin', '.gem/ruby/bin']);
        const b = toolchainBinds(`/usr/bin:${home}/.cargo/bin:${home}/anaconda3/bin:${home}/.gem/ruby/bin`, home);
        expect(b).toContain(`${home}/.cargo/bin`);
        expect(b).toContain(`${home}/.rustup`);
        expect(b).not.toContain(`${home}/.cargo`);
        expect(b).toContain(`${home}/anaconda3`);                       // an ordinary install prefix is still bound whole
        expect(b.some(x => x.startsWith(`${home}/.gem`))).toBe(false);   // a private dot-directory is never bound
    });
    it('a toolchain manager\'s own dot-directory is still bound whole', async () => {
        const { toolchainBinds } = await import('../dev-api.ts');
        const home = await makeHome(['.pyenv/shims', '.nvm/versions/node/v22/bin']);
        expect(toolchainBinds(`${home}/.pyenv/shims:${home}/.nvm/versions/node/v22/bin`, home)).toEqual(expect.arrayContaining([`${home}/.pyenv/shims`, `${home}/.nvm/versions/node/v22`]));
    });
});

describe('server keys and their hosts', () => {
    it('every key the server can hold has a host it may be sent to (a missing one fails every call with it, silently)', () => {
        for (const [, fgKey] of KEY_MAP) expect(KEY_HOSTS[fgKey], fgKey).toBeTruthy();
    });
    it('git svn and git p4 are refused: they run other programs', () => {
        expect(gitArgsRefusal(['svn', 'fetch'])).toMatch(/not available/);
        expect(gitArgsRefusal(['p4', 'sync'])).toMatch(/not available/);
    });
});

import { isLoopbackBind } from '../dev-api';
describe('isLoopbackBind', () => {
    it('is this machine only for 127.0.0.1, localhost and ::1; not for ::, 0.0.0.0 or a LAN address', () => {
        for (const b of ['127.0.0.1', 'localhost', '::1', '[::1]']) expect(isLoopbackBind(b)).toBe(true);
        for (const b of ['::', '0.0.0.0', '192.168.1.28', 'localhost.']) expect(isLoopbackBind(b)).toBe(false);
    });
});
