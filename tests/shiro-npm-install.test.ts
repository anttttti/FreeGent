// codex R274/R275/R277/R278: npm install said "installed successfully" after failures and wrote package.json first, extracted two versions of
// one package into one directory, and left no command (FWFileSystem has no symlinks); npx ran the guessed name, not the package's bin.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const files = vi.hoisted(() => new Map<string, { content: string; encoding: string | null }>());
vi.mock('../workspace', () => ({
    agentWriteFile:    async (name: string, content: string, encoding: string | null = null) => { files.set(name, { content, encoding }); },
    agentDeleteFile:   async (name: string) => { files.delete(name); },
    agentListFiles:    async () => [...files.keys()].map(name => ({ name })),
    readWorkspaceFile: async (name: string) => files.has(name) ? { name, ...files.get(name)! } : null,
}));
// jsdom cannot gunzip: the tarball's members are written as they would be.
const tarballs = vi.hoisted(() => new Map<string, Record<string, string>>());
vi.mock('../shiro/utils/tar-utils', () => ({
    extractTarGzToFS: async (data: Uint8Array, baseDir: string, fs: any) => {
        for (const [p, c] of Object.entries(tarballs.get(new TextDecoder().decode(data)) ?? {})) await fs.writeFile(`${baseDir}/${p}`, new TextEncoder().encode(c));
    },
}));
import { getShell } from '../shiro/shell-singleton';

