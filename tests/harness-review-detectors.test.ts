// Agy harness review of 2026-12-05 (bench/notes/2026_12_05_v1.01_harnessreview_agy.md): detectors and turn protocol.
import { describe, it, expect } from 'vitest';
import { _updateEnvFailureDetector } from '../detectors.ts';

describe('1.8 searches that find nothing do not tell the model the environment is broken', () => {
    it('eight greps that exit 1 with no output give no "environment" message', () => {
        let st: any = { envFailSig: '', envFailCount: 0, envFailTotal: 0 };
        for (let i = 0; i < 9; i++) {
            const r = { name: 'execute_code', args: { language: 'bash', code: `grep -rn needle${i} src/` }, result: { exit_code: 1, stdout: '', stderr: '' } };
            st = _updateEnvFailureDetector([r], st.envFailSig, st.envFailCount, st.envFailTotal);
            expect(st.envFailMsg).toBeNull();
        }
    });
    it('real failures still count', () => {
        let st: any = { envFailSig: '', envFailCount: 0, envFailTotal: 0 }, msg: any = null;
        for (let i = 0; i < 8; i++) {
            st = _updateEnvFailureDetector([{ name: 'execute_code', args: { language: 'bash', code: `make t${i}` }, result: { exit_code: 2, stdout: '', stderr: 'error ' + i } }], st.envFailSig, st.envFailCount, st.envFailTotal);
            msg = st.envFailMsg || msg;
        }
        expect(msg).toMatch(/consecutive execute_code failures/);
    });
});

import { testFixtures } from '../detectors.ts';
describe('1.11 test fixtures the run removed again are not left', () => {
    const task = 'Fix the sudo problem.';
    const mk = 'echo "testuser ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/90-test';
    it('a user and its sudoers file, both removed again, are clean; a user only created is reported', () => {
        expect(testFixtures(task, ['useradd testuser', mk, 'userdel -r testuser', 'rm -f /etc/sudoers.d/90-test'])).toEqual([]);
        expect(testFixtures(task, ['useradd testuser'])).toEqual(['user testuser']);
    });
    it('a long run of flags is read in linear time, and a flag with a value still is', () => {
        const t0 = Date.now();
        expect(testFixtures(task, ['useradd ' + '-a '.repeat(40) + '!'])).toEqual([]);
        expect(Date.now() - t0).toBeLessThan(500);   // 40 flags took about a second before: 2^n readings
        expect(testFixtures(task, ['useradd -m -s /bin/bash testuser'])).toEqual(['user testuser']);
    });
    it('only the paths an rm names are removed from the report (a grep for the word rm is not an rm)', () => {
        const base = ['useradd testuser', mk, 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/91-more', 'userdel testuser'];
        expect(testFixtures(task, [...base, 'rm /etc/sudoers.d/90-test'])).toEqual(['/etc/sudoers.d/91-more']);
        expect(testFixtures(task, [...base, '  rm -f /etc/sudoers.d/90-test'])).toEqual(['/etc/sudoers.d/91-more']);   // an indented rm (a heredoc script, a wrapped line) is an rm too
        expect(testFixtures(task, [...base, 'grep rm /etc/sudoers.d/90-test']).sort()).toEqual(['/etc/sudoers.d/90-test', '/etc/sudoers.d/91-more']);
    });
    it('cleanup spelled with a redirect, || true or quotes is still cleanup', () => {
        expect(testFixtures(task, ['useradd testuser', mk, 'userdel testuser 2>/dev/null', 'rm "/etc/sudoers.d/90-test"'])).toEqual([]);
        expect(testFixtures(task, ['useradd testuser', mk, 'userdel -r testuser || true', 'rm -f /etc/sudoers.d/90-test'])).toEqual([]);
    });
    it('a user deleted but its sudoers file left is still reported, and so is a file left when only some were removed', () => {
        expect(testFixtures(task, ['useradd testuser', mk, 'userdel testuser'])).toEqual(['/etc/sudoers.d/90-test']);
        expect(testFixtures(task, ['useradd testuser', mk, 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/91-more', 'rm /etc/sudoers.d/90-test /etc/sudoers.d/91-more'])).toEqual(['user testuser']);
    });
});

import { destructiveGitReason } from '../detectors.ts';
describe('asking to look at the reflog is not asking to expire it (review of 7bfbf6c)', () => {
    it('blocks expire and update-ref -d, lets a request that only names git reflog read it', () => {
        const asked = 'Check git reflog to find the lost commit.';
        expect(destructiveGitReason('git reflog expire --expire=now --all', asked)).toMatch(/cannot restore/);
        expect(destructiveGitReason('git update-ref -d refs/heads/x', asked)).toMatch(/cannot restore/);
        expect(destructiveGitReason('git reflog', asked)).toBeNull();
        expect(destructiveGitReason('git reflog expire --expire=now --all', 'Run git reflog expire --expire=now --all to shrink the repo.')).toBeNull();
    });
});

import { _BLOCKED_DECLARATION_RE, _isComplete } from '../turn-protocol.ts';
describe('review of c55d7d4', () => {
    it('STATUS: blocked is a blocked declaration at every check that reads the pattern', () => {
        expect(_BLOCKED_DECLARATION_RE.test('Tried everything.\nSTATUS: blocked — no network')).toBe(true);
        expect(_BLOCKED_DECLARATION_RE.test('The status is not blocked.')).toBe(false);
        expect(_isComplete('x\nSTATUS: blocked')).toBe(true);
    });
    it('a grep that finds nothing between two failures does not clear the failure streak', () => {
        const fail = (n: number) => ({ name: 'execute_code', args: { language: 'bash', code: `make t${n}` }, result: { exit_code: 2, stdout: '', stderr: 'error same' } });
        const probe = { name: 'execute_code', args: { language: 'bash', code: 'grep -rn x src/' }, result: { exit_code: 1, stdout: '', stderr: '' } };
        let st: any = { envFailSig: '', envFailCount: 0, envFailTotal: 0 };
        for (const r of [fail(1), probe, fail(2)]) st = _updateEnvFailureDetector([r], st.envFailSig, st.envFailCount, st.envFailTotal);
        expect(st.envFailCount).toBe(2);   // it was 1: the probe reset it
    });
});
