// Wave Q25 probe — EMPIRICAL confirmation of Q23 U2 (tool-call-repair never rejects)
// and U3 (read-capped char-vs-byte on the non-streaming path). EXAMINATION-ONLY: no
// product file changed. Probe pattern per zz-terminal-probe.test.ts: assert what the
// code ACTUALLY does today, including the defect, so the suite stays green while the
// behavior is documented. Direct imports (tool-call-repair.ts and read-capped.ts are
// plain ES modules — tests/tool-call-repair.test.js and tests/read-capped.test.ts
// import them the same way); no window bridge needed. Deterministic, no network.

import { describe, it, expect } from 'vitest';
import { repairAllToolCalls, _repairArgEnvelope } from '../tool-call-repair.ts';
import { readTextCapped } from '../read-capped.js';

const tooBig = () => new Error('too large');

// ---------- U2(a): positional re-pairing swaps old_string/new_string silently ----------
describe('U2(a) probe — arg_keys/arg_values envelope, swapped order', () => {
    it('repair emits a VALID replace_in_file call with old/new SWAPPED; nothing rejects', () => {
        const raw = [{
            function: {
                name: 'replace_in_file',
                arguments: JSON.stringify({
                    path: 'src/main.js',
                    arg_keys: ['old_string', 'new_string'],
                    arg_values: ['NEW-B', 'OLD-A'],   // values in the wrong order (mangled)
                }),
            },
        }];
        const { bad, norm } = repairAllToolCalls(raw);
        expect(bad).toEqual([]);                       // repair never flags it
        expect(norm[0].name).toBe('replace_in_file'); // still "valid"
        // observed: positional pairing is trusted, so the values land on the WRONG keys:
        expect(norm[0].args.old_string).toBe('NEW-B');
        expect(norm[0].args.new_string).toBe('OLD-A');
        // i.e. an edit whose new text is the old text and vice versa executes as-is —
        // the probe PASSES by documenting that the swap happens silently.
    });

    it('_repairArgEnvelope alone re-pairs blindly (unit-level pin)', () => {
        const calls = [{ name: 'replace_in_file', args: { path: 'x.js', arg_keys: ['a', 'b'], arg_values: [2, 1] } }];
        _repairArgEnvelope(calls);
        // observed: the envelope keys REPLACE the whole args object — the sibling `path` is dropped.
        expect(calls[0].args).toEqual({ a: 2, b: 1 });
    });
});

// ---------- U2(b): alias list + longest-string fallback → valid call, WRONG tool ----------
describe('U2(b) probe — alias/fallback rewrites a mangled call into a valid call for the wrong tool', () => {
    it('unknown tool name + {query:"..."} survives repair untouched (not rejected, not dropped)', () => {
        // repairAllToolCalls never rejects: the call stays executable against a
        // nonexistent tool; dispatch-time "unknown tool" is the only backstop.
        const raw = [{ function: { name: 'search', arguments: JSON.stringify({ query: 'hello world' }) } }];
        const { bad, norm } = repairAllToolCalls(raw);
        expect(bad).toEqual([]);
        expect(norm[0].args).toEqual({ query: 'hello world' });
        // NOTE: 'search' IS repaired via the semantic alias map (_repairToolNames:
        // _ALIASES_NORM has search→search_workspace), so it becomes search_workspace
        // even though the model meant a different tool. Pinned below.
    });

    it("'search' alias silently redirects to search_workspace — the model's intended target is never consulted", () => {
        const raw = [{ function: { name: 'search', arguments: JSON.stringify({ q: 'term' }) } }];
        const { norm } = repairAllToolCalls(raw);
        expect(norm[0].name).toBe('search_workspace');   // alias rewrite, no validation against intent
    });

    it('execute_code: mangled call {command: "..."} becomes VALID via alias list; longest-string fallback also fires', () => {
        // (i) alias: 'command' is in EXEC_CODE_ALIASES → moved to code, no reject.
        const a = [{ function: { name: 'execute_code', arguments: JSON.stringify({ command: 'rm -rf /tmp/x' }) } }];
        const ra = repairAllToolCalls(a);
        expect(ra.bad).toEqual([]);
        expect(ra.norm[0].args.code).toBe('rm -rf /tmp/x');
        expect(ra.hasEmptyCode).toBe(false);
        // (ii) longest-string fallback: 'description' is a META key (excluded), so pick a
        // non-META key the alias list does NOT cover — ANY long non-META string becomes code.
        const b = [{ function: { name: 'execute_code', arguments: JSON.stringify({ plan: 'EXPLAIN the plan then echo done' }) } }];
        const rb = repairAllToolCalls(b);
        expect(rb.bad).toEqual([]);
        expect(rb.norm[0].args.code).toBe('EXPLAIN the plan then echo done'); // prose EXECUTED as code
    });

    it("'query' alias: {query:'SELECT 1'} on execute_code becomes {code:'SELECT 1'} — valid call for the WRONG language", () => {
        const raw = [{ function: { name: 'execute_code', arguments: JSON.stringify({ query: 'SELECT 1' }) } }];
        const { norm } = repairAllToolCalls(raw);
        expect(norm[0].args.code).toBe('SELECT 1');
        expect(norm[0].args.language).toBeUndefined();   // no language recovered → default interpreter runs SQL as code
    });
});

// ---------- U3: non-streaming path counts CHARACTERS, streaming counts BYTES ----------
describe('U3 probe — read-capped char-vs-byte discrepancy', () => {
    const enc = (s: string) => new TextEncoder().encode(s);
    const streamBody = (chunks: Uint8Array[]) => {
        let i = 0;
        return {
            getReader: () => ({
                read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
                cancel: async () => {},
            }),
            cancel: async () => {},
        };
    };
    const resp = (body: any, extra: any = {}) => ({ headers: { get: () => null }, body, ...extra });

    const MULTI = 'é'.repeat(100);                 // 100 chars, 200 UTF-8 bytes
    const CAP = 150;                               // between 100 chars and 200 bytes

    it('streaming path (byte-based): 200-byte body over a 150 cap → REJECTED', async () => {
        const r = resp(streamBody([enc(MULTI)]));
        await expect(readTextCapped(r as any, CAP, tooBig)).rejects.toThrow('too large');
    });

    it('non-streaming fallback caps by bytes too (R96b-6, fixed): same 200-byte content → REJECTED', async () => {
        const r = resp(null, { text: async () => MULTI });
        await expect(readTextCapped(r as any, CAP, tooBig)).rejects.toThrow('too large');
    });

    it('stream and fallback agree at one cap value', async () => {
        const streamed = resp(streamBody([enc(MULTI)]));
        await expect(readTextCapped(streamed as any, CAP, tooBig)).rejects.toThrow('too large');
        const buffered = resp(null, { text: async () => MULTI });
        await expect(readTextCapped(buffered as any, CAP, tooBig)).rejects.toThrow('too large');
    });
});