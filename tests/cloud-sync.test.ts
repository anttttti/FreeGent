import 'fake-indexeddb/auto';
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { sha256Js, sha256Hex, cloudSlug, CloudSyncClient, CloudError, pool, isSafeSyncPath } from '../cloud-sync';
import worker from '../cf-worker/worker.js';

class FakeR2 {
    objs = new Map<string, { data: Uint8Array; etag: string; uploaded: Date }>(); n = 0;
    /** As if everything stored so far had been uploaded two days ago. */
    age() { for (const o of this.objs.values()) o.uploaded = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000); }
    async get(k: string) { const o = this.objs.get(k); return o ? { etag: o.etag, size: o.data.length, body: new Response(o.data as BodyInit).body, text: async () => new TextDecoder().decode(o.data) } : null; }
    async head(k: string) { return this.objs.get(k) ? { key: k } : null; }
    async put(k: string, v: any, opt: any = {}) {
        const cur = this.objs.get(k);
        if (opt.onlyIf?.etagDoesNotMatch === '*' && cur) return null;
        if (opt.onlyIf?.etagMatches && (!cur || cur.etag !== opt.onlyIf.etagMatches)) return null;
        const data = typeof v === 'string' ? new TextEncoder().encode(v) : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(await new Response(v).arrayBuffer());
        if (opt.sha256 && createHash('sha256').update(data).digest('hex') !== opt.sha256) throw new Error('digest mismatch');
        const etag = 'e' + (++this.n); this.objs.set(k, { data, etag, uploaded: new Date() }); return { etag };
    }
    async list({ prefix = '', delimiter, limit = 1000 }: any = {}) {
        const keys = [...this.objs.keys()].filter(x => x.startsWith(prefix));
        if (delimiter) return { objects: [], delimitedPrefixes: [...new Set(keys.map(x => prefix + x.slice(prefix.length).split(delimiter)[0] + delimiter))], truncated: false };
        return { objects: keys.slice(0, limit).map(key => ({ key, uploaded: this.objs.get(key)!.uploaded })), truncated: false };
    }
    async delete(ks: string | string[]) { for (const k of [].concat(ks as any)) this.objs.delete(k); }
}

function setup(devKey = 'pw') {
    const env = { FG_DEV_KEY: 'pw', FG_SYNC: new FakeR2() };
    // A browser adds Content-Length to a fetch with a byte body, but a Request object cannot carry that forbidden header: present it through a proxy.
    const f = (async (url: any, init: any = {}) => {
        const req = new Request(String(url), { ...init, headers: { 'CF-Connecting-IP': '1.2.3.4', ...(init.headers || {}) } });
        const len = ArrayBuffer.isView(init.body) ? String(init.body.byteLength) : null;
        const seen = len === null ? req : new Proxy(req, { get(t: any, p) {
            if (p === 'headers') return { get: (n: string) => n.toLowerCase() === 'content-length' ? len : t.headers.get(n) };
            const v = t[p]; return typeof v === 'function' ? v.bind(t) : v;
        } });
        return worker.fetch(seen as Request, env);
    }) as typeof fetch;
    return { env, client: new CloudSyncClient('https://w.test', devKey, f) };
}
const bytes = (s: string) => new TextEncoder().encode(s);

describe('sha256', () => {
    it('the plain-JS fallback matches crypto for empty, short, block-edge and long input', async () => {
        for (const n of [0, 1, 55, 56, 63, 64, 65, 1000]) {
            const d = new Uint8Array(n).map((_, i) => (i * 7 + 3) & 255);
            expect(sha256Js(d)).toBe(createHash('sha256').update(d).digest('hex'));
        }
        expect(await sha256Hex(bytes('abc'))).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    });
    it('cloudSlug is ASCII and never empty', () => {
        expect(cloudSlug('Älä Päätä! 2')).toBe('ala-paata-2');
        expect(cloudSlug('日本語')).toBe('project');
    });
});

