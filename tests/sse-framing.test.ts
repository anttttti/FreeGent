// codex report 8, cases 400, 402, 415: SSE framing and Content-Type handling.
import { describe, it, expect, vi } from 'vitest';
import { readSSE, SSEPayloads, decodeOAIResponse, nonStreamOAICompat } from '../stream-decode.ts';

const resp = (chunks: string[], contentType = 'text/event-stream') => {
    const enc = new TextEncoder(); let i = 0;
    return { headers: { get: () => contentType }, body: { getReader: () => ({
        read: async () => i < chunks.length ? { value: enc.encode(chunks[i++]), done: false } : { value: undefined, done: true },
        cancel: async () => {}, releaseLock: () => {} }) } };
};
const collect = async (chunks: string[]) => { const out: any[] = []; for await (const v of readSSE(resp(chunks))) out.push(v); return out; };
const ev = (o: any) => JSON.stringify(o);

describe('readSSE without a body stream (Safari < 14.1)', () => {
    it('parses the whole text, and a reply that never ends gives up at the idle limit instead of waiting for good (codex R332)', async () => {
        const text = (t: () => Promise<string>) => ({ headers: { get: () => 'text/event-stream' }, body: null, text: t });
        const out: any[] = [];
        for await (const v of readSSE(text(async () => `data: ${JSON.stringify({ a: 1 })}\n\ndata: [DONE]\n\n`))) out.push(v);
        expect(out).toEqual([{ a: 1 }]);
        vi.useFakeTimers();
        try {
            const gen = readSSE(text(() => new Promise<string>(() => {})));
            const first = gen.next().then(() => 'done', (e: any) => e.message);
            await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
            expect(await first).toBe('Stream idle timeout');
        } finally { vi.useRealTimers(); }
    });
});

describe('readSSE framing', () => {
    it('LF, CRLF and CR-only streams give the same events (415)', async () => {
        const body = (nl: string) => `data: ${ev({ a: 1 })}${nl}${nl}data: ${ev({ a: 2 })}${nl}${nl}data: [DONE]${nl}${nl}`;
        for (const nl of ['\n', '\r\n', '\r']) expect(await collect([body(nl)]), JSON.stringify(nl)).toEqual([{ a: 1 }, { a: 2 }]);
    });
    it('a CRLF split between two chunks is one break, not a break and an empty line', async () => {
        const out = await collect([`data: ${ev({ a: 1 })}\r`, `\n\r`, `\ndata: ${ev({ a: 2 })}\r\n\r\n`]);
        expect(out).toEqual([{ a: 1 }, { a: 2 }]);
    });
    it('several data lines of one event are joined (402)', async () => {
        const pretty = JSON.stringify({ choices: [{ delta: { content: 'hi' } }] }, null, 1).split('\n');
        const out = await collect([pretty.map(l => `data: ${l}`).join('\n') + '\n\n', 'data: [DONE]\n\n']);
        expect(out).toEqual([{ choices: [{ delta: { content: 'hi' } }] }]);
    });
    it('events without blank lines between them still stream, and comments and other fields are ignored', async () => {
        const out = await collect([`: keep-alive\nevent: message\nid: 7\ndata: ${ev({ a: 1 })}\ndata: ${ev({ a: 2 })}\n`, 'data: [DONE]\n']);
        expect(out).toEqual([{ a: 1 }, { a: 2 }]);
    });
    it('a last event without its break is delivered', async () => {
        expect(await collect([`data: ${ev({ a: 1 })}`])).toEqual([{ a: 1 }]);
    });
    it('the keep-alive data line and garbage do not stop the stream', async () => {
        expect(await collect([`data:\n\ndata: not json\n\ndata: ${ev({ a: 1 })}\n\n`])).toEqual([{ a: 1 }]);
    });
});

describe('SSEPayloads', () => {
    it('is usable line by line', () => {
        const p = new SSEPayloads();
        expect(p.line('data: {"a":')).toEqual([]);
        expect(p.line('data: 1}')).toEqual([{ a: 1 }]);
        expect(p.line('')).toEqual([]);
    });
});

