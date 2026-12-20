import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync, readdirSync, symlinkSync, linkSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { takeSnapshot, restoreSnapshot, dropSnapshot, MAX_FILE_BYTES } from '../tui/tui-checkpoint.ts';

const dirs: string[] = [];
// A turn takes longer than the file clock's resolution; a file made in the same instant as the copy is not claimed as the turn's (rewind keeps those).
const turnStarts = () => new Promise(r => setTimeout(r, 30));
const tmp = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('TUI checkpoints', () => {
    it('a path the turn turned into a folder is reported and the rest is still restored', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        writeFileSync(join(root, 'a.txt'), 'ORIGINAL-A'); writeFileSync(join(root, 'z.txt'), 'ORIGINAL-Z');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        rmSync(join(root, 'a.txt')); mkdirSync(join(root, 'a.txt')); writeFileSync(join(root, 'a.txt', 'big'), Buffer.alloc(MAX_FILE_BYTES + 1));   // the file became a folder that keeps a file rewind leaves alone
        writeFileSync(join(root, 'z.txt'), 'CHANGED');
        const r = await restoreSnapshot(root, snap);
        expect(r.failed).toEqual(['a.txt']);
        expect(readFileSync(join(root, 'z.txt'), 'utf8')).toBe('ORIGINAL-Z');
    });
    it('does not copy dot-directories the agent cannot see into the store, and a rewind leaves them alone (R110-1)', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        mkdirSync(join(root, '.ssh')); writeFileSync(join(root, '.ssh', 'id_rsa'), 'PRIVATE'); writeFileSync(join(root, 'a.txt'), 'A');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        expect(snap.files.map((f: any) => f.rel ?? f.path ?? f.name ?? JSON.stringify(f)).join(' ')).not.toMatch(/id_rsa/);
        const all = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap(e => e.isDirectory() ? all(join(d, e.name)) : [join(d, e.name)]);
        expect(all(store).some(f => readFileSync(f).includes('PRIVATE'))).toBe(false);
        writeFileSync(join(root, '.ssh', 'new_key'), 'MADE-LATER'); writeFileSync(join(root, 'a.txt'), 'CHANGED');
        await restoreSnapshot(root, snap);
        expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('A');
        expect(existsSync(join(root, '.ssh', 'new_key'))).toBe(true);   // not in the snapshot's scope, so not removed
    });
    it('restores changed files, removes created ones and brings back deleted ones (case 022)', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        writeFileSync(join(root, 'note.txt'), 'ORIGINAL');
        mkdirSync(join(root, 'sub')); writeFileSync(join(root, 'sub', 'keep.txt'), 'KEEP');
        writeFileSync(join(root, 'gone.txt'), 'WILL BE DELETED');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        expect(snap.files.sort()).toEqual(['gone.txt', 'note.txt', join('sub', 'keep.txt')].sort());
        // the turn
        writeFileSync(join(root, 'note.txt'), 'CHANGED');
        writeFileSync(join(root, 'created.txt'), 'NEW');
        mkdirSync(join(root, 'newdir')); writeFileSync(join(root, 'newdir', 'a.txt'), 'A');
        rmSync(join(root, 'gone.txt'));
        const r = await restoreSnapshot(root, snap);
        expect(readFileSync(join(root, 'note.txt'), 'utf8')).toBe('ORIGINAL');
        expect(readFileSync(join(root, 'gone.txt'), 'utf8')).toBe('WILL BE DELETED');
        expect(existsSync(join(root, 'created.txt'))).toBe(false);
        expect(existsSync(join(root, 'newdir'))).toBe(false);          // the emptied folder goes too
        expect(readFileSync(join(root, 'sub', 'keep.txt'), 'utf8')).toBe('KEEP');
        expect(r.restored.sort()).toEqual(['gone.txt', 'note.txt']);
        expect(r.removed.sort()).toEqual(['created.txt', join('newdir', 'a.txt')].sort());
    });
    it('leaves .git, node_modules and symlinks alone', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        mkdirSync(join(root, '.git')); writeFileSync(join(root, '.git', 'HEAD'), 'ref');
        mkdirSync(join(root, 'node_modules')); writeFileSync(join(root, 'node_modules', 'x.js'), '1');
        writeFileSync(join(root, 'a.txt'), 'A');
        symlinkSync(join(root, 'a.txt'), join(root, 'link.txt'));
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        expect(snap.files).toEqual(['a.txt']);
        writeFileSync(join(root, '.git', 'HEAD'), 'changed'); writeFileSync(join(root, 'node_modules', 'y.js'), '2');
        await restoreSnapshot(root, snap);
        expect(readFileSync(join(root, '.git', 'HEAD'), 'utf8')).toBe('changed');   // not ours to touch
        expect(existsSync(join(root, 'node_modules', 'y.js'))).toBe(true);
    });
    it('a file over the size limit is neither copied nor removed, and is reported', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        writeFileSync(join(root, 'big.bin'), Buffer.alloc(MAX_FILE_BYTES + 1, 1));
        writeFileSync(join(root, 'a.txt'), 'A');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        expect(snap.skippedLarge).toEqual(['big.bin']);
        const r = await restoreSnapshot(root, snap);
        expect(existsSync(join(root, 'big.bin'))).toBe(true);
        expect(r.skippedLarge).toEqual(['big.bin']);
    });
    it('an unusable snapshot is refused, not half-restored', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        snap.tooBig = true;
        await expect(restoreSnapshot(root, snap)).rejects.toThrow(/too large/);
    });
    it('dropSnapshot removes the copies', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        writeFileSync(join(root, 'a.txt'), 'A');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        await dropSnapshot(snap);
        expect(readdirSync(store)).toEqual([]);
    });
});