describe('/sync on the Worker', () => {
    it('answers 503 when no bucket is bound, and 401 for a wrong key', async () => {
        const f = (async (url: any, init: any) => worker.fetch(new Request(String(url), init), { FG_DEV_KEY: 'pw' })) as typeof fetch;
        await expect(new CloudSyncClient('https://w.test', 'pw', f).projects()).rejects.toMatchObject({ status: 503 });
        await expect(setup().client.projects()).resolves.toEqual([]);
        await expect(setup().env && new CloudSyncClient('https://w.test', 'wrong', (async (u: any, i: any) => worker.fetch(new Request(String(u), i), { FG_DEV_KEY: 'pw', FG_SYNC: new FakeR2() })) as typeof fetch).projects()).rejects.toMatchObject({ status: 401 });
    });
    it('counts failed tokens against the rate limit, and not the calls of a good one', async () => {
        const limit = vi.fn(async () => ({ success: false }));
        const env: any = { FG_DEV_KEY: 'pw', FG_SYNC: new FakeR2(), FG_RATE_LIMITER: { limit } };
        const get = (headers: Record<string, string>) => worker.fetch(new Request('https://w.test/sync/projects', { headers }), env);
        expect((await get({ 'X-FG-Sync-Token': '1.bad' })).status).toBe(429);
        expect(limit).toHaveBeenCalledTimes(1);
        limit.mockClear();
        const auth: any = await (await worker.fetch(new Request('https://w.test/sync/auth', { method: 'POST', headers: { 'X-FG-Dev-Key': 'pw' } }), { ...env, FG_RATE_LIMITER: undefined })).json();
        expect((await get({ 'X-FG-Sync-Token': auth.token })).status).toBe(200);
        expect(limit).not.toHaveBeenCalled();
    });
    it('parallel calls share one token exchange, and a failed exchange is tried again (X002)', async () => {
        const { client } = setup(), f = (client as any).doFetch;
        let auths = 0;
        (client as any).doFetch = (async (u: any, i: any) => { if (String(u).endsWith('/sync/auth')) auths++; return f(u, i); }) as typeof fetch;
        await Promise.all([1, 2, 3, 4].map(n => client.putBlob('proj', 'a'.repeat(63) + n, bytes('x')).catch(() => {})));   // the hash is wrong: 400 after the token worked
        expect(auths).toBe(1);
        const bad = new CloudSyncClient('https://w.test', 'wrong', (client as any).doFetch);
        await Promise.all([bad.projects().catch(() => {}), bad.projects().catch(() => {})]);
        const after = auths; (bad as any).devKey = 'pw';
        await expect(bad.projects()).resolves.toEqual([]);   // the failure did not stay as the shared promise
        expect(auths).toBeGreaterThan(after);
    });
    it('stores blobs by hash, refuses a wrong hash, and swaps the manifest with a compare-and-swap', async () => {
        const { client } = setup();
        const data = bytes('hello'), h = await sha256Hex(data);
        await client.putBlob('proj', h, data);
        expect(new TextDecoder().decode(await client.getBlob('proj', h))).toBe('hello');
        await expect(client.putBlob('proj', 'a'.repeat(64), data)).rejects.toMatchObject({ status: 400 });
        const empty = await client.getManifest('proj');
        expect(empty).toEqual({ etag: null, manifest: { files: {} } });
        const e1 = await client.putManifest('proj', { files: { 'a.txt': { h, s: 5 } } }, null);
        await expect(client.putManifest('proj', { files: {} }, null)).rejects.toMatchObject({ status: 412 });   // someone pushed first
        const e2 = await client.putManifest('proj', { files: { 'a.txt': { h, s: 5 }, 'b.txt': { h, s: 5 } } }, e1);
        expect(e2).not.toBe(e1);
        await expect(client.putManifest('proj', { files: {} }, e1)).rejects.toMatchObject({ status: 412 });     // stale base
        expect(Object.keys((await client.getManifest('proj')).manifest.files)).toEqual(['a.txt', 'b.txt']);
        expect(await client.projects()).toEqual(['proj']);
    });
    it('refuses a manifest that lists a path under the reserved local/ namespace (codex R793)', async () => {
        const { client } = setup();
        const data = bytes('x'), h = await sha256Hex(data);
        await client.putBlob('lp', h, data);
        await client.putManifest('lp', { files: { 'local/src/config.json': { h, s: 1 } } }, null);
        await expect(client.getManifest('lp')).rejects.toMatchObject({ status: 422 });
    });
    it('the worker refuses to store a manifest entry whose size is not a count (R96-1)', async () => {
        const { client } = setup();
        const data = bytes('x'), h = await sha256Hex(data);
        await client.putBlob('sz2', h, data);
        for (const s of [-5, '12', null, undefined]) await expect(client.putManifest('sz2', { files: { 'a.txt': { h, s } } } as any, null)).rejects.toMatchObject({ status: 400 });
        await client.putManifest('sz2', { files: { 'a.txt': { h, s: 1 } } }, null);
    });
    it('refuses a manifest entry whose size is negative or not a number (codex R818)', async () => {
        const { client, env } = setup();
        const data = bytes('x'), h = await sha256Hex(data);
        await client.putBlob('sz', h, data);
        await client.putManifest('sz', { files: { 'a.txt': { h, s: 1 } } }, null);
        // Stored by an older worker, which did not check sizes: the client still refuses it.
        const stored = (env.FG_SYNC as any).objs; const key = [...stored.keys()].find((k: string) => k.endsWith('/manifest.json'))!;
        stored.set(key, { ...stored.get(key), data: bytes(JSON.stringify({ files: { 'a.txt': { h, s: -5 } } })) });
        await expect(client.getManifest('sz')).rejects.toMatchObject({ status: 422 });
    });
    it('does not accept a download that is damaged or larger than its limit (night exploration D027, D030)', async () => {
        const { client, env } = setup();
        const data = bytes('hello world'), h = await sha256Hex(data);
        await client.putBlob('p', h, data);
        expect((await client.getBlob('p', h, 1000)).length).toBe(11);
        await expect(client.getBlob('p', h, 5)).rejects.toMatchObject({ status: 413 });          // counted on the bytes, whatever the manifest said
        const stored = (env.FG_SYNC as any).objs; const key = [...stored.keys()].find((k: string) => k.endsWith('/b/' + h))!;
        stored.set(key, { ...stored.get(key), data: bytes('HELLO WORLD') });                       // the stored copy is damaged
        await expect(client.getBlob('p', h)).rejects.toMatchObject({ status: 502 });
    });
    it('rejects bad project names and manifests without hashes; a sweep drops old unused blobs; remove clears the project', async () => {
        const { client, env } = setup();
        await expect(client.getManifest('..')).rejects.toBeInstanceOf(CloudError);
        await expect(client.putManifest('p', { files: { 'a': { h: 'zz', s: 1 } } }, null)).rejects.toMatchObject({ status: 400 });
        const keep = bytes('keep'), drop = bytes('drop');
        const hk = await sha256Hex(keep), hd = await sha256Hex(drop);
        await client.putBlob('p', hk, keep); await client.putBlob('p', hd, drop);
        await client.putManifest('p', { files: { k: { h: hk, s: 4 } } }, null);
        expect(await client.sweep('p')).toBe(0);                       // just uploaded: may belong to a push that is still running
        env.FG_SYNC.age();
        expect(await client.sweep('p')).toBe(1);
        await expect(client.getBlob('p', hd)).rejects.toMatchObject({ status: 404 });
        expect((await client.getBlob('p', hk)).length).toBe(4);
        expect(await client.remove('p')).toBeGreaterThan(0);
        expect(await client.projects()).toEqual([]);
    });
    it('keeps a re-uploaded old blob when another device sweeps before the manifest arrives', async () => {
        const { client, env } = setup();
        const data = bytes('back again'), h = await sha256Hex(data);
        await client.putBlob('p', h, data);                            // left behind by an earlier push: no manifest names it
        env.FG_SYNC.age();
        await client.putBlob('p', h, data);                            // this push uploads it again...
        expect(await client.sweep('p')).toBe(0);                       // ...another device sweeps...
        await client.putManifest('p', { files: { a: { h, s: data.length } } }, null);
        expect((await client.getBlob('p', h)).length).toBe(data.length);
    });
});

