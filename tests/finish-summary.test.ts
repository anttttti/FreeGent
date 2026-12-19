// What a finished run says about the files it changed: from the tool log and the disk, not from the model's account.
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newVerification, noteStep, verdict } from '../verification.ts';
import { checkChangedFiles, finishLines, _setTypescriptForTest } from '../finish-summary.ts';

const call = (name: string, args: any, result: any = { ok: true }) => ({ name, args, result });

describe('verification records the files a run changed', () => {
    it('collects write-tool paths, shell-written paths and files_written; scratch files and failed calls do not count', () => {
        const st = newVerification();
        noteStep(st, { toolCalls: [
            call('write_file', { path: 'src/a.ts' }),
            call('replace_in_file', { path: 'b.ts' }),
            call('write_file', { path: 'scratch_x.txt' }),                       // scratch
            call('write_file', { path: 'c.ts' }, { error: 'denied' }),           // failed
            call('execute_code', { language: 'bash', code: 'echo hi > out.txt' }, { exit_code: 0, stdout: '' }),
            call('execute_code', { language: 'python', code: 'x' }, { exit_code: 0, files_written: ['d.json', 'tmp/zz.txt'] }),
        ] });
        expect([...st.files].sort()).toEqual(['b.ts', 'd.json', 'out.txt', 'src/a.ts']);
        expect(verdict(st)).toBe('unverified');
    });
});

