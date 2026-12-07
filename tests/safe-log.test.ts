// hermes C10: the transcript log is private to the user and never written through a symlink.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, readFileSync, symlinkSync, statSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { logAppend, defaultLogPath, rotateLog } from '../safe-log.ts';

const dirs: string[] = [];
const tmp = () => { const d = mkdtempSync(join(tmpdir(), 'fg-log-')); dirs.push(d); return d; };
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('logAppend', () => {
    it('creates the file private to the user (0600) and appends', () => {
        const d = tmp(), p = join(d, 'a.log');
        logAppend(p, 'one\n'); logAppend(p, 'two\n');
        expect(readFileSync(p, 'utf8')).toBe('one\ntwo\n');
        expect(statSync(p).mode & 0o777).toBe(0o600);
    });
    it('refuses to write through a symlink planted at the path, and the target is untouched', () => {
        const d = tmp(), victim = join(d, 'bashrc'), p = join(d, 'fg-agent.log');
        writeFileSync(victim, '# victim file\n'); symlinkSync(victim, p);
        expect(() => logAppend(p, '{"prompt":"secret"}\n')).toThrow();
        expect(readFileSync(victim, 'utf8')).toBe('# victim file\n');
    });
});
describe('defaultLogPath', () => {
    it('is in a directory of the user, not at a fixed name in /tmp', () => {
        const p = defaultLogPath('fg-tui.log');
        expect(p).not.toBe('/tmp/fg-tui.log');
        expect(p.endsWith('fg-tui.log')).toBe(true);
        expect(existsSync(p.replace(/\/fg-tui\.log$/, ''))).toBe(true);
    });
});

describe('rotateLog, a bare relative name and look-alike files (codex review of cff852f)', () => {
    it('prunes by the log\'s own name when the path has no directory, and leaves a file that merely starts like an archive', async () => {
        const d = tmp(), cwd = process.cwd();
        process.chdir(d);
        try {
            writeFileSync(join(d, 'fg-tui.log.2025-manual-backup'), 'mine');
            for (let i = 0; i < 7; i++) { logAppend('fg-tui.log', `run ${i}\n`); rotateLog('fg-tui.log'); await new Promise(r => setTimeout(r, 5)); }
        } finally { process.chdir(cwd); }
        expect(readdirSync(d).filter(n => /^fg-tui\.log\.\d{4}-\d\d-\d\dT/.test(n)).length).toBe(5);
        expect(existsSync(join(d, 'fg-tui.log.2025-manual-backup'))).toBe(true);
    });
});

describe('rotateLog', () => {
    it('moves a run\'s log aside, keeps only the newest five and ignores an empty or missing file', async () => {
        const d = tmp(), p = join(d, 'fg-tui.log');
        rotateLog(p);                                           // missing: nothing happens
        for (let i = 0; i < 7; i++) { logAppend(p, `run ${i}\n`); rotateLog(p); await new Promise(r => setTimeout(r, 5)); }
        rotateLog(p);                                           // the file is gone or empty: still nothing
        const kept = readdirSync(d).filter(n => n.startsWith('fg-tui.log.')).sort();
        expect(existsSync(p)).toBe(false);
        expect(kept.length).toBe(5);
        expect(kept.map(n => readFileSync(join(d, n), 'utf8').trim())).toEqual(['run 2', 'run 3', 'run 4', 'run 5', 'run 6']);
    });
});