describe('codex R13-001: rewind never removes a file that was already there', () => {
    it('a pre-existing file hidden by an ignore rule survives when the turn clears the rule', async () => {
        const { execFileSync } = await import('node:child_process');
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        const git = (...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd: root, stdio: 'pipe' });
        git('init', '-q');
        writeFileSync(join(root, '.gitignore'), 'archive/\n'); writeFileSync(join(root, 'tracked.txt'), 'T');
        mkdirSync(join(root, 'archive')); writeFileSync(join(root, 'archive', 'preexisting.txt'), 'PRECIOUS');
        git('add', '-A'); git('commit', '-qm', 'i');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        expect(snap.files).not.toContain('archive/preexisting.txt');            // hidden by the rule of the time
        await new Promise(r => setTimeout(r, 15));
        writeFileSync(join(root, '.gitignore'), '');                              // the turn clears the rule …
        writeFileSync(join(root, 'made-by-turn.txt'), 'new');                     // … and creates a file
        const r = await restoreSnapshot(root, snap);
        expect(existsSync(join(root, 'archive', 'preexisting.txt'))).toBe(true);   // not deleted
        expect(readFileSync(join(root, 'archive', 'preexisting.txt'), 'utf8')).toBe('PRECIOUS');
        expect(existsSync(join(root, 'made-by-turn.txt'))).toBe(false);            // what the turn made is still removed
        expect(r.kept).toBe(1);
        expect(r.ignoreRulesChanged).toBe(true);
        expect(readFileSync(join(root, '.gitignore'), 'utf8')).toBe('archive/\n');
    });
});