describe('manifest paths', () => {
    const H = 'a'.repeat(64);
    it('isSafeSyncPath accepts project paths and refuses anything that climbs, roots or hides a control character', () => {
        for (const ok of ['a.txt', 'src/app.js', 'local/src/a b.js', 'dir/.hidden', '.gitignore', 'a/.github/workflows/x.yml', 'ünï/ç.md']) expect(isSafeSyncPath(ok), ok).toBe(true);
        for (const bad of ['__proto__', 'constructor', '', '..', '../x', 'a/../../x', 'local/../../etc/passwd', './a', 'a/./b', 'a//b', '/abs', 'C:/x', 'C:\\x', 'a\\b', 'a/\u0000b', 'a/', '.git/hooks/pre-commit', 'sub/.GIT/config', 'x'.repeat(1025), 5, null]) expect(isSafeSyncPath(bad as any), String(bad)).toBe(false);
    });
    it('the Worker refuses a manifest with such a key, and the client refuses to pull one', async () => {
        const { client, env } = setup();
        await expect(client.putManifest('p', { files: { 'local/../../x': { h: H, s: 1 } } }, null)).rejects.toMatchObject({ status: 400 });
        await expect(client.putManifest('p', { files: { '/etc/passwd': { h: H, s: 1 } } }, null)).rejects.toMatchObject({ status: 400 });
        await client.putManifest('p', { files: { 'ok/a.txt': { h: H, s: 1 } } }, null);
        expect((await client.getManifest('p')).manifest.files['ok/a.txt'].h).toBe(H);
        // a manifest that got into the bucket some other way (an older Worker, a direct write)
        const key = [...(env.FG_SYNC as any).objs.keys()].find((k: string) => k.endsWith('manifest.json'))!;
        await (env.FG_SYNC as any).put(key, JSON.stringify({ files: { 'local/../../x': { h: H, s: 1 } } }));
        await expect(client.getManifest('p')).rejects.toMatchObject({ status: 422 });
    });
});

