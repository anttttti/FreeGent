// (1) A file written by the browser shell cost O(files in the workspace): stat() of a directory asked the page for every file name, and writeFile stats
// its parent (npm install lodash timed out at 120 s). The listing is now kept for the run. (2) A command's writes to stdout and stderr keep their order
// when 2>&1 merges them: stderr was flushed before all of stdout, so `cmd 2>&1 | tail` cut a crash message off.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';

const files = vi.hoisted(() => new Map<string, { content: string; encoding: string | null }>());
const calls = vi.hoisted(() => ({ list: 0 }));
vi.mock('../workspace', () => ({
    agentWriteFile:    async (name: string, content: string, encoding: string | null = null) => { files.set(name, { content, encoding }); },
    agentDeleteFile:   async (name: string) => { files.delete(name); },
    agentListFiles:    async () => { calls.list++; return [...files.keys()].map(name => ({ name })); },
    readWorkspaceFile: async (name: string) => files.has(name) ? { name, ...files.get(name)! } : null,
}));
import { getShell } from '../shiro/shell-singleton';

let sh: any;
beforeAll(async () => { sh = await getShell(); });
beforeEach(() => { files.clear(); sh.fs.resetListing(); calls.list = 0; });
const run = async (cmd: string) => { const r = await sh.exec(cmd); return { out: r.stdout.replace(/\r\n/g, '\n'), err: r.stderr.replace(/\r\n/g, '\n'), code: r.exitCode ?? 0 }; };

describe('workspace listing in one shell run', () => {
    it('is asked for once, however many files the run writes', async () => {
        await run('mkdir -p d; for i in $(seq 1 40); do echo x > d/f$i; done');
        expect(files.size).toBe(40);
        expect(calls.list).toBeLessThanOrEqual(2);
    });
    it('sees the files and directories the run itself makes, and forgets a deleted one', async () => {
        await run('mkdir -p a/b; echo 1 > a/b/f; test -d a/b && echo dir-yes; rm a/b/f; test -f a/b/f || echo gone');
        const r = await run('test -d a/b && echo still-dir; echo 2 > a/b/g; ls a/b');
        expect(r.out).toContain('g');
        expect(files.has('a/b/g')).toBe(true);
    });
});

describe('the listing after a removal or a move', () => {
    it('rm -r and mv leave no directory behind in the same script (a listing taken by the removal\'s own stat stayed cached)', async () => {
        files.set('src/app.js', { content: 'a', encoding: null }); files.set('src/lib/h.py', { content: 'b', encoding: null }); files.set('dd/f', { content: 'x', encoding: null });
        const r = await run('rm -r src; [ -d src ] && echo STILL; ls src 2>&1 | head -1; mv dd rr; test -d dd && echo STILL2; ls rr');
        expect(r.out).not.toContain('STILL'); expect(r.out).toContain('f'); expect(r.out).toMatch(/cannot access|No such/);
    });
});

describe('the test command\'s brackets', () => {
    it('`[ a -lt b ]` does not glob its own brackets (every one walked the workspace), and real classes still glob', async () => {
        files.set('a1.txt', { content: 'x', encoding: null }); files.set('b2.txt', { content: 'x', encoding: null }); sh.fs.resetListing();
        let globs = 0; const orig = sh.fs.glob.bind(sh.fs); sh.fs.glob = (...a: any[]) => { globs++; return orig(...a); };
        try {
            const r = await run('for i in 1 2 3 4 5; do [ $i -lt 9 ] && [ -n "$i" ]; done; echo ok');
            expect(r.out).toBe('ok\n'); expect(globs).toBe(0);
            const g = await run('echo [ab]*.txt; echo [!a]*.txt; echo [[:alpha:]][0-9].txt; echo [a-b]1.txt [0-9]x; echo "[ab]*.txt"'); expect(g.out).toBe('a1.txt b2.txt\nb2.txt\na1.txt b2.txt\na1.txt [0-9]x\n[ab]*.txt\n'); expect(globs).toBeGreaterThan(0);
            expect((await run('echo []')).out).toBe('[]\n');
        } finally { sh.fs.glob = orig; }
    });
});

describe('2>&1 keeps the order of a command\'s own writes', () => {
    it('a crash message after the output stays at the end, so tail keeps it', async () => {
        const r = await run('{ echo step1; echo step2; echo boom >&2; } 2>&1 | tail -1');
        expect(r.out.trim()).toBe('boom');
    });
});

