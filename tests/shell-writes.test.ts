// One reader of "what does this bash command write to", shared by verification and the overwrite guard.
import { describe, it, expect } from 'vitest';
import { shellWrites } from '../shell-writes.js';
import { shellWritePaths } from '../detectors.js';
import { newVerification, noteStep, verdict } from '../verification.js';

const paths = (c: string) => shellWrites(c).paths;
const state = (code: string, extra: any = {}, result: any = { exit_code: 0, stdout: '' }) =>
    verdict(noteStep(newVerification(), { toolCalls: [{ name: 'execute_code', args: { code, ...extra }, result }] }));

describe('shellWrites', () => {
    it('finds redirects, appends, tee and in-place edits', () => {
        expect(paths('echo hi > out.txt')).toEqual(['out.txt']);
        expect(paths('echo hi >> ./log.txt')).toEqual(['log.txt']);
        expect(paths('echo hi >out.txt 2>err.txt')).toEqual(['out.txt', 'err.txt']);
        expect(paths('make | tee build.log')).toEqual(['build.log']);
        expect(paths("sed -i 's/a/b/' src/x.py")).toEqual(['src/x.py']);
        expect(paths("sed -i.bak -e 's/a/b/' a.txt b.txt")).toEqual(['a.txt', 'b.txt']);
        expect(paths("perl -pi -e 's/a/b/' lib/m.pm")).toEqual(['lib/m.pm']);
        expect(paths('cat > f.txt <<EOF\nhello > not a file\nEOF')).toEqual(['f.txt']);
    });
    it('reads the destination of cp and mv, but not a directory or a one-argument form (codex R663)', () => {
        expect(paths('cp backup.csv data.csv')).toEqual(['data.csv']);
        expect(paths('cp -f ./a.log ./b.log')).toEqual(['b.log']);
        expect(paths('mv draft.txt final.txt')).toEqual(['final.txt']);
        expect(paths('cp data.csv out/')).toEqual([]);
        expect(paths('cp -t out data.csv')).toEqual([]);
        expect(paths('cp data.csv')).toEqual([]);
    });
    it('does not read operators from quotes, heredoc bodies, fd duplication or comments', () => {
        expect(paths('ls -la 2>&1')).toEqual([]);
        expect(paths('cmd >/dev/null 2>&1')).toEqual([]);
        expect(paths('python3 -c "print(1 if 2 >= 1 else 0)"')).toEqual([]);
        expect(paths("echo 'a -> b'")).toEqual([]);
        expect(paths('grep -c "a->b" f')).toEqual([]);
        expect(paths('python3 - <<\'PY\'\nif a > b: pass\nPY')).toEqual([]);
        expect(paths('ls # > nothing')).toEqual([]);
        expect(paths('diff <(sort a) <(sort b)')).toEqual([]);
    });
    it('flags patch and git apply regardless of where the patch file lives', () => {
        expect(shellWrites('git apply /tmp/fix.patch').patched).toBe(true);
        expect(shellWrites('cd repo && patch -p1 < /tmp/fix.diff').patched).toBe(true);
        expect(shellWrites('git apply --check /tmp/fix.patch').patched).toBe(false);
        expect(shellWrites('git -C sub apply fix.patch').patched).toBe(true);
        expect(shellWrites('git -C sub apply --check fix.patch').patched).toBe(false);
        expect(shellWrites('patch --dry-run -p1 < x.diff').patched).toBe(false);
        expect(shellWrites('git diff HEAD --stat').patched).toBe(false);
    });
    it('detectors.shellWritePaths is the same reader', () => {
        expect(shellWritePaths('echo a > b.txt')).toEqual(['b.txt']);
        expect(shellWritePaths('x="size -> out.txt"')).toEqual([]);
    });
});

describe('verification of shell commands', () => {
    it('read-only commands are no_change', () => {
        for (const c of ['ls -la 2>&1', 'python3 -c "print(1 if 2 >= 1 else 0)"', 'grep -n foo a.py', 'cat a.py | head', 'echo done 2>/dev/null'])
            expect(state(c)).toBe('no_change');
    });
    it('real edits are unverified until a check passes', () => {
        expect(state("sed -i 's/a/b/' x.py")).toBe('unverified');
        expect(state('git apply /tmp/fix.patch')).toBe('unverified');
        expect(state('echo x > notes/tmp_scratch.txt')).toBe('no_change');
    });
    it('only bash is read as shell', () => {
        expect(state('x = 1 > 0\nprint(x)', { language: 'python' })).toBe('no_change');
        expect(state('open("src/a.py","w").write("x")', { language: 'python' })).toBe('unverified');
    });
    it('"0 failed" and "Found 0 errors." are passes', () => {
        const run = (out: string) => verdict(noteStep(newVerification(), { toolCalls: [
            { name: 'write_file', args: { path: 'a.py' }, result: { success: true } },
            { name: 'execute_code', args: { code: 'tsc --noEmit' }, result: { exit_code: 0, stdout: out } }] }));
        expect(run('Found 0 errors.')).toBe('verified');
        expect(run('10 passed, 0 failed')).toBe('verified');
        expect(run('2 failed, 8 passed')).toBe('failed_verification');
        expect(run('Found 3 errors.')).toBe('failed_verification');
    });
});

describe('shellWrites: wrappers, dd, install and input redirects', () => {
    it.each([
        ['cat l | xargs tee out.txt', ['out.txt']],
        ['cat l | xargs -n 1 tee out.txt', ['out.txt']],
        ['nohup tee /tmp/f', ['/tmp/f']],
        ['env -i FOO=bar tee out.txt', ['out.txt']],
        ['env -u HOME tee out.txt', ['out.txt']],
        ['sed -i --expression=s/a/b/ f1 f2', ['f1', 'f2']],
        ['sed -i --file=scr.sed f1', ['f1']],
        ['timeout 5 cp a b', ['b']],
        ['timeout -k 2 10 sed -i s/a/b/ f.txt', ['f.txt']],
        ['nice -n 5 mv a b', ['b']],
        ['dd if=a of=big.bin bs=1M', ['big.bin']],
        ['sudo -u root tee /f', ['/f']],
        ['install -m 644 src dst', ['dst']],
        ['install -d newdir', []],
        ['tee a.txt < b.txt', ['a.txt']],
        ['sort < in.txt > out.txt', ['out.txt']],
    ])('%s', (cmd, paths) => {
        expect(shellWrites(cmd).paths).toEqual(paths);
    });
});

describe('shellWrites: sweep R20 cases', () => {
    it('a heredoc terminator is not a written path (R20-3)', () => {
        expect(paths('cat <<EOF > out.txt\nhello\nEOF')).toEqual(['out.txt']);
        expect(paths('cat <<EOF\nhello\nEOF')).toEqual([]);
    });
    it('time and timeout wrappers do not hide the command (R20-4)', () => {
        expect(paths('time -p tee out.txt')).toEqual(['out.txt']);
        expect(paths('timeout -k 5 10 tee out.txt')).toEqual(['out.txt']);
        expect(paths('timeout 10 tee out.txt')).toEqual(['out.txt']);
    });
    it('git am patches and git restore names the files it overwrites (R20-5)', () => {
        expect(shellWrites('git am fix.patch').patched).toBe(true);
        expect(paths('git restore a.txt b.txt')).toEqual(['a.txt', 'b.txt']);
    });
});
