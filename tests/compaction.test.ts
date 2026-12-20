// compaction.test.ts — compactHistory: the request repeats the main loop's prefix (system prompt,
// tools, messages) plus one instruction, with a small output cap; a vLLM context overflow is
// retried at once with a halved budget; the rebuilt history keeps anchor + summary + harness
// facts + a verbatim tail of complete tool-call pairs; a failed summary still shrinks history.
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { NULL_RENDER_ADAPTER } from '../render-adapter.ts';
import { buildRequestMessages } from '../payload-builder.ts';
import { parseContextOverflow } from '../retry.ts';

const W = window as any;
const EP = { provider: 'vllm', url: 'http://vllm.test/v1/chat/completions', model: 'm', key: '' };
const PREFIX = { system: 'MAIN SYSTEM PROMPT', tools: [{ type: 'function', function: { name: 'execute_code', parameters: {} } }] };

beforeAll(async () => {
    await import('../llm-loops.ts');
    await import('../llm-shared.ts');
});

beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('fg_openai_context', '60000');
    // Benchmark retry settings: any retry that used the global delay would stall this test.
    localStorage.setItem('fg_retry_mode', 'fixed');
    localStorage.setItem('fg_retry_fixed_ms', '120000');
});

function history(): any[] {
    const h: any[] = [{ role: 'user', content: 'Fix the bug in calc.py.' }];
    for (let i = 0; i < 8; i++) {
        h.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'execute_code', arguments: JSON.stringify({ code: `step ${i}` }) } }] });
        h.push({ role: 'tool', tool_call_id: `c${i}`, name: 'execute_code', content: JSON.stringify({ stdout: `out ${i}`, exit_code: 0 }) });
    }
    h.push({ role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'calc.py', content: 'x' }) } }] });
    h.push({ role: 'tool', tool_call_id: 'w1', name: 'write_file', content: JSON.stringify({ ok: true }) });
    return h;
}

function serve(replies: Array<{ status?: number; body: any }>) {
    const bodies: any[] = [];
    W.fetch = vi.fn(async (_u: string, init: any) => {
        bodies.push(JSON.parse(init.body));
        const r = replies.shift() ?? { body: { choices: [{ message: { content: 'GOAL: x' } }] } };
        return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'content-type': 'application/json' } });
    });
    return bodies;
}

const ok = (content: string) => ({ body: { choices: [{ message: { content } }], usage: {} } });

describe('compactHistory request', () => {
    it.each([
        ['moonmath', 'deepseek-v4.1-flash', 'none', 'fg_moonmath_key'],
        ['requesty', 'nvidia/nemotron-3.5-lightning-30b-a3b', 'none', 'fg_requesty_key'],
    ])('uses %s authentication and reasoning controls for compaction', async (provider, model, effort, keyName) => {
        localStorage.setItem(keyName, 'synthetic-compaction-key');
        const bodies = serve([ok('GOAL: fix calc.py\nNEXT: run tests')]);
        await W.compactHistory(NULL_RENDER_ADAPTER, W.specToEndpoint(`${provider}|${model}`),
            W.createSession({ workflowMode: true }), history(), PREFIX);
        expect(bodies[0]).toMatchObject({ model, reasoning_effort: effort, stream: false });
    });
    it('repeats the main prefix and appends one instruction, with a small output cap', async () => {
        const bodies = serve([ok('GOAL: fix calc.py\nNEXT: run tests')]);
        const h = history();
        const s = W.createSession({ workflowMode: true });
        await W.compactHistory(NULL_RENDER_ADAPTER, EP, s, h, PREFIX);
        const req = bodies[0];
        expect(req.messages[0]).toEqual({ role: 'system', content: PREFIX.system });
        expect(req.tools).toEqual(PREFIX.tools);
        expect(req.messages.slice(1, -1)).toEqual(buildRequestMessages(h, 'vllm'));
        expect(req.messages.at(-1).content).toMatch(/^Summarize this agent session/);
        expect(req.tool_choice).toBe('none');
        expect(req.max_tokens).toBeLessThanOrEqual(2000);
    });

    it('retries a vLLM overflow immediately with a halved budget', async () => {
        const overflow = { status: 400, body: { error: { message: "This model's maximum context length is 60000 tokens. However, you requested 2000 output tokens and your prompt contains at least 58001 input tokens, for a total of at least 60001 tokens." } } };
        const bodies = serve([overflow, ok('GOAL: fix calc.py')]);
        const s = W.createSession({ workflowMode: true });
        const t0 = Date.now();
        await W.compactHistory(NULL_RENDER_ADAPTER, EP, s, history(), PREFIX);
        expect(Date.now() - t0).toBeLessThan(5000);
        expect(bodies).toHaveLength(2);
        expect(bodies[1].max_tokens).toBe(Math.floor(bodies[0].max_tokens / 2));
    });
});

describe('the write receipt over repeated compactions (codex N32)', () => {
    it('keeps the count of paths it could not list: 104 writes say (+4 more) after the first compaction and after the second', async () => {
        const h: any[] = [{ role: 'user', content: 'Write the files.' }];
        for (let i = 0; i < 104; i++) {
            h.push({ role: 'assistant', content: null, tool_calls: [{ id: `w${i}`, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: `out/f${i}.txt`, content: 'x'.repeat(6000) }) } }] });   // big enough that the calls leave the exact tail
            h.push({ role: 'tool', tool_call_id: `w${i}`, name: 'write_file', content: JSON.stringify({ ok: true }) });
        }
        for (let i = 0; i < 30; i++) {   // later reads with big results push the last writes out of the exact tail, so only the receipt still knows them
            h.push({ role: 'assistant', content: null, tool_calls: [{ id: `r${i}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `in/r${i}.txt` }) } }] });
            h.push({ role: 'tool', tool_call_id: `r${i}`, name: 'read_file', content: JSON.stringify({ content: 'y'.repeat(6000) }) });
        }
        serve([ok('GOAL: write files'), ok('GOAL: write files')]);
        const first = await W.compactHistory(NULL_RENDER_ADAPTER, EP, W.createSession({ workflowMode: true }), h, PREFIX);
        const receipt = (hist: any[]) => /Files written this session: [^\n]*/.exec(JSON.stringify(hist).replace(/\\n/g, '\n'))?.[0] ?? '';
        expect(receipt(first)).toMatch(/\(\+4 more\)$/);
        const more = [...first, ...history().slice(1)];   // more work after it, in a second chat stretch
        const second = await W.compactHistory(NULL_RENDER_ADAPTER, EP, W.createSession({ workflowMode: true }), more, PREFIX);
        expect(receipt(second)).toMatch(/\(\+4 more\)$|\(\+\d+ more\)$/);
                expect(Number(/\(\+(\d+) more\)/.exec(receipt(second))?.[1])).toBeGreaterThanOrEqual(4);
    });
});

describe('compactHistory with a summary that hit the output limit', () => {
    it('keeps it, marks it as cut off, and says so in the step; the same text without the limit is not marked (codex N33)', async () => {
        const cut = { body: { choices: [{ message: { content: 'GOAL: fix calc.py\nNEXT: before changing' }, finish_reason: 'length' }], usage: {} } };
        serve([cut]);
        const adapter: any = { ...NULL_RENDER_ADAPTER };
        const out = await W.compactHistory(adapter, EP, W.createSession({ workflowMode: true }), history(), PREFIX);
        const text = JSON.stringify(out);
        expect(text).toContain('NEXT: before changing'); expect(text).toContain('cut off at the output limit');
        serve([ok('GOAL: fix calc.py\nNEXT: before changing')]);
        const out2 = await W.compactHistory(adapter, EP, W.createSession({ workflowMode: true }), history(), PREFIX);
        expect(JSON.stringify(out2)).not.toContain('cut off at the output limit');
    });
});

describe('compactHistory after a fallback to a smaller model', () => {
    it('fits the history to the new endpoint again: the summary budget is never negative', async () => {
        const model = (m: string, contextK: number) => ({ provider: 'custom', model: m, label: m, released: '', contextK, params: 0, media: ['text'], tools: true, thinking: false, note: '' });
        localStorage.setItem('fg_custom_models', JSON.stringify([model('big', 32), model('small', 4)]));
        localStorage.setItem('fg_main_models', JSON.stringify(['custom|big', 'custom|small']));
        localStorage.setItem('fg_openai_url', 'http://own.test/v1'); localStorage.setItem('fg_openai_key', 'k'); localStorage.setItem('fg_openai_context', '32000');
        localStorage.setItem('fg_retry_mode', 'exponential'); localStorage.removeItem('fg_retry_fixed_ms');
        const h = history(); for (let i = 0; i < 40; i++) h.push({ role: 'user', content: 'filler message number ' + i + ' '.repeat(1) + 'x'.repeat(2400) }, { role: 'assistant', content: 'ack ' + 'y'.repeat(2400) });
        const bodies = serve([{ status: 503, body: { error: { message: 'unavailable' } } }, ok('GOAL: summary')]);
        await W.compactHistory(NULL_RENDER_ADAPTER, W.specToEndpoint('custom|big'), W.createSession({ workflowMode: true }), h, PREFIX);
        expect(bodies.length).toBeGreaterThanOrEqual(2);
        const inner = (b: any) => typeof b.body === 'string' ? JSON.parse(b.body) : b;   // sent through the local-API proxy: the request is the wrapper's body
        const first = inner(bodies[0]), second = inner(bodies[1]);
        expect(first.messages.length).toBeGreaterThan(second.messages.length);   // the 4K endpoint got fewer messages
        expect(second.max_tokens).toBeGreaterThanOrEqual(256);
    });
});

describe('compactHistory after a fallback to another provider', () => {
    it('rebuilds the messages for the new provider: a framework message stays "system" only on NVIDIA', async () => {
        const model = (provider: string, m: string) => ({ provider, model: m, label: m, released: '', contextK: 32, params: 0, media: ['text'], tools: true, thinking: false, note: '' });
        localStorage.setItem('fg_custom_models', JSON.stringify([model('custom', 'own')]));
        localStorage.setItem('fg_main_models', JSON.stringify(['nvidia|nim-model', 'custom|own']));
        localStorage.setItem('fg_nvidia_key', 'k'); localStorage.setItem('fg_openai_url', 'http://own.test/v1'); localStorage.setItem('fg_openai_key', 'k');
        const h = history(); h.splice(3, 0, { role: 'system', content: 'framework reminder' });
        const bodies = serve([{ status: 503, body: { error: { message: 'unavailable' } } }, ok('GOAL: summary')]);
        await W.compactHistory(NULL_RENDER_ADAPTER, W.specToEndpoint('nvidia|nim-model'), W.createSession({ workflowMode: true }), h, PREFIX);
        const inner = (b: any) => typeof b.body === 'string' ? JSON.parse(b.body) : b;
        const mid = (b: any) => inner(b).messages.slice(1).filter((m: any) => m.role === 'system').length;
        expect(bodies.length).toBeGreaterThanOrEqual(2);
        expect(mid(bodies[0])).toBe(1);     // NVIDIA accepts it where it stands
        expect(mid(bodies[1])).toBe(0);     // a custom template does not: it went back as a <nudge> user message
        expect(JSON.stringify(inner(bodies[1]).messages)).toContain('<nudge>framework reminder</nudge>');
    });
});

describe('compactHistory result', () => {
    it('rebuilds anchor + summary with harness facts + a tail of complete tool pairs', async () => {
        serve([ok('GOAL: fix calc.py\nNEXT: run tests')]);
        const h = history();
        const s = W.createSession({ workflowMode: true });
        const ret = await W.compactHistory(NULL_RENDER_ADAPTER, EP, s, h, PREFIX);
        expect(ret[0].role).toBe('user');
        expect(ret[0].content).toContain('Fix the bug in calc.py.');   // anchor (pinned outside workflow mode)
        expect(ret[1].content).toMatch(/^\[SYSTEM: The conversation history above has been compacted/);
        expect(ret[1].content).toContain('GOAL: fix calc.py');
        expect(ret[1].content).toContain('Files written this session: calc.py');
        const tail = ret.slice(2);
        expect(tail.length).toBeGreaterThan(0);
        expect(tail[0].role).toBe('assistant');                  // starts at a tool call, not an orphan result
        expect(tail).toEqual(h.slice(h.length - tail.length));    // verbatim
    });

    it('a TASK_COMPLETE-style reply is just a summary — it never ends the task', async () => {
        serve([ok('TASK_COMPLETE:\nThe fix is done.')]);
        const s = W.createSession({ workflowMode: true });
        const ret = await W.compactHistory(NULL_RENDER_ADAPTER, EP, s, history(), PREFIX);
        expect(ret[1].content).toContain('The fix is done.');
    });

    it('a failed summary still shrinks history to anchor + stub + tail (no throw)', async () => {
        serve([ok('<tool_call>{"name":"execute_code"}</tool_call>')]);
        const h = history();
        const s = W.createSession({ workflowMode: true });
        const ret = await W.compactHistory(NULL_RENDER_ADAPTER, EP, s, h, PREFIX);
        expect(ret.length).toBeLessThan(h.length);
        expect(ret[1].content).toMatch(/summarizer failed/);
        expect(ret[1].content).toContain('Files written this session: calc.py');
    });
});

describe('parseContextOverflow — vLLM lower-bound wording', () => {
    it('halves the requested output instead of trusting "at least N"', () => {
        const e = new Error("maximum context length is 60000 tokens. However, you requested 16000 output tokens and your prompt contains at least 44001 input tokens, for a total of at least 60001 tokens.");
        expect(parseContextOverflow(e)).toBe(8000);
    });
    it('a "maximum context length" 400 without usable numbers still means compact, not a permanent rejection', () => {
        expect(parseContextOverflow(new Error('HTTP 400: maximum context length for this model is 4096 tokens, however you requested 5000 tokens (4000 in your prompt)'))).toBe(-1);
    });
    it('reports no headroom once the halved budget is tiny', () => {
        const e = new Error("maximum context length is 60000 tokens. However, you requested 300 output tokens and your prompt contains at least 59701 input tokens, for a total of at least 60001 tokens.");
        expect(parseContextOverflow(e)).toBe(0);
    });
});

// codex R237: a summary the endpoint served did not count as a success, so its next 429 got the one-hour "no success since the cooldown" penalty.
describe('compaction success and the shared cooldown state', () => {
    it('after a successful compaction the next 429 there is not the one-hour penalty', async () => {
        const { _markCooldown, getCooldownRemaining } = await import('../models/model-router.ts');
        const CLOUD = { provider: 'groq', url: 'https://api.groq.test/v1/chat/completions', model: 'r237-model', key: 'k' };
        _markCooldown(CLOUD, null, new Error('HTTP 429'));
        expect(getCooldownRemaining('groq|r237-model')).toBeGreaterThan(3000);   // no success yet: the penalty
        serve([ok('GOAL: x\nNEXT: y')]);
        await W.compactHistory(NULL_RENDER_ADAPTER, CLOUD, W.createSession({ workflowMode: true }), history(), PREFIX);
        _markCooldown(CLOUD, null, new Error('HTTP 429'));
        expect(getCooldownRemaining('groq|r237-model')).toBeLessThan(3000);
    });
});
