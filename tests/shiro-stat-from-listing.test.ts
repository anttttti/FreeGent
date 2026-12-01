// stat() of a workspace file read the whole record for its size (ls -l, find, du and grep -r each did it for every entry). The run's listing already carries size and time,
// so it is used when it has them; a record the listing flags as legacy (its size is a character count), or one without size or time, is still read.
import { describe, it, expect, vi, beforeAll } from 'vitest';

const recs = vi.hoisted(() => ({ reads: [] as string[] }));
vi.mock('../workspace', () => ({
    agentWriteFile: async () => {}, agentDeleteFile: async () => {},
    agentListFiles: async () => [
        { name: 'new.txt', size: 13, lastModified: 1000 },                       // 'héllo wörld': 13 bytes, 11 characters
        { name: 'old.txt', size: 11, lastModified: 2000, legacy: true },         // a character count, not bytes
        { name: 'bare.txt' },                                                    // an adapter that lists names only
    ],
    readWorkspaceFile: async (name: string) => { recs.reads.push(name); return { name, content: 'héllo wörld', encoding: null }; },
}));
import { getShell } from '../shiro/shell-singleton';

let sh: any;
beforeAll(async () => { sh = await getShell(); });

describe('stat from the listing', () => {
    it('answers size and mtime from the listing without reading the record, and reads the ones it cannot trust', async () => {
        sh.fs.resetListing(); recs.reads = [];
        const a = await sh.fs.stat('/workspace/new.txt');
        expect(a.size).toBe(13); expect(recs.reads).toEqual([]);
        const b = await sh.fs.stat('/workspace/old.txt'); expect(b.size).toBe(13); expect(recs.reads).toEqual(['old.txt']);   // read: the real byte length
        const c = await sh.fs.stat('/workspace/bare.txt'); expect(c.size).toBe(13); expect(recs.reads).toEqual(['old.txt', 'bare.txt']);
    });
    it('a read of a file is one record read (it was a stat, which read the record, and then the read)', async () => {
        sh.fs.resetListing(); recs.reads = [];
        expect(await sh.fs.readFile('/workspace/new.txt', 'utf8')).toBe('héllo wörld');
        expect(recs.reads).toEqual(['new.txt']);
    });
});