describe('pool', () => {
    it('limits concurrency and stops at the first failure', async () => {
        let live = 0, max = 0;
        await pool([1, 2, 3, 4, 5, 6], 2, async () => { live++; max = Math.max(max, live); await new Promise(r => setTimeout(r, 5)); live--; });
        expect(max).toBe(2);
        await expect(pool([1, 2, 3], 1, async (x) => { if (x === 2) throw new Error('boom'); })).rejects.toThrow('boom');
        // Two in flight that both fail: the one that failed first is thrown (R96-4).
        await expect(pool([1, 2], 2, async (x) => { await new Promise(r => setTimeout(r, x === 1 ? 5 : 30)); throw new Error('fail' + x); })).rejects.toThrow('fail1');
    });
});

// codex R324: the cloud project is named by the slug of the project name; a second local project whose name reduces to the same slug must
// not sync into the first one's cloud project (and read its base) without being asked.
describe('cloud sync dialog', () => {
    // Keep both writes the cloud version of a conflicting file as "x (cloud).txt": that name must not be one a cloud-only file is written to in the same sync.
    it('keep both does not take the name of another incoming file', async () => {
        const W = window as any, { client } = setup(), f = (client as any).doFetch;
        const saved = { fetch: W.fetch, alert: W.alert };
        const put = async (t: string) => { const b = bytes(t), h = await sha256Hex(b); await client.putBlob('keepboth', h, b); return { h, s: b.length, m: 1 }; };
        try {
            W.fetch = f; W.alert = vi.fn();
            localStorage.setItem('fg_privacy_level', 'routed'); localStorage.setItem('fg_search_proxy', 'https://w.test'); localStorage.setItem('fg_dev_key', 'pw');
            localStorage.setItem('fg_project_name', 'keepboth');
            const cloudA = await put('cloud version'), cloudB = await put('second incoming file');
            await client.putManifest('keepboth', { files: { 'overlap.txt': cloudA, 'overlap (cloud).txt': cloudB } }, null);
            await W.agentWriteFile('overlap.txt', 'workspace version');
            localStorage.setItem('fg_cloudsync_base:keepboth', JSON.stringify({ etag: null, files: { 'overlap.txt': await sha256Hex(bytes('old version')) }, name: 'keepboth' }));
            await W.openCloudSyncDialog();
            (document.querySelector('#fg-localsync-overlay .fg-modal-btn-ok') as HTMLElement).click();
            for (let i = 0; i < 100 && document.getElementById('fg-localsync-overlay'); i++) await new Promise(r => setTimeout(r, 20));
            expect(await W.agentReadFile('overlap (cloud).txt')).toBe('second incoming file');
            const copies = (await W.agentListFiles()).map((x: any) => x.name).filter((n: string) => /^overlap \(cloud/.test(n));
            expect(copies.length).toBe(2);
            expect(await W.agentReadFile(copies.find((n: string) => n !== 'overlap (cloud).txt'))).toBe('cloud version');
        } finally { W.fetch = saved.fetch; W.alert = saved.alert; for (const k of ['fg_privacy_level', 'fg_search_proxy', 'fg_dev_key', 'fg_project_name', 'fg_cloudsync_base:keepboth']) localStorage.removeItem(k); }
    });
    it('asks before syncing a project into a cloud project last synced from another project with the same slug', async () => {
        const W = window as any, { client } = setup(), f = (client as any).doFetch;
        await client.putManifest('release-1-0', { files: {} }, null).catch(() => {});
        const saved = { fetch: W.fetch, confirm: W.confirm, alert: W.alert };
        try {
            W.fetch = f;
            localStorage.setItem('fg_privacy_level', 'routed'); localStorage.setItem('fg_search_proxy', 'https://w.test'); localStorage.setItem('fg_dev_key', 'pw');
            localStorage.setItem('fg_cloudsync_base:release-1-0', JSON.stringify({ etag: null, files: { 'a.txt': 'h' }, name: 'Release 1.0' }));
            W.alert = vi.fn();
            W.confirm = vi.fn(() => false);
            localStorage.setItem('fg_project_name', 'Release 1-0');
            await W.openCloudSyncDialog();
            expect(W.confirm).toHaveBeenCalledWith(expect.stringMatching(/last synced from the project “Release 1\.0”, not “Release 1-0”/));
            expect(JSON.parse(localStorage.getItem('fg_cloudsync_base:release-1-0')!).name).toBe('Release 1.0');   // declined: nothing changed
            W.confirm = vi.fn(() => false);
            localStorage.setItem('fg_project_name', 'Release 1.0');
            await W.openCloudSyncDialog();
            expect(W.confirm).not.toHaveBeenCalledWith(expect.stringMatching(/last synced from/));
        } finally { W.fetch = saved.fetch; W.confirm = saved.confirm; W.alert = saved.alert; for (const k of ['fg_privacy_level', 'fg_search_proxy', 'fg_dev_key', 'fg_project_name', 'fg_cloudsync_base:release-1-0']) localStorage.removeItem(k); }
    });
});
