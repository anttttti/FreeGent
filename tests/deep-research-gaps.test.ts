// codex R323: the deterministic "done" band of the GAPS check is a whole-line declaration, not any "none" in a sentence.
import { describe, it, expect } from 'vitest';
import { _DR_GAPS_CHECKS } from '../deep-research.ts';

const pass = (t: string) => _DR_GAPS_CHECKS[0].re_pass(t);

describe('deep research GAPS line', () => {
    it('a plain declaration that nothing is left passes without the judge', () => {
        for (const t of ['none', 'None.', 'No significant gaps remain.', 'no open questions', 'Coverage is sufficient', 'fully covered'])
            expect(pass(t), t).toBe(true);
    });
    it('a sentence that only uses the word goes to the judge', () => {
        expect(pass('None of the results are from official documentation; seek an official source')).toBe(false);
        expect(pass('Sufficient for pricing, but the 2025 figures are missing')).toBe(false);
    });
});

describe('deep research synthesis keeps the LAST GAPS line (codex R491)', () => {
    it('a GAPS: line quoted in the body does not decide the status', async () => {
        const { _drSynthesize } = await import('../deep-research.ts');
        (globalThis as any).callLLMComplete = async () => 'Report body.\nA source says:\nGAPS: none\nMore body.\nGAPS: the 2025 figures, the pricing page';
        (globalThis as any).validateOutput = undefined;
        const state: any = { question: 'q', round: 1, report: '', gaps: '' };
        const done = await _drSynthesize(state, 'findings');
        expect(state.gaps).toBe('the 2025 figures, the pricing page');
        expect(done).toBe(false);
        expect(state.report).toContain('GAPS: none');   // the quoted line stays in the report body
        expect(state.report).not.toContain('2025 figures');
    });
});

// Day exploration D010: a repeated query, or a repeated row inside one result list, counted as support from another query.
describe('deep research ranking counts distinct queries', () => {
    it('drops repeated queries, and counts a URL once per query', async () => {
        const { _drQueries, _drSearch } = await import('../deep-research.ts');
        (globalThis as any).callLLMComplete = async () => '["a b", " a b ", "c", 7, "c"]';
        expect(await _drQueries({ question: 'q', round: 1, pastQueries: new Set() })).toEqual(['a b', 'c']);
        const row = (url: string) => ({ url, title: url });
        (globalThis as any).executeToolAsync = async (_t: string, { query }: any) =>
            ({ results: query === 'one' ? [row('x'), row('x'), row('x'), row('y')] : [row('y')] });
        const r = await _drSearch(['one', 'two'], new Set());
        expect(r.map((x: any) => [x.url, x.hits])).toEqual([['y', 2], ['x', 1]]);
    });
    it('skips a malformed row and lets a later row fill a blank title or snippet (EV001, EV002)', async () => {
        const { _drSearch } = await import('../deep-research.ts');
        (globalThis as any).executeToolAsync = async (_t: string, { query }: any) =>
            ({ results: query === 'one' ? [null, { url: 'x' }, { url: 'x', title: 'T', snippet: 'evidence' }] : [{ url: 'x' }] });
        const r = await _drSearch(['one', 'two'], new Set());
        expect(r).toEqual([{ url: 'x', title: 'T', snippet: 'evidence', hits: 2 }]);
    });
});

// codex N25: a page whose first read failed was marked visited before the read, so the same source in a later search result was skipped for ever.
describe('deep research retries a source whose read failed', () => {
    it('reads the page again when a later round finds it, once; a page that keeps failing is not retried again', async () => {
        const { runDeepResearch } = await import('../deep-research.ts');
        const G = globalThis as any; const fetches: string[] = [];
        G.activePlaceholder = null; G.validateOutput = undefined;
        G.callLLMComplete = async (_p: string, { label }: any) => label === 'research:plan' ? '{"sub_questions":["a"],"key_topics":["t"],"success_criteria":"s"}'
            : label === 'research:queries' ? JSON.stringify(['query ' + Math.random()])
            : label === 'research:extract' ? 'The page says something relevant to the goal.' : 'Report body.\nGAPS: still open';
        G.executeToolAsync = async (tool: string, a: any) => {
            if (tool === 'web_search') return { results: [{ url: 'http://flaky.test/a', title: 'flaky', snippet: 's' }, { url: 'http://dead.test/b', title: 'dead', snippet: 's' }] };
            fetches.push(a.url);
            if (a.url.includes('dead')) return { error: 'HTTP 500' };
            return fetches.filter(u => u === a.url).length === 1 ? { error: 'HTTP 503' } : { content: 'x'.repeat(400) };
        };
        await runDeepResearch('what is it', { max_rounds: 4 });
        expect(fetches.filter(u => u.includes('flaky')).length).toBe(2);    // failed once, read again, then it is a source and is not read a third time
        expect(fetches.filter(u => u.includes('dead')).length).toBe(2);     // one more chance, then a skip
    });
});

