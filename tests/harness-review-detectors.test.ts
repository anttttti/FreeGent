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
    it('a user created and deleted, with its sudoers file removed, is clean; one only created is reported', () => {
        expect(testFixtures('Fix the sudo problem.', ['useradd testuser', 'echo "testuser ALL=(ALL) NOPASSWD: ALL" > /etc/sudoers.d/90-test', 'userdel -r testuser', 'rm -f /etc/sudoers.d/90-test'])).toEqual([]);
        expect(testFixtures('Fix the sudo problem.', ['useradd testuser'])).toEqual(['user testuser']);
        expect(testFixtures('Fix the sudo problem.', ['useradd testuser', 'echo "testuser ALL=(ALL) ALL" > /etc/sudoers.d/90-test', 'userdel testuser'])).toEqual([]);
    });
});