describe('Content-Type', () => {
    it('is matched case-insensitively (400)', async () => {
        const r: any = resp([`data: ${ev({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`], 'Text/Event-Stream; charset=utf-8');
        const msg = await decodeOAIResponse(r, () => {});
        expect(msg.content).toBe('ok');
    });
});

describe('hermes C11: SSEPayloads stays linear and bounded', () => {
    it('200,000 lines that never form JSON take well under a second and do not pile up', async () => {
        const { SSEPayloads } = await import('../stream-decode.ts');
        const ev = new SSEPayloads();
        const warn = console.warn; console.warn = () => {};
        const t0 = performance.now();
        for (let i = 0; i < 200_000; i++) ev.line('data: ' + 'x'.repeat(50));
        console.warn = warn;
        expect(performance.now() - t0).toBeLessThan(1500);
        expect((ev as any).pending.length).toBeLessThanOrEqual(1000);
    });
    it('a JSON event over several lines is still assembled, and one on a single line still streams at once', async () => {
        const { SSEPayloads } = await import('../stream-decode.ts');
        const ev = new SSEPayloads();
        expect(ev.line('data: {"a":')).toEqual([]);
        expect(ev.line('data: 1}')).toEqual([{ a: 1 }]);
        expect(ev.line('data: {"b":2}')).toEqual([{ b: 2 }]);
    });
    it('the JSON string "[DONE]" is data, not the end of the stream; the bare marker still ends it', async () => {
        const { SSEPayloads } = await import('../stream-decode.ts');
        const ev = new SSEPayloads();
        expect(ev.line('data: "[DONE]"')).toEqual([]);
        expect(ev.line('')).toEqual([]);
        expect(ev.line('data: [DONE]')).toEqual(['[DONE]']);
    });
});

// codex R334: a tool-call index is a non-negative integer, never a property name of Object.prototype.
describe('streamed tool-call index', () => {
    it('"__proto__" does not reach Object.prototype, and the call still decodes', async () => {
        const { streamOAICompat } = await import('../stream-decode.ts');
        const chunk = { choices: [{ delta: { tool_calls: [{ index: '__proto__', id: 'c1', function: { name: 'list_files', arguments: '{}' } }] } }] };
        const msg: any = await streamOAICompat(resp([`data: ${ev(chunk)}\n\n`, 'data: [DONE]\n\n']), () => {});
        expect(({} as any).id).toBeUndefined();
        expect(msg.tool_calls.map((t: any) => [t.id, t.function.name])).toEqual([['c1', 'list_files']]);
    });
});

describe('readSSE with no line break', () => {
    it('stops a stream that sends over 2 MB without one, and keeps reading a long line that ends', async () => {
        await expect(collect(['data: ' + 'x'.repeat(1024 * 1024), 'x'.repeat(1024 * 1024 + 10)])).rejects.toThrow(/without a line break/);
        expect(await collect([`data: ${ev({ a: 1 })}`, '\n\ndata: [DONE]\n\n'])).toEqual([{ a: 1 }]);
    });
});

describe('nonStreamOAICompat with a body that stalls', () => {
    it('gives up at the idle limit', async () => {
        vi.useFakeTimers();
        try {
            const p = nonStreamOAICompat({ json: () => new Promise(() => {}) }, () => {}).then(() => 'done', (e: any) => e.message);
            await vi.advanceTimersByTimeAsync(5 * 60_000 + 1);
            expect(await p).toBe('Stream idle timeout');
        } finally { vi.useRealTimers(); }
    });
});

describe('nonStreamOAICompat body failures', () => {
    it('tags a body that died as a transport fault, and leaves a body that is not JSON alone', async () => {
        const { isTransient } = await import('../retry.ts');
        const died = new Error('weird body failure xyz');
        const e1: any = await nonStreamOAICompat({ json: () => Promise.reject(died) }, () => {}).catch((e: any) => e);
        expect(isTransient(e1)).toBe(true);
        const e2: any = await nonStreamOAICompat({ json: () => Promise.reject(new SyntaxError('Unexpected end of JSON input')) }, () => {}).catch((e: any) => e);
        expect(isTransient(e2)).toBe(false);
    });
});
