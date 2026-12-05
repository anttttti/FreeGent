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
