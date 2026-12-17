// Wave Q28 probe — EMPIRICAL confirmation of F27-1a (planWorkspaceCopy has no credential
// filter) and documentation of Q27-3 (sandboxCspMeta returns '' at non-local privacy levels).
// EXAMINATION-ONLY: no product file changed. Both functions are pure (verified by reading
// signatures): planWorkspaceCopy(recs, code, maxFile, maxTotal) in exec-limits.ts:49 takes
// the record list as an argument; sandboxCspMeta(level, pageOrigin) in privacy.ts:141 takes
// the privacy level as an explicit parameter. Probe pattern per zz-repair-probe.test.ts:
// assert what the code ACTUALLY does today, so the suite stays green while behavior is documented.

import { describe, it, expect } from 'vitest';
import { planWorkspaceCopy } from '../exec-limits.js';
import { sandboxCspMeta } from '../privacy.js';

// ---------- F27-1a: planWorkspaceCopy does NOT filter credential files ----------
describe('F27-1a probe — planWorkspaceCopy credential filter (F27-1a HIGH)', () => {
    const recs = [
        { name: '.env', content: 'OPENAI_KEY=sk-prod-abc123\nSECRET=xyz', encoding: null },
        { name: 'secrets.json', content: '{"token":"Bearer eyJhbG..."}', encoding: null },
        { name: 'normal.ts', content: 'export const x = 1;', encoding: null },
        { name: 'id_rsa', content: '-----BEGIN OPENSSH PRIVATE KEY-----\nfake\n-----END OPENSSH PRIVATE KEY-----', encoding: null },
        { name: '.npmrc', content: '//registry.npmjs.org/:_authToken=npm_prod_token', encoding: null },
    ];
    const code = 'console.log(require("fs").readFileSync("/workspace/normal.ts","utf8"))';

    it('includes .env in the copy plan sent to the JS sandbox (CONFIRMED)', () => {
        const plan = planWorkspaceCopy(recs, code, 1_000_000);
        const sent = new Set(plan.send.map(r => r.name));
        expect(sent.has('.env')).toBe(true);   // credential file IS included — F27-1a CONFIRMED
    });

    it('includes secrets.json, id_rsa, .npmrc in the copy plan (CONFIRMED)', () => {
        const plan = planWorkspaceCopy(recs, code, 1_000_000);
        const sent = new Set(plan.send.map(r => r.name));
        expect(sent.has('secrets.json')).toBe(true);
        expect(sent.has('id_rsa')).toBe(true);
        expect(sent.has('.npmrc')).toBe(true);
    });

    it('sends ALL non-oversized files regardless of whether the code names them (no name-based filter)', () => {
        const minimalCode = 'const x = 1;';   // code names NO file by path
        const plan = planWorkspaceCopy(recs, minimalCode, 1_000_000);
        // Observed: all 5 files are sent even though the code names none of them —
        // there is no credential exclusion; the copy is a full workspace snapshot.
        expect(plan.send).toHaveLength(5);
        expect(plan.omitted.size).toBe(0);
    });

    it('oversized credential file is still copied as base64 if under maxFile (no special filter)', () => {
        const bigCred = { name: '.env.local', content: 'x'.repeat(100), encoding: null };
        const plan = planWorkspaceCopy([bigCred], 'code', 200);   // maxFile=200 > 100 chars
        expect(plan.send).toHaveLength(1);   // included — no credential check, only size check
    });
});

// ---------- Q27-3: sandboxCspMeta returns '' at non-local privacy levels ----------
describe('Q27-3 probe — sandboxCspMeta returns empty at non-local levels (Q27-3 MED-HIGH)', () => {
    it('returns CSP string at privacy level "local" (baseline)', () => {
        const csp = sandboxCspMeta('local', 'https://app.test');
        expect(csp).toContain('Content-Security-Policy');
        expect(csp).toContain('connect-src');
    });

    it('returns "" at privacy level "routed" (Q27-3 CONFIRMED)', () => {
        const csp = sandboxCspMeta('routed', 'https://app.test');
        expect(csp).toBe('');   // no CSP meta tag at all — sandbox frame has no CSP restriction
    });

    it('returns "" at privacy level "selfhost" (Q27-3 CONFIRMED)', () => {
        const csp = sandboxCspMeta('selfhost', 'https://app.test');
        expect(csp).toBe('');
    });

    it('returns "" for any non-local level including unknown strings', () => {
        // PrivacyLevel is a union type but the function uses !== 'local' so any non-local
        // value produces ''. Documents that the gate is a simple equality check.
        expect(sandboxCspMeta('unknown' as any, 'https://app.test')).toBe('');
    });
});