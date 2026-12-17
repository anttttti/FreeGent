// Agy harness review of 2026-12-05 (bench/notes/2026_12_05_v1.01_harnessreview_agy.md): request pipeline and prompt sections.
import { describe, it, expect } from 'vitest';
import { estimateTokens } from '../config.ts';

describe('3.3 estimateTokens', () => {
    it('counts a base64 image as about a thousand tokens, not by its length', () => {
        const mb = 'data:image/jpeg;base64,' + 'A'.repeat(1_000_000);
        const t = estimateTokens([{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: mb } }] }]);
        expect(t).toBeGreaterThan(900); expect(t).toBeLessThan(1500);
    });
    it('counts text as before, and takes undefined', () => {
        expect(estimateTokens('x'.repeat(400))).toBe(Math.ceil(402 / 4));
        expect(estimateTokens(undefined)).toBe(0);
    });
});

import { vi, beforeAll, beforeEach } from 'vitest';
import { NULL_RENDER_ADAPTER } from '../render-adapter.ts';
import { buildChatPayload } from '../payload-builder.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../llm-shared.ts'); });
beforeEach(() => { localStorage.clear(); localStorage.setItem('fg_openai_context', '60000'); localStorage.setItem('fg_retry_mode', 'fixed'); localStorage.setItem('fg_retry_fixed_ms', '120000'); });
const VLLM = { provider: 'vllm', url: 'http://vllm.test/v1/chat/completions', model: 'm', key: '' };
const PREFIX = { system: 'SYS', tools: [] as any[] };
const serve = () => { const bodies: any[] = []; W.fetch = vi.fn(async (_u: string, init: any) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ choices: [{ message: { content: 'GOAL: x' } }], usage: {} }), { status: 200, headers: { 'content-type': 'application/json' } }); }); return bodies; };