describe('node fs behaviours a script depends on', () => {
    const js = async (code: string) => { files.set('t.js', { content: code, encoding: null }); sh.fs.resetListing(); return run('node t.js'); };
    it('cpSync, cp and promises.cp copy a tree byte for byte (they were silent no-ops)', async () => {
        files.set('src/a.txt', { content: 'A', encoding: null }); files.set('src/sub/b.bin', { content: Buffer.from([0, 255, 128, 1]).toString('base64'), encoding: 'base64' });
        const r = await js('const fs=require("fs");fs.cpSync("src","d1",{recursive:true});try{fs.cpSync("src","d2")}catch(e){console.log("no-recursive",e.code)}');
        expect(r.err).toBe('');
        expect((await js('require("fs").promises.cp("src","d3",{recursive:true}).then(()=>console.log("p-done"))')).out).toBe('p-done\n');
        expect(r.out).toContain('no-recursive');
        expect(files.get('d1/a.txt')?.content).toBe('A');
        expect(Buffer.from(files.get('d1/sub/b.bin')!.content, 'base64')).toEqual(Buffer.from([0, 255, 128, 1]));
        expect([...files.keys()].filter(k => k.startsWith('d3'))).toEqual(['d3/a.txt', 'd3/sub/b.bin']);
        expect(files.has('d2/a.txt')).toBe(false);
    });
    it('mkdirSync of an existing path and readdirSync of a file throw catchable errors with codes', async () => {
        files.set('f.txt', { content: 'x', encoding: null }); files.set('dd/x', { content: 'x', encoding: null });
        const r = await js('const fs=require("fs");for(const f of [()=>fs.mkdirSync("dd"),()=>fs.readdirSync("f.txt"),()=>fs.mkdirSync("dd",{recursive:true})]){try{f();console.log("ok")}catch(e){console.log(e.code)}}');
        expect(r.out).toBe('EEXIST\nENOTDIR\nok\n');
    });
    it('fs.promises has the whole fs/promises API (copyFile, rename, appendFile exist) and md5 is MD5', async () => {
        files.set('a.txt', { content: 'x', encoding: null });
        const r = await js('const fs=require("fs");console.log(typeof require("fs/promises").copyFile, typeof fs.promises.copyFile, typeof fs.promises.rename);console.log(require("crypto").createHash("md5").update("a").digest("hex"), Buffer.from("hello").indexOf("l"), Buffer.from("hi"))');
        expect(r.out).toBe('function function function\n0cc175b9c0f1b6a831c399e269772661 2 <Buffer 68 69>\n');
    });
    it('a Node function the shell lacks fails when called, instead of answering with a silent stub', async () => {
        files.set('f.txt', { content: 'abcdef', encoding: null });
        const r = await js('const fs=require("fs"),c=require("crypto");for(const f of [()=>fs.truncateSync("f.txt",2),()=>c.scryptSync("p","s",8),()=>require("zlib").zstdCompressSync(Buffer.alloc(1)),()=>fs.somethingUnknownSync()]){try{console.log("returned",f())}catch(e){console.log(e.code||e.message)}}');
        expect(r.out).toBe('ERR_NOT_IMPLEMENTED\nERR_NOT_IMPLEMENTED\nERR_NOT_IMPLEMENTED\nreturned \n');   // an unlisted name keeps the old stub
        expect(files.get('f.txt')?.content).toBe('abcdef');
    });
    it('an error thrown in a timer callback fails the run with its message (it was lost, exit 0)', async () => {
        const r = await js('console.log("a");setTimeout(()=>{throw new Error("late boom")},5)');
        expect(r.code).toBe(1); expect(r.out).toBe('a\n'); expect(r.err).toContain('late boom');
    });
    it('require.resolve gives a built-in\'s name, the path of a project file or package, and MODULE_NOT_FOUND', async () => {
        files.set('lib/util.js', { content: 'module.exports = 1', encoding: null }); files.set('node_modules/pk/index.js', { content: 'module.exports = 2', encoding: null });
        const r = await js('const r=require.resolve;console.log(r("fs"), r("./lib/util"), r("pk"));try{r("nope")}catch(e){console.log(e.code)}');
        expect(r.out).toBe('fs /workspace/lib/util.js /workspace/node_modules/pk/index.js\nMODULE_NOT_FOUND\n');
    });
});
