// What run_workers tells the director about files: applied, partly written, or not applied. A blocked worker's edits are not applied, and the report must say so.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { KEYS } from '../storage-keys.ts';
import { enabledTools } from '../config.ts';

const W = window as any;
beforeAll(async () => { await import('../llm-loops.ts'); await import('../workers.ts'); });
beforeEach(() => {
    localStorage.clear();
    W.mainAgentRole = null;
    localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|test-model']));
    localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
    enabledTools.add('write_file');   // a worker may use only the tools that are on: without it nothing is staged and these tests pass for nothing
});

const reply = (msg: any) => new Response(JSON.stringify({ choices: [{ message: msg }], usage: { prompt_tokens: 5, completion_tokens: 5 } }), { status: 200, headers: { 'content-type': 'application/json' } });
const write = (path: string) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + path, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path, content: `text of ${path}` }) } }] });
const say = (content: string) => ({ role: 'assistant', content });
/** Each worker's replies, picked by the "TASK-<id>" in its request. */
function script(replies: Record<string, any[]>) {
    W.fetch = async (url: any, init: any) => {
        if (!String(url).includes('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
        const id = Object.keys(replies).find(k => String(init.body).includes(`TASK-${k}`))!;
        const next = replies[id].shift() ?? say('STATUS: complete');
        if (next instanceof Response) return next;
        return reply(next);
    };
}
const run = (...ids: string[]) => W.executeWorkers({ agents: ids.map(id => ({ id, role: 'coder', task: `TASK-${id}: write the file` })) });

describe('run_workers file report', () => {
    it('reports a finished worker\'s file as applied although a blocked sibling staged it too', async () => {
        script({ good: [write('shared-1.txt'), say('Done.\nSTATUS: complete')], bad: [write('shared-1.txt'), say('Stuck.\nSTATUS: blocked — x')] });
        const out = await run('good', 'bad');
        expect(out.applied).toEqual(['shared-1.txt']);
        expect(out.incomplete).toBeUndefined();
        expect(await W.agentReadFile('shared-1.txt')).toBe('text of shared-1.txt');
    });

    it.each([
        ['declares itself blocked', say('Stuck.\nSTATUS: blocked — x'), 'own-1.txt'],
        ['ends on a failure sentinel', say('*(stopped: test)*'), 'own-2.txt'],
    ])('names the files of a worker that %s, and warns of a repeat', async (_how, ending, path) => {
        script({ bad: [write(path), ending] });
        const first = await run('bad');
        expect(first.blocked[0].not_applied).toEqual([path]);
        expect(first.applied).toEqual([]);
        expect(first.warning).toContain('not_applied');
        expect(first.warning).not.toContain('incomplete');
        expect(await W.agentReadFile(path).catch(() => null)).toBeNull();
        script({ bad: [write(path), ending] });
        expect((await run('bad')).loop_warning).toContain(path);
    });

    it('recognises a context overflow in another provider\'s words and blocks the identical call', async () => {
        const overflow = () => new Response(JSON.stringify({ error: { message: 'prompt is too long: 250000 tokens > 200000 maximum' } }), { status: 400, headers: { 'content-type': 'application/json' } });
        script({ big: Array.from({ length: 12 }, overflow) });
        const first = await run('big');
        expect(first.blocked[0].reason).toMatch(/Context window overflow/);
        expect((await run('big')).error).toMatch(/Blocked: identical run_workers call/);
    }, 30_000);

    // The worker loop lacked the main loop's caps: a model that only failed, or only returned cut-off replies, ran all 30 steps.
    it('ends a worker after ten failed calls with nothing achieved, as blocked', async () => {
        const fail = (i: number) => ({ role: 'assistant', content: null, tool_calls: [{ id: 'f' + i, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: '', content: 'x' + i }) } }] });
        const replies = Array.from({ length: 30 }, (_, i) => fail(i));
        script({ bad: replies });
        const out = await run('bad');
        expect(out.blocked[0].reason).toContain('consecutive tool failures');
        expect(replies.length).toBe(20);
    });

    it('takes back what an aborted worker had written: it did not finish', async () => {
        let asked = 0;
        W.fetch = async (url: any) => {
            if (!String(url).includes('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
            const first = asked++ === 0;
            return new Response(JSON.stringify({ choices: [{ message: first ? write('half.txt') : say('half a sent'), finish_reason: first ? 'tool_calls' : 'length' }] }), { headers: { 'content-type': 'application/json' } });
        };
        const out = await run('half');
        expect(out.blocked[0].not_applied).toEqual(['half.txt']);
        expect(await W.agentReadFile('half.txt').catch(() => null)).toBeNull();
    });

    it('runs a call the worker wrote as text', async () => {
        script({ txt: [say('[[{"name":"write_file","parameters":{"path":"typed.txt","content":"typed"}}]]'), say('Done.\nSTATUS: complete')] });
        await run('txt');
        expect(await W.agentReadFile('typed.txt')).toBe('typed');
    });

    it('counts calls written as text against the same cap', async () => {
        const many = JSON.stringify([Array.from({ length: 25 }, (_, i) => ({ name: 'write_file', parameters: { path: `t${i}.txt`, content: 'x' } }))]);
        script({ txtmany: [say(many), say('STATUS: complete')] });
        expect((await run('txtmany')).applied).toHaveLength(20);
    });

    it('runs only the first 20 calls of a reply and keeps no more in history', async () => {
        const many = { role: 'assistant', content: null, tool_calls: Array.from({ length: 25 }, (_, i) => write(`m${i}.txt`).tool_calls[0]) };
        let second: any;
        W.fetch = async (url: any, init: any) => {
            if (!String(url).includes('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
            const body = JSON.parse(init.body);
            if (!body.messages.some((m: any) => m.role === 'tool')) return reply(many);
            second = body; return reply(say('STATUS: complete'));
        };
        const out = await run('many');
        expect(out.applied).toHaveLength(20);
        expect(second.messages.find((m: any) => m.tool_calls).tool_calls).toHaveLength(20);
        expect(second.messages.filter((m: any) => m.role === 'tool')).toHaveLength(20);
    });

    it('a blocked worker is not reported as having written its staged files', async () => {
        script({ blk: [{ role: 'assistant', content: null, tool_calls: [{ id: 'w1', type: 'function', function: { name: 'write_file', arguments: '{"path":"b.txt","content":"x"}' } }] }, say('STATUS: blocked\nNOTE: cannot go on')] });
        const out = await run('blk');
        expect(out.agents[0].wrote).toEqual([]);
        expect(out.blocked[0].not_applied).toEqual(['b.txt']);
    });

    it('keeps a rewritten file in history as a diff', async () => {
        const big = Array.from({ length: 300 }, (_, i) => `line ${i} of the file, long enough to matter`).join('\n');
        const put = (id: string, content: string) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'big.txt', content }) } }] });
        const replies = [put('w1', big), put('w2', big.replace('line 7 ', 'LINE 7 ')), say('STATUS: complete')];
        let last: any;
        W.fetch = async (url: any, init: any) => {
            if (!String(url).includes('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
            last = JSON.parse(init.body); return reply(replies.shift() ?? say('STATUS: complete'));
        };
        await run('rw');
        const second = last.messages.flatMap((m: any) => m.tool_calls ?? []).find((t: any) => t.id === 'w2');
        expect(second.function.arguments.length).toBeLessThan(2000);
        expect(JSON.parse(second.function.arguments).content).toMatch(/LINE 7 of the file/);   // against the staged first write: the file is not in the workspace yet
    });

    it('ends a worker after four cut-off replies in a row', async () => {
        let asked = 0;
        W.fetch = async (url: any) => {
            if (!String(url).includes('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
            asked++;
            return new Response(JSON.stringify({ choices: [{ message: say('half a sent'), finish_reason: 'length' }] }), { headers: { 'content-type': 'application/json' } });
        };
        const out = await run('long');
        expect(asked).toBe(4);
        expect(out.blocked[0].reason).toContain('replies in a row were discarded');   // aborted: blocked, not partly done
    });
});

describe('disabled tools', () => {
    it('a headless run adds no writer of its own when both named writers are disabled', async () => {
        const { headlessWriteTools } = await import('../headless-runner.ts');
        expect(headlessWriteTools([])).toEqual(['write_file', 'replace_in_file', 'apply_patch']);
        expect(headlessWriteTools(['write_file'])).toEqual(['replace_in_file', 'apply_patch']);
        expect(headlessWriteTools(['write_file', 'replace_in_file', 'execute_code'])).toEqual([]);
    });

    it('a worker is not offered a tool that is off', async () => {
        enabledTools.delete('write_file');
        let offered: string[] = [];
        W.fetch = async (url: any, init: any) => {
            if (!String(url).includes('/chat/completions')) return new Response('{}', { headers: { 'content-type': 'application/json' } });
            offered = (JSON.parse(init.body).tools ?? []).map((t: any) => t.function.name);
            return reply(say('STATUS: complete'));
        };
        await run('ro');
        expect(offered.length).toBeGreaterThan(0);
        expect(offered).not.toContain('write_file');
    });
});
