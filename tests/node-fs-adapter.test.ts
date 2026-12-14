import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { NodeFsAdapter } from '../node-fs-adapter.js';

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'fg-nfa-'));
    for (const d of ['src/deep/er/est/x', 'node_modules/pkg', '.hidden']) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, 'a.txt'), 'hello');
    writeFileSync(join(root, 'src/b.ts'), 'export {}');
    writeFileSync(join(root, 'src/deep/er/est/x/too-deep.txt'), 'x');
    writeFileSync(join(root, 'node_modules/pkg/i.js'), 'x');
    writeFileSync(join(root, '.hidden/h.txt'), 'x');
    writeFileSync(join(root, 'bin.dat'), Buffer.from([1, 2, 0, 3]));
    writeFileSync(join(root, 'doc.pdf'), Buffer.concat([Buffer.from('%PDF-1.4'), Buffer.from([0])]));
    return new NodeFsAdapter(root);
}
const names = (l: any[]) => l.map(f => f.name).sort();

describe('NodeFsAdapter listing (shared walker)', () => {
    it('agentListFiles skips noise and dot dirs and reports size/mtime', async () => {
        const l = await fixture().agentListFiles();
        expect(names(l)).toEqual(['a.txt', 'bin.dat', 'doc.pdf', 'src/b.ts', 'src/deep/er/est/x/too-deep.txt']);
        const a = l.find(f => f.name === 'a.txt')!;
        expect(a.size).toBe(5);
        expect(a.lastModified).toBeGreaterThan(0);
    });
    it('agentListFilesNoStat caps the depth and has no stat fields', async () => {
        const l = await fixture().agentListFilesNoStat(2);
        expect(names(l)).toEqual(['a.txt', 'bin.dat', 'doc.pdf', 'src/b.ts']);
        expect(l[0]).toEqual({ name: l[0].name });
    });
    it('agentListFilesInDir lists one subtree without the noise filter', async () => {
        expect(names(await fixture().agentListFilesInDir('node_modules'))).toEqual(['pkg/i.js']);
    });
});

describe('NodeFsAdapter agentListFilesInDir paths', () => {
    it('refuses an absolute path outside the workspace and reads local/ as the workspace', async () => {
        const fs = fixture();
        await expect(fs.agentListFilesInDir('/etc')).rejects.toThrow(/absolute container path/);
        expect(names(await fs.agentListFilesInDir('local/node_modules'))).toEqual(['pkg/i.js']);
    });
});

describe('NodeFsAdapter agentReadFile', () => {
    it('reads text, and gives a typed hint for binary files', async () => {
        const fs = fixture();
        expect(await fs.agentReadFile('a.txt')).toBe('hello');
        await expect(fs.agentReadFile('bin.dat')).rejects.toThrow(/Binary file.*file "bin.dat"/);
        await expect(fs.agentReadFile('doc.pdf')).rejects.toThrow(/pdftotext "doc.pdf"/);
        await expect(fs.agentReadFile('missing.txt')).rejects.toThrow(/File not found: missing.txt/);
    });
});

describe('NodeFsAdapter listing with a sidecar', () => {
    it('refuses a directory outside the workspace, as without one', async () => {
        const a = new NodeFsAdapter(mkdtempSync(join(tmpdir(), 'fg-ws-')), { sidecarRoot: mkdtempSync(join(tmpdir(), 'fg-side-')), sidecarPrefixes: ['memory/'] });
        await expect(a.agentListFilesInDir('../..')).rejects.toThrow(/escapes/);
        await expect(a.agentListFilesInDir('/etc')).rejects.toThrow(/absolute/);
    });
});

describe('NodeFsAdapter and symbolic links that leave the workspace (security review 2026-12-05 H-3)', () => {
    it('writes and deletes through such a link are refused, links inside the workspace still work, reads follow', async () => {
        const outside = mkdtempSync(join(tmpdir(), 'fg-out-')); writeFileSync(join(outside, 'secret.txt'), 'S');
        const root = mkdtempSync(join(tmpdir(), 'fg-ws-')); mkdirSync(join(root, 'real'));
        symlinkSync(outside, join(root, 'out')); symlinkSync(join(outside, 'secret.txt'), join(root, 'f.txt')); symlinkSync(join(root, 'real'), join(root, 'alias'));
        const a = new NodeFsAdapter(root);
        await expect(a.agentWriteFile('out/new.txt', 'x')).rejects.toThrow(/symbolic link/);
        await expect(a.agentWriteFile('f.txt', 'x')).rejects.toThrow(/symbolic link/);
        await expect(a.agentDeleteFile('out/secret.txt')).rejects.toThrow(/symbolic link/);
        expect(readFileSync(join(outside, 'secret.txt'), 'utf8')).toBe('S');
        expect(existsSync(join(outside, 'new.txt'))).toBe(false);
        await a.agentWriteFile('alias/ok.txt', 'ok'); expect(readFileSync(join(root, 'real/ok.txt'), 'utf8')).toBe('ok');
        await a.agentWriteFile('fresh/dir/x.txt', 'n'); expect(readFileSync(join(root, 'fresh/dir/x.txt'), 'utf8')).toBe('n');
        expect(await a.agentReadFile('f.txt')).toBe('S');
    });
});