describe('rewind never writes through a link the turn put in place (overnight exploration E037, E039)', () => {
    it('a symlink, a hard link and a linked parent folder leave the outside file alone', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-'), outside = tmp('fg-out-');
        writeFileSync(join(root, 'a.txt'), 'ORIGINAL-A'); writeFileSync(join(root, 'b.txt'), 'ORIGINAL-B');
        mkdirSync(join(root, 'dir')); writeFileSync(join(root, 'dir', 'c.txt'), 'ORIGINAL-C');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        // the turn replaces each by a link to a file outside the workspace
        writeFileSync(join(outside, 'target-a'), 'OUT-A'); writeFileSync(join(outside, 'target-b'), 'OUT-B'); mkdirSync(join(outside, 'dir')); writeFileSync(join(outside, 'dir', 'c.txt'), 'OUT-C');
        rmSync(join(root, 'a.txt')); symlinkSync(join(outside, 'target-a'), join(root, 'a.txt'));
        rmSync(join(root, 'b.txt')); linkSync(join(outside, 'target-b'), join(root, 'b.txt'));
        rmSync(join(root, 'dir'), { recursive: true }); symlinkSync(join(outside, 'dir'), join(root, 'dir'));
        const r = await restoreSnapshot(root, snap);
        expect(readFileSync(join(outside, 'target-a'), 'utf8')).toBe('OUT-A');
        expect(readFileSync(join(outside, 'target-b'), 'utf8')).toBe('OUT-B');
        expect(readFileSync(join(outside, 'dir', 'c.txt'), 'utf8')).toBe('OUT-C');
        expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('ORIGINAL-A');   // the workspace file itself is back, as a regular file
        expect(lstatSync(join(root, 'a.txt')).isSymbolicLink()).toBe(false);
        expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('ORIGINAL-B');
        expect(r.skippedOutside).toEqual([join('dir', 'c.txt')]);
    });
    it('a linked parent does not get folders made through it outside the workspace (review of a15a727)', async () => {
        const root = tmp('fg-ws-'), store = tmp('fg-ck-'), outside = tmp('fg-out-');
        mkdirSync(join(root, 'dir', 'sub'), { recursive: true }); writeFileSync(join(root, 'dir', 'sub', 'c.txt'), 'ORIGINAL-C');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        mkdirSync(join(outside, 'dir'));
        rmSync(join(root, 'dir'), { recursive: true }); symlinkSync(join(outside, 'dir'), join(root, 'dir'));
        const r = await restoreSnapshot(root, snap);
        expect(existsSync(join(outside, 'dir', 'sub'))).toBe(false);
        expect(r.skippedOutside).toEqual([join('dir', 'sub', 'c.txt')]);
    });
    it('does not remove a file behind a linked parent that Git still lists as created since the copy (Y024)', async () => {
        const { execFileSync } = await import('node:child_process');
        const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
        const root = tmp('fg-ws-'), store = tmp('fg-ck-'), outside = tmp('fg-out-');
        git(root, 'init', '-q'); writeFileSync(join(root, 'keep.txt'), 'K');
        const snap = await takeSnapshot(root, store, '1'); await turnStarts();
        mkdirSync(join(root, 'dir')); writeFileSync(join(root, 'dir', 'new.txt'), 'N'); git(root, 'add', 'dir/new.txt');   // the index keeps listing dir/new.txt
        rmSync(join(root, 'dir'), { recursive: true }); mkdirSync(join(outside, 'dir'));
        writeFileSync(join(outside, 'dir', 'new.txt'), 'OUTSIDE'); symlinkSync(join(outside, 'dir'), join(root, 'dir'));   // born after the copy, but not in the workspace
        const r = await restoreSnapshot(root, snap);
        expect(readFileSync(join(outside, 'dir', 'new.txt'), 'utf8')).toBe('OUTSIDE');
        expect(r.removed).toEqual([]);
        expect(r.skippedOutside).toEqual([join('dir', 'new.txt')]);
    });
    it('a Git-listed file that exists but cannot be examined makes the snapshot unusable, not silently incomplete (Y019)', async () => {
        if (process.getuid?.() === 0) return;   // root reads everything
        const { execFileSync } = await import('node:child_process');
        const { chmodSync } = await import('node:fs');
        const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } });
        const root = tmp('fg-ws-'), store = tmp('fg-ck-');
        writeFileSync(join(root, 'a.txt'), 'A'); mkdirSync(join(root, 'locked')); writeFileSync(join(root, 'locked', 'b.txt'), 'B');
        git(root, 'init', '-q'); git(root, 'add', '-A');
        chmodSync(join(root, 'locked'), 0o000);   // the index still lists locked/b.txt; examining it fails with EACCES
        try {
            const snap = await takeSnapshot(root, store, '1');
            expect(snap.tooBig).toBe(true);
            await expect(restoreSnapshot(root, snap)).rejects.toThrow(/could not be read/);
        } finally { chmodSync(join(root, 'locked'), 0o755); }
    });
});