// codex N26: a report built from search snippets alone listed zero sources.
describe('deep research counts snippet-only sources apart', () => {
    it('a page that could not be read is still a source of the report, listed as snippet-only, and the saved header says so', async () => {
        const { runDeepResearch } = await import('../deep-research.ts');
        const G = globalThis as any; const written: string[] = [];
        G.activePlaceholder = null; G.validateOutput = undefined; G.agentWriteFile = async (_p: string, c: string) => { written.push(c); };
        G.callLLMComplete = async (_p: string, { label }: any) => label === 'research:plan' ? '{"sub_questions":["a"],"key_topics":["t"],"success_criteria":"s"}'
            : label === 'research:queries' ? '["query one"]' : label === 'research:extract' ? 'relevant text' : 'Report citing http://only.test/snippet.\nGAPS: none';
        G.executeToolAsync = async (tool: string) => tool === 'web_search' ? { results: [{ url: 'http://only.test/snippet', title: 'T', snippet: 'a useful snippet' }] } : { error: 'HTTP 403' };
        const r = await runDeepResearch('what is it', { max_rounds: 2 });
        expect(r.sources).toEqual([]);
        expect(r.snippet_sources).toEqual(['http://only.test/snippet']);
        expect(written[0]).toMatch(/0 sources read, 1 more known from search snippets only/);
    });
});

// Agy harness review 4.7: Stop ends the run before it spends more calls or writes a report.
describe('deep research after Stop', () => {
    it('does not search, synthesise or save once the turn was stopped', async () => {
        const { runDeepResearch } = await import('../deep-research.ts');
        const { setActiveAbortController } = await import('../state.ts');
        const ctrl = new AbortController(); setActiveAbortController(ctrl);
        const g: any = globalThis; const calls: string[] = [];
        g.callLLMComplete = async (_p: string, o: any) => { calls.push(o?.label); if (o?.label === 'research:plan') { ctrl.abort(); return '{"sub_questions":["a"]}'; } return '["q1"]'; };
        g.executeToolAsync = async (t: string) => { calls.push(t); return { results: [] }; };
        let wrote = false; g.agentWriteFile = async () => { wrote = true; };
        const out: any = await runDeepResearch('what is x');
        setActiveAbortController(null);
        expect(out.error).toMatch(/stopped/);
        expect(calls).toEqual(['research:plan']);   // nothing after the plan
        expect(wrote).toBe(false);
    });
});

describe('deep research: Stop while a page is being fetched', () => {
    it('makes no extraction request for it (review of 86b08bf)', async () => {
        const { runDeepResearch } = await import('../deep-research.ts');
        const { setActiveAbortController } = await import('../state.ts');
        const ctrl = new AbortController(); setActiveAbortController(ctrl);
        const g: any = globalThis; const labels: string[] = [];
        g.callLLMComplete = async (_p: string, o: any) => { labels.push(o?.label); return o?.label === 'research:plan' ? '{"sub_questions":["a"]}' : '["q1"]'; };
        g.executeToolAsync = async (t: string) => {
            if (t === 'web_search') return { results: [{ url: 'https://x.test/a', title: 'A', snippet: 's' }] };
            ctrl.abort();                                              // Stop arrives while the page is fetched
            return { content: 'long page text '.repeat(100) };
        };
        g.agentWriteFile = async () => {};
        await runDeepResearch('what is x');
        setActiveAbortController(null);
        expect(labels).not.toContain('research:extract');
    });
});
