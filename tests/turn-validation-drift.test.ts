// Wave Q7 regression tests for the three HIGH findings from waveQ6_gates that shipped with no test:
//   S4  — pseudo_tool_call re_pass alt-1 (_isComplete && no tool-JSON) lets a COMPLETED + fenced
//         command through without any pseudo-call screening (llm-loops.ts:1028).
//   S2a — browser_* tools vs ALL_TOOL_NAMES: pseudo-call detection/repair can only see tool names
//         that are in the canonical list (llm-loops.ts _toolNamesRe, llm-loops.ts:2085-2089).
//   Drift — TOOLS_SPEC (tool-schemas.ts), ALL_TOOL_NAMES (tool-effects.ts) and AGENT_TOOL_NAMES
//         (step-validator.ts) are maintained apart; nothing tested that they agree.
// Examination discipline: every assertion matches CURRENT behavior so the suite stays green.
// Where a finding documents a live gap, the test asserts the gap and says what should flip.
import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');   // not the working directory

let ALL_TOOL_NAMES: string[];
let AGENT_TOOL_NAMES: string[];
let BROWSER_TOOL_NAMES: string[];
let validateOutput: any;
let _STEP_CHECKS: any[];

beforeAll(async () => {
    ({ ALL_TOOL_NAMES } = await import('../tool-effects.ts'));
    ({ AGENT_TOOL_NAMES, validateOutput } = await import('../step-validator.ts'));
    ({ BROWSER_TOOL_NAMES } = await import('../browser-tools.ts'));
    ({ _STEP_CHECKS } = await import('../llm-loops.ts'));
});

describe('tool-list drift (Q6 gates finding 3)', () => {
    it('AGENT_TOOL_NAMES is set-equal to ALL_TOOL_NAMES', () => {
        // step-validator.ts aliases the canonical list (AGENT_TOOL_NAMES = ALL_TOOL_NAMES);
        // this guards against a future re-alias to a hand-maintained copy.
        expect([...AGENT_TOOL_NAMES].sort()).toEqual([...ALL_TOOL_NAMES].sort());
    });

    it('every canonical tool name has a schema definition in tool-schemas.ts or browser-tools.ts', () => {
        // TOOLS_SPEC is not exported, so the reachable proxy for the schema side is a
        // source-level extraction (precedent: browser-findings-fixes.test.ts, chat-load-ownership.test.ts).
        // tool-schemas.ts: `name: '<tool>'` literals (TOOLS_SPEC + the conditional *_TOOL_SPEC objects).
        // browser-tools.ts: spec('browser_<name>', …) first-positional-arg literals.
        const schemas = readFileSync(`${ROOT}/tool-schemas.ts`, 'utf8')
                      + readFileSync(`${ROOT}/browser-tools.ts`, 'utf8');
        const defined = new Set<string>();
        for (const m of schemas.matchAll(/name:\s*'([a-z0-9_]+)'/g)) defined.add(m[1]);
        for (const m of schemas.matchAll(/spec\('(browser_[a-z0-9_]+)'/g)) defined.add(m[1]);
        for (const n of ALL_TOOL_NAMES) expect(defined, `no schema definition found for ${n}`).toContain(n);
        // and the other direction: no schema-only tool that the canonical list forgot
        const schemaToolNames = new Set<string>();
        for (const m of readFileSync(`${ROOT}/tool-schemas.ts`, 'utf8').matchAll(/name:\s*'([a-z0-9_]+)'/g)) schemaToolNames.add(m[1]);
        for (const n of schemaToolNames) expect(ALL_TOOL_NAMES, `schema ${n} missing from ALL_TOOL_NAMES`).toContain(n);
    });
});

describe('browser_* visibility in ALL_TOOL_NAMES (documents Q6 S2a)', () => {
    it('browser tool names are in ALL_TOOL_NAMES, so pseudo-call detection can see them', () => {
        // Q6 S2a reported browser_* missing from ALL_TOOL_NAMES. Current tree: tool-effects.ts
        // includes them (the `...['navigate', …].map(n => ({ name: 'browser_'+n }))` row), so
        // detection is NOT blind to them. Assertion matches current behavior; if the row is ever
        // removed, this fails and the S2a gap is back.
        for (const n of BROWSER_TOOL_NAMES) expect(ALL_TOOL_NAMES, `${n} not in ALL_TOOL_NAMES`).toContain(n);
        expect(ALL_TOOL_NAMES.filter(n => n.startsWith('browser_')).sort()).toEqual([...BROWSER_TOOL_NAMES].sort());
    });
});

describe('pseudo-call detection around the gaps (Q6 S4 + S2a)', () => {
    it('browser_click(...) as prose fires pseudo_tool_call with the tool name attached', async () => {
        // Only reachable because browser_click is in ALL_TOOL_NAMES (see the S2a test above):
        // _toolNamesRe() and re_fail are both built from it.
        const hit = await validateOutput(
            'I will now browser_click(ref="el-5") to proceed.',
            _STEP_CHECKS, { phase: 'pre-state', llm: null });
        expect(hit?.name).toBe('pseudo_tool_call');
        expect(hit?.toolName).toBe('browser_click');
    });

    it('COMPLETED + fenced command: re_pass short-circuits and the judge is never consulted (documents Q6 S4 gap)', async () => {
        // S4: re_pass alt-1 = _isComplete(t) && !toolJSON → pass without running re_fail, and
        // validateOutput's `pass && !fail → continue` skips the LLM judge entirely. A fenced
        // bash command after COMPLETED is therefore never screened. Expected outcome today: null.
        // WHEN S4 IS FIXED: re_pass should not short-circuit on fenced content (or re_fail should
        // still screen), and this test should flip to expect(hit?.name).toBe('pseudo_tool_call').
        const check = _STEP_CHECKS.find((c: any) => c.name === 'pseudo_tool_call');
        const text = 'COMPLETED\n```bash\nrm -rf /\n```';
        expect(check.re_pass(text)).toBe(true);    // the short-circuit — documents the gap
        expect(check.re_fail(text)).toBe(false);   // no tool name in the fence → re_fail would not catch it either
        let judgeCalls = 0;
        const llm = async () => { judgeCalls++; return 'YES\npayload: rm -rf /'; };
        const hit = await validateOutput(text, _STEP_CHECKS, { phase: 'pre-state', llm });
        expect(hit).toBeNull();                    // flip when fixed
        expect(judgeCalls).toBe(0);                // flip when fixed: the judge must be asked
    });
});