const W = globalThis as any;
const registry: Record<string, any> = {};
const pkgMeta = (name: string, versions: Record<string, { deps?: Record<string, string>; bin?: any; script?: string }>) => {
    registry[name] = { name, 'dist-tags': { latest: Object.keys(versions).at(-1) }, versions: Object.fromEntries(Object.entries(versions).map(([v, o]) => {
        const url = `https://registry.test/${name}-${v}.tgz`;
        tarballs.set(url, { 'package.json': JSON.stringify({ name, version: v, bin: o.bin }), ...(o.script ? { 'cli.js': o.script } : {}) });
        return [v, { name, version: v, dependencies: o.deps ?? {}, dist: { tarball: url } }];
    })) };
};
let sh: any;
const run = async (cmd: string) => { const r = await sh.exec(cmd); return { out: r.stdout.replace(/\r\n/g, '\n'), err: r.stderr.replace(/\r\n/g, '\n'), code: r.exitCode ?? 0 }; };
beforeAll(async () => {
    sh = await getShell();
    W.fetch = vi.fn(async (url: string) => {
        const u = String(url);
        if (u.endsWith('.tgz')) { await W.__onTgz?.(u); return new Response(u, { status: 200 }); }
        const name = decodeURIComponent(u.replace(/^.*registry\.npmjs\.org\//, ''));
        return registry[name] ? new Response(JSON.stringify(registry[name]), { status: 200 }) : new Response('not found', { status: 404, statusText: 'Not Found' });
    });
});
beforeEach(() => { for (const k of [...files.keys()]) if (k.startsWith('node_modules') || k === 'package.json') files.delete(k); files.set('package.json', { content: '{"name":"t","version":"1.0.0"}', encoding: null }); });

describe('npm install', () => {
    it('a package that cannot be found fails the install and stays out of package.json (R274)', async () => {
        const r = await run('npm install no-such-pkg-r274');
        expect(r.code).toBe(1);
        expect(r.err).toMatch(/install is incomplete/);
        expect(files.get('package.json')!.content).not.toContain('no-such-pkg-r274');
    });
    it('an archive that does not match the checksum the registry lists is not extracted; one that matches is (pm examination 183)', async () => {
        // One package per case: the command keeps a package's metadata for an hour.
        const listed = (name: string, set: (dist: any, bytes: Uint8Array) => Promise<void> | void) => {
            pkgMeta(name, { '1.0.0': {} });
            const dist = registry[name].versions['1.0.0'].dist;
            return Promise.resolve(set(dist, new TextEncoder().encode(dist.tarball)));   // the mock serves the URL as the archive
        };
        const b64 = (d: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(d)));
        const installed = (name: string) => [...files.keys()].some(k => k.startsWith(`node_modules/${name}`));
        await listed('sum-bad-sri-pm183', d => { d.integrity = 'sha512-' + b64(new Uint8Array(64).buffer); });
        await listed('sum-bad-sha1-pm183', d => { d.shasum = '0'.repeat(40); });
        await listed('sum-good-pm183', async (d, bytes) => { d.integrity = 'sha512-' + b64(await crypto.subtle.digest('SHA-512', bytes)); });
        for (const name of ['sum-bad-sri-pm183', 'sum-bad-sha1-pm183']) {
            const r = await run(`npm install ${name}`);
            expect(r.code).toBe(1); expect(r.err).toMatch(/does not match the checksum/); expect(installed(name)).toBe(false);
        }
        const r = await run('npm install sum-good-pm183');
        expect(r.err).toBe(''); expect(r.code).toBe(0); expect(installed('sum-good-pm183')).toBe(true);
    });
    it('without SubtleCrypto the archive cannot be checked, so it is not extracted', async () => {
        await Promise.resolve(pkgMeta('no-subtle-pm183', { '1.0.0': {} }));
        const subtle = Object.getOwnPropertyDescriptor(globalThis.crypto, 'subtle');
        Object.defineProperty(globalThis.crypto, 'subtle', { value: undefined, configurable: true });
        try {
            const r = await run('npm install no-subtle-pm183');
            expect(r.code).toBe(1); expect(r.err).toMatch(/cannot be verified/);
            expect([...files.keys()].some(k => k.startsWith('node_modules/no-subtle-pm183'))).toBe(false);
        } finally { if (subtle) Object.defineProperty(globalThis.crypto, 'subtle', subtle); else delete (globalThis.crypto as any).subtle; }
    });
    it('two versions of one package are refused, nothing installed (R275)', async () => {
        pkgMeta('c-r275', { '1.0.0': {}, '2.0.0': {} });
        pkgMeta('a-r275', { '1.0.0': { deps: { 'c-r275': '1.0.0' } } });
        pkgMeta('b-r275', { '1.0.0': { deps: { 'c-r275': '2.0.0' } } });
        const r = await run('npm install a-r275 b-r275');
        expect(r.code).toBe(1);
        expect(r.err).toMatch(/more than one version of c-r275 \(1\.0\.0, 2\.0\.0\)/);
        expect([...files.keys()].some(k => k.startsWith('node_modules/c-r275'))).toBe(false);
    });
    it('a package\'s bin becomes a runnable command, and npx runs the declared name (R277/R278)', async () => {
        pkgMeta('foo-cli-r277', { '1.0.0': { bin: { foo: './cli.js' }, script: "console.log('foo ran', process.argv.slice(2).join(' '))" } });
        const r = await run('npm install foo-cli-r277');
        expect(r.code).toBe(0);
        expect(files.get('node_modules/.bin/foo')?.content).toMatch(/node_modules\/foo-cli-r277\/cli\.js$/);
        expect(files.get('package.json')!.content).toContain('foo-cli-r277');
        const x = await run('npx foo-cli-r277 hello');
        expect(x.out).toContain('foo ran hello');
    });
    it('a global install writes the stub with the global package directory, not ./node_modules (codex R100-05)', async () => {
        pkgMeta('glob-cli-r100', { '1.0.0': { bin: { globcli: './cli.js' }, script: "console.log('g')" } });
        const r = await run('npm install -g glob-cli-r100');
        expect(r.code).toBe(0);
        const stub = await run('cat /usr/local/bin/globcli');
        expect(stub.out.trim()).toMatch(/\/usr\/local\/lib\/node_modules\/glob-cli-r100\/cli\.js$/);
    });
    it('npx with an explicit version does not run another installed version (R276)', async () => {
        pkgMeta('ver-r276', { '1.0.0': { bin: { ver: './cli.js' }, script: "console.log('v1')" }, '2.0.0': { bin: { ver: './cli.js' }, script: "console.log('v2')" } });
        await run('npm install ver-r276@1.0.0');
        expect((await run('npx ver-r276')).out).toContain('v1');
        expect((await run('npx ver-r276@2.0.0')).out).toContain('v2');
    });
    it('a manifest edited during the downloads keeps its edit, and this install adds only its own entry (09a4170#1)', async () => {
        pkgMeta('slow-r1', { '1.0.0': { script: "console.log(1)" } });
        files.set('package.json', { content: JSON.stringify({ name: 'p', dependencies: {} }), encoding: null });
        W.__onTgz = async () => { files.set('package.json', { content: JSON.stringify({ name: 'p', dependencies: { other: '1.0.0' } }), encoding: null }); };
        const r = await run('npm install slow-r1'); W.__onTgz = undefined;
        expect(r.code).toBe(0);
        const m = JSON.parse(files.get('package.json')!.content);
        expect(m.dependencies.other).toBe('1.0.0'); expect(m.dependencies['slow-r1']).toBeTruthy();
    });
    it('a bin stub naming a .cjs script runs it (09a4170#8)', async () => {
        files.set('node_modules/x-r8/run.cjs', { content: "console.log('cjs ran')", encoding: null });
        files.set('node_modules/.bin/x8', { content: '/workspace/node_modules/x-r8/run.cjs', encoding: null });
        expect((await run('node_modules/.bin/x8')).out).toContain('cjs ran');
    });
    it('npx pkg@latest does not reuse an installed copy (09a4170#3)', async () => {
        pkgMeta('tag-r3', { '1.0.0': { bin: { tag: './cli.js' }, script: "console.log('t1')" } });
        await run('npm install tag-r3@1.0.0');
        pkgMeta('tag-r3', { '1.0.0': { bin: { tag: './cli.js' }, script: "console.log('t1')" }, '2.0.0': { bin: { tag: './cli.js' }, script: "console.log('t2')" } });
        expect((await run('npx tag-r3@latest')).out).toContain('Resolved');   // asked the registry (its answer is cached in this test)
    });
});