describe('deletions, worker edits and task containers (codex Review936, 937, 939)', () => {
    it('a file the run deleted on purpose is listed as deleted, not broken; writing it again makes it an ordinary change', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            writeFileSync(join(root, 'kept.ts'), 'export const x = 1;\n');
            const st = newVerification();
            noteStep(st, { toolCalls: [
                call('delete_file', { path: 'old.ts' }, { success: true }),
                call('undo_write', { path: 'new.ts' }, { success: true, path: 'new.ts', note: 'File deleted (it did not exist before the write).' }),
                call('delete_file', { path: 'kept.ts' }, { success: true }),
                call('write_file', { path: 'kept.ts' }, { success: true }),
            ] });
            const files = await checkChangedFiles(root, st.files, { deleted: st.deleted });
            expect(files).toEqual([{ path: 'old.ts (deleted)', problem: null }, { path: 'new.ts (deleted)', problem: null }, { path: 'kept.ts', problem: null }]);
            expect(finishLines({ signal: 'complete', stopReason: null, timedOut: false, verification: 'unverified' }, files).join('\n')).not.toMatch(/WARNING/);
            // Without the record of the deletions they read as vanished files, as before.
            expect((await checkChangedFiles(root, ['old.ts']))[0].problem).toBe('no longer exists');
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it('a recorded file that was replaced by a directory is a problem, not a clean change (R105-F5)', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            mkdirSync(join(root, 'x.ts'));
            expect(await checkChangedFiles(root, ['x.ts'])).toEqual([{ path: 'x.ts', problem: 'is now a directory, not a file' }]);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it('a broken .mts or .cts file is reported as a syntax error, like .ts (codex R855)', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            writeFileSync(join(root, 'bad.mts'), 'export const x = ;\n');
            writeFileSync(join(root, 'bad.cts'), 'const y = (;\n');
            const files = await checkChangedFiles(root, ['bad.mts', 'bad.cts']);
            expect(files.map(f => f.problem)).toEqual([expect.stringMatching(/^syntax error/), expect.stringMatching(/^syntax error/)]);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
    it('the files run_workers applied are the run\'s edits', () => {
        const st = newVerification();
        noteStep(st, { toolCalls: [call('run_workers', { agents: [] }, { status: 'complete', applied: ['src/w.ts', 'scratch_tmp.py'], conflictsResolved: ['src/both.ts'] })] });
        expect([...st.files].sort()).toEqual(['src/both.ts', 'src/w.ts']);
        expect(verdict(st)).toBe('unverified');
        const none = newVerification();
        noteStep(none, { toolCalls: [call('run_workers', { agents: [] }, { status: 'complete', applied: [] })] });
        expect(verdict(none)).toBe('no_change');
    });
    it('a check whose status is masked (|| true) and whose output is discarded is no pass (codex Review915)', () => {
        const run = (code: string, stdout = '') => { const st = newVerification();
            noteStep(st, { toolCalls: [call('write_file', { path: 'a.py' }), call('execute_code', { language: 'bash', code }, { exit_code: 0, stdout, stderr: '' })] });
            return verdict(st); };
        expect(run('pytest >/dev/null 2>&1 || true')).toBe('unverified');
        expect(run('pytest -q || true', '3 passed in 0.1s')).toBe('verified');
        expect(run('pytest -q', '3 passed in 0.1s')).toBe('verified');
    });
    it('with the files in a task container, this disk is not consulted', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            expect(await checkChangedFiles(root, ['/app/solution.py', 'gone.ts'], { onDisk: false }))
                .toEqual([{ path: '/app/solution.py', problem: null }, { path: 'gone.ts', problem: null }]);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
});

describe('checkChangedFiles', () => {
    it('reports an emptied file, a syntax error, invalid JSON and a vanished file; leaves good files alone', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            mkdirSync(join(root, 'src'));
            writeFileSync(join(root, 'empty.ts'), '');
            writeFileSync(join(root, 'src/broken.ts'), 'export function f() {\n  return "unterminated;\n}\n');
            writeFileSync(join(root, 'good.ts'), 'export const x: number = 1;\n');
            writeFileSync(join(root, 'bad.json'), '{"a": 1,}');
            writeFileSync(join(root, 'notes.md'), '# hi\n');
            const res = await checkChangedFiles(root, ['empty.ts', 'src/broken.ts', 'good.ts', 'bad.json', 'notes.md', 'gone.ts', join(root, 'good.ts')]);
            const by = Object.fromEntries(res.map(r => [r.path, r.problem]));
            expect(by['empty.ts']).toMatch(/EMPTY/);
            expect(by['src/broken.ts']).toMatch(/syntax error at line 2/);
            expect(by['good.ts']).toBeNull();
            expect(by['bad.json']).toMatch(/invalid JSON/);
            expect(by['notes.md']).toBeNull();
            expect(by['gone.ts']).toMatch(/no longer exists/);
            expect(res.filter(r => r.path === 'good.ts')).toHaveLength(1);       // the absolute and the relative path are one file
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
});

describe('configuration files with comments (U008)', () => {
    it('a tsconfig with comments or a trailing comma is fine, a truncated one is broken, an ordinary .json keeps its strict check', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            writeFileSync(join(root, 'tsconfig.json'), '{\n  // strict\n  "compilerOptions": { "strict": true, },\n  /* files */ "files": ["a.ts"]\n}\n');
            writeFileSync(join(root, 'jsconfig.json'), '{"compilerOptions": {');
            writeFileSync(join(root, 'data.json'), '{"a": 1,}');
            const by = Object.fromEntries((await checkChangedFiles(root, ['tsconfig.json', 'jsconfig.json', 'data.json'])).map(r => [r.path, r.problem]));
            expect(by['tsconfig.json']).toBeNull();
            expect(by['jsconfig.json']).toMatch(/invalid JSON/);
            expect(by['data.json']).toMatch(/invalid JSON/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
});

describe('finishLines', () => {
    const fin = (signal: string, extra: any = {}) => ({ signal, stopReason: null, timedOut: false, verification: 'unverified', ...extra });
    it('says nothing for a complete run that changed nothing', () => {
        expect(finishLines(fin('complete', { verification: 'no_change' }), [])).toEqual([]);
    });
    it('names how a run ended when it did not complete, and the broken files', () => {
        const lines = finishLines(fin('blocked', { stopReason: 'step budget exhausted' }), [{ path: 'model-caps.ts', problem: 'EMPTY (0 bytes)' }, { path: 'ok.ts', problem: null }]);
        expect(lines[0]).toBe('[fg-run] finished: blocked (step budget exhausted); verification: unverified');
        expect(lines[1]).toBe('[fg-run] changed 2 files: model-caps.ts [EMPTY (0 bytes)], ok.ts');
        expect(lines[2]).toContain('WARNING: 1 changed file is broken: model-caps.ts');
    });
    it('a timed-out run says so', () => {
        expect(finishLines(fin('stopped', { timedOut: true }), [])[0]).toContain('stopped (time limit)');
    });
});

describe('a run without the typescript package (codex N70)', () => {
    it('says that changed JS/TS files were not syntax-checked, instead of listing them as clean', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-fin-'));
        try {
            writeFileSync(join(root, 'a.ts'), 'const x = ;\n');
            _setTypescriptForTest(null);
            const files = await checkChangedFiles(root, ['a.ts']);
            expect(files[0].problem).toBeNull();                                   // nothing could be said about it
            const lines = finishLines({ signal: 'complete', stopReason: null, timedOut: false, verification: 'unverified' }, files);
            expect(lines.join('\n')).toMatch(/typescript package is not installed.*not checked for syntax errors/);
            _setTypescriptForTest(undefined);                                      // installed: the same file is reported broken, and no note
            const again = await checkChangedFiles(root, ['a.ts']);
            expect(again[0].problem).toMatch(/syntax error/);
            expect(finishLines({ signal: 'complete', stopReason: null, timedOut: false, verification: 'unverified' }, again).join('\n')).not.toMatch(/not installed/);
        } finally { _setTypescriptForTest(undefined); rmSync(root, { recursive: true, force: true }); }
    });
});