describe('2.1 / 2.2 compaction', () => {
    it('with thinking off, a vLLM request still carries preserve_thinking, so the server\'s cached prefix is not re-rendered', () => {
        const p: any = buildChatPayload(VLLM as any, { messages: [{ role: 'user', content: 'x' }], tools: null, maxTokens: 100, stream: false, thinkingBudget: 0, preserveThinking: true } as any);
        expect(p.chat_template_kwargs).toEqual({ enable_thinking: false, preserve_thinking: true });
    });
    it('a last step with more parallel calls than the tail holds keeps the whole step, calls and results', async () => {
        serve();
        const h: any[] = [{ role: 'user', content: 'Task.' }];
        for (let i = 0; i < 4; i++) { h.push({ role: 'assistant', content: null, tool_calls: [{ id: `o${i}`, type: 'function', function: { name: 'read_file', arguments: '{"path":"a"}' } }] }); h.push({ role: 'tool', tool_call_id: `o${i}`, name: 'read_file', content: 'old' }); }
        const ids = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'];
        h.push({ role: 'assistant', content: null, tool_calls: ids.map(id => ({ id, type: 'function', function: { name: 'read_file', arguments: '{"path":"b"}' } })) });
        for (const id of ids) h.push({ role: 'tool', tool_call_id: id, name: 'read_file', content: 'new ' + id });
        const out = await W.compactHistory(NULL_RENDER_ADAPTER, VLLM, W.createSession({ workflowMode: true }), h, PREFIX);
        const call = out.find((m: any) => m.role === 'assistant' && m.tool_calls?.length === 7);
        expect(call).toBeTruthy();
        expect(out.filter((m: any) => m.role === 'tool').map((m: any) => m.tool_call_id)).toEqual(ids);
    });
    it('a history that ends on a reply with unanswered calls is not given a continue note after them', async () => {
        serve();
        const h: any[] = [{ role: 'user', content: 'Task.' }, { role: 'assistant', content: 'ok', tool_calls: undefined }];
        h.push({ role: 'user', content: 'More.' });
        h.push({ role: 'assistant', content: null, tool_calls: [{ id: 'u1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] });
        const out = await W.compactHistory(NULL_RENDER_ADAPTER, VLLM, W.createSession({ workflowMode: true }), h, PREFIX);
        out.forEach((m: any, i: number) => { if (m.role === 'assistant' && m.tool_calls?.length) expect(out[i + 1]?.role).toBe('tool'); });
    });
});

describe('3.1 the system prompt starts with what does not change', () => {
    it('the browser-bridge block no longer opens it, and two prompts that differ only in that block share their start', async () => {
        const { buildSystemPrompt } = await import('../system-prompt.ts');
        const savedBridge = W.browserPromptGuidance;
        let a: string, b: string;
        try {
            W.browserPromptGuidance = () => 'BROWSER-BRIDGE-BLOCK';
            a = buildSystemPrompt();
            W.browserPromptGuidance = () => 'BROWSER-BRIDGE-BLOCK changed after a page action';
            b = buildSystemPrompt();
        } finally { W.browserPromptGuidance = savedBridge; }
        expect(a.startsWith('BROWSER-BRIDGE-BLOCK')).toBe(false);
        let i = 0; while (i < a.length && a[i] === b[i]) i++;
        expect(i).toBeGreaterThan(a.length * 0.5);   // everything before the volatile blocks is shared
    });
});

describe('3.2 triggered guidance has a shared budget', () => {
    it('gives the first skill, skips the ones that do not fit, and leaves them unmarked for a later turn', () => {
        const names = ['budget-a', 'budget-b', 'budget-c'];
        for (const n of names) W.skillsRegistry.set(n, { name: n, type: 'skill', body: `BODY-${n} ` + 'x'.repeat(4500), description: n, trigger_on_message_pattern: '' });
        try {
            W.currentTurnSkills.clear(); for (const n of names) W.currentTurnSkills.add(n);
            const g = W.buildTriggeredGuidance();
            expect(g).toContain('BODY-budget-a'); expect(g).not.toContain('BODY-budget-b');   // 4,500 + 4,500 > 8,000
            expect(W._reactiveFired.has('budget-b')).toBe(false);
            W.currentTurnSkills.clear(); W.currentTurnSkills.add('budget-b');
            expect(W.buildTriggeredGuidance()).toContain('BODY-budget-b');                       // next turn it fits
        } finally { for (const n of names) { W.skillsRegistry.delete(n); W._reactiveFired?.delete(n); } W.currentTurnSkills.clear(); }
    });
});

describe('2.5 a tool name that ends in </function>', () => {
    it('without call syntax stays the name (it became "list_files)")', async () => {
        const { streamOAICompat } = await import('../stream-decode.ts');
        const enc = new TextEncoder();
        const body = `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'list_files</function>', arguments: '{}' } }] } }] })}\n\ndata: [DONE]\n\n`;
        const resp: any = { ok: true, headers: new Headers({ 'content-type': 'text/event-stream' }), body: new ReadableStream({ start(c) { c.enqueue(enc.encode(body)); c.close(); } }) };
        const msg: any = await streamOAICompat(resp, () => {});
        expect(msg.tool_calls.map((t: any) => t.function.name)).toEqual(['list_files']);
    });
});

describe('5.3 _rewriteHunkCounts', () => {
    it('keeps a removed line that starts with "-- " and a blank context line without its space inside the hunk', async () => {
        const { _rewriteHunkCounts } = await import('../tools.ts');
        const patch = '--- a.sql\n+++ a.sql\n@@ -1,4 +1,3 @@\n select 1;\n--- old comment\n\n+-- new\n select 2;\n';
        const { patch: fixed } = _rewriteHunkCounts(patch);
        expect(fixed).toMatch(/@@ -1,4 \+1,4 @@/);           // 1 context + removed + blank + added... counted from the body, not cut at "--- old comment"
        expect(fixed.endsWith('\n')).toBe(true);
    });
});

describe('5.2 replace_in_file on a CRLF file', () => {
    it('matches a multi-line old_string written with \\n and keeps the file\'s line ends', async () => {
        const W2: any = window;
        await import('fake-indexeddb/auto');
        await import('../tools.ts');
        await W2.agentWriteFile('crlf.txt', 'one\r\ntwo  \r\n    three\r\n');
        W2._sessionToolFilter = null;
        const r = await W2.executeToolAsync('replace_in_file', { path: 'crlf.txt', old_string: 'one\ntwo\n', new_string: 'ONE\nTWO\n' }, null);
        expect(r.error).toBeUndefined();
        expect(await W2.agentReadFile('crlf.txt')).toBe('ONE\r\nTWO\r\n    three\r\n');   // the next line keeps its indentation
    });
});

describe('3.4 the code-first skill and the system prompt agree on local/', () => {
    it('the skill text no longer calls local/foo and foo the same file, and task-continuity keeps the log out of ledger.md', async () => {
        const { readFileSync } = await import('node:fs');
        const src = readFileSync('skills.ts', 'utf8');
        expect(src).not.toMatch(/"local\/foo" and "foo" are the same file/);
        expect(src).not.toMatch(/append a one-line entry/);
        expect(src).toMatch(/never to \\`ledger\.md\\`/);
    });
});

describe('review of c55d7d4: audio in the estimate', () => {
    it('an audio part\'s raw base64 is capped like an image', () => {
        const part = { type: 'input_audio', input_audio: { data: 'A'.repeat(1_000_000), format: 'wav' } };
        const t = estimateTokens([{ role: 'user', content: [{ type: 'text', text: 'hear' }, part] }]);
        expect(t).toBeLessThan(1500);
    });
});

describe('review of b0d3862', () => {
    it('a skill the person asked for by name is first in the turn\'s set, so a budget does not leave it out', async () => {
        const { applyTurnTriggers, forceSkillsNextTurn } = await import('../turn-context.ts');
        W.skillsRegistry.set('forced-probe', { name: 'forced-probe', type: 'skill', body: 'FORCED BODY', description: 'p', trigger_on_message_pattern: '' });
        W.skillsRegistry.set('auto-probe', { name: 'auto-probe', type: 'skill', body: 'AUTO BODY', description: 'a', trigger_on_message_pattern: 'zzprobe' });
        try {
            forceSkillsNextTurn(['forced-probe']);
            applyTurnTriggers({ rawText: 'zzprobe please' });
            expect([...W.currentTurnSkills].slice(0, 2)).toEqual(['forced-probe', 'auto-probe']);   // the automatic one fired too, and comes after
        } finally { W.skillsRegistry.delete('forced-probe'); W.skillsRegistry.delete('auto-probe'); }
    });
    it('a snapshot keeps the stamp of a file of the attached folder without listing it as a worker file', async () => {
        const { LazySnapshot } = await import('../workers.ts');
        const snap = new LazySnapshot([{ name: 'a.txt', size: 1, lastModified: 1 }], { stampsOnly: [{ name: 'local/b.txt', size: 2, lastModified: 7 }] });
        expect(snap.stampOf('local/b.txt')).toEqual({ size: 2, mtime: 7 });
        expect(snap.has('local/b.txt')).toBe(false); expect(snap.list().map(f => f.name)).toEqual(['a.txt']);
    });
    it('a compaction request is made without a trailing reply whose calls have no results', async () => {
        const bodies = serve();
        const h: any[] = [{ role: 'user', content: 'Task.' }, { role: 'assistant', content: null, tool_calls: [{ id: 'k1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'k1', name: 'read_file', content: 'r' }, { role: 'assistant', content: null, tool_calls: [{ id: 'k2', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }];
        await W.compactHistory(NULL_RENDER_ADAPTER, VLLM, W.createSession({ workflowMode: true }), h, PREFIX);
        const sent = bodies[0].messages;
        sent.forEach((m: any, i: number) => { if (m.role === 'assistant' && m.tool_calls?.length) expect(sent[i + 1]?.role).toBe('tool'); });
        expect(sent[sent.length - 1].content).toMatch(/summar/i);
    });
});

describe('review of cb33032: hunk counts', () => {
    it('a blank line between two hunks is a gap, not context; a blank context line inside a hunk is context', async () => {
        const { _rewriteHunkCounts } = await import('../tools.ts');
        const patch = '--- a.txt\n+++ a.txt\n@@ -1,2 +1,2 @@\n-one\n+uno\n two\n\n@@ -10,2 +10,2 @@\n-ten\n+diez\n eleven\n';
        const { patch: fixed, corrections } = _rewriteHunkCounts(patch);
        expect(corrections).toEqual([]);                                // the headers were right: nothing to correct
        expect(fixed).toBe(patch);
    });
    it('a replaced "-- i;" line followed by "++ i;" is not read as a file header', async () => {
        const { _rewriteHunkCounts } = await import('../tools.ts');
        const patch = '--- a.c\n+++ a.c\n@@ -1,2 +1,2 @@\n--- i;\n+++ i;\n x\n';
        expect(_rewriteHunkCounts(patch).corrections).toEqual([]);   // "-- i;" removed, "++ i;" added, one context line: the header is right
    });
});

describe('review of bd39fc1: /steer <text>', () => {
    it('steers with the text itself even when another message is queued, and says nothing is running otherwise', async () => {
        await import('../agent-core.ts');
        const { setAiJob } = await import('../state.ts');
        expect(W.steerWithText('use postgres').did).toBe('none');       // nothing is running
        const q = W.msgQueue;
        q.clear?.();
        setAiJob('turn');
        try {
            q.enqueue('an older message', 'queued', W.activeChatId);
            const r = W.steerWithText('use postgres');
            expect(r).toEqual({ did: 'composer', text: 'use postgres' });
            const head = q.getAll()[0];
            expect(head.text).toBe('use postgres'); expect(head.mode).toBe('steering');   // first in line, not the older one promoted
        } finally { setAiJob(''); q.clear?.(); }
    }, 30_000);   // the first import of agent-core is cold: under a full-suite run it passed 5 s
});

describe('review of 1b9363f: execute_code language text in the browser shell without Pyodide', () => {
    it('offers bash and javascript, and the prose does not name python as a language', async () => {
        await import('../tool-schemas.ts');
        const g = globalThis as any, hadWorker = 'Worker' in g, prev = g.Worker;
        g.Worker = g.Worker ?? function () {};
        try {
            localStorage.setItem('fg_sandbox_provider', 'wasm');
            const spec = W.buildOAITools(false, null).find((t: any) => t.function?.name === 'execute_code')?.function;
            expect(spec).toBeTruthy();
            const lang = spec.parameters.properties.language;
            expect(lang.enum).toEqual(['bash', 'javascript']);
            expect(lang.description).not.toMatch(/python/i);
            expect(spec.description).not.toMatch(/language "python"/);
        } finally { if (hadWorker) g.Worker = prev; else delete g.Worker; localStorage.removeItem('fg_sandbox_provider'); }
    });
});

describe('review of 86b08bf: the step-limit pause text', () => {
    it('says a call was not run only where one was dropped', async () => {
        const { _stepBudgetStopMessage } = await import('../llm-loops.ts');
        expect(await _stepBudgetStopMessage(50)).toMatch(/last requested tool call was not run/);
        const m = await _stepBudgetStopMessage(50, false);
        expect(m).toMatch(/reached its limit of 50 steps/); expect(m).not.toMatch(/was not run/);
    });
});
