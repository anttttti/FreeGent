// The shell's streams (they were stubs: push dropped its chunk, pipe returned its target, Readable.from(...).on('data') never fired, pipeline called back without running)
// against node:stream: the same scenario on both, the same ordered log.
import { describe, it, expect } from 'vitest';
import * as nodeStream from 'node:stream';
import { Buffer as NodeBuffer } from 'node:buffer';
import { createStreamModule } from '../shiro/node-compat/modules/stream';
import { createFakeBuffer } from '../shiro/node-compat/buffer';

const FB: any = createFakeBuffer();
const mine: any = createStreamModule((s, enc) => FB.from(s, enc));
const show = (c: any) => typeof c === 'string' ? JSON.stringify(c) : c && c.length !== undefined && typeof c !== 'object' ? String(c) : ArrayBuffer.isView(c) ? `<${[...(c as any)].join(',')}>` : JSON.stringify(c);
const settle = () => new Promise(r => setTimeout(r, 30));

type Scenario = (S: any, log: (s: string) => void) => Promise<void> | void;
const scenarios: Record<string, Scenario> = {
    'Readable.from: data, end, close': (S, log) => { const r = S.Readable.from(['a', 'b', 'c']); r.on('data', (c: any) => log('data ' + show(c))); r.on('end', () => log('end')); r.on('close', () => log('close')); },
    'custom Readable pushing buffers, then setEncoding': (S, log) => {
        let n = 0; const r = new S.Readable({ read() { n++; if (n <= 3) this.push(String(n)); else this.push(null); } });
        r.setEncoding('utf8'); r.on('data', (c: any) => log('data ' + show(c))); r.on('end', () => log('end'));
    },
    'Readable.from objects keeps them whole': (S, log) => { const r = S.Readable.from([{ a: 1 }, [2], 3]); r.on('data', (c: any) => log('data ' + JSON.stringify(c))); r.on('end', () => log('end')); },
    'paused mode: readable + read()': (S, log) => {
        const r = new S.Readable({ read() {} }); r.push('x'); r.push('y'); r.push(null);
        r.on('readable', () => { let c; while ((c = r.read()) !== null) log('read ' + show(c)); }); r.on('end', () => log('end'));
    },
    'Writable: write order, drain-free finish': (S, log) => {
        const w = new S.Writable({ write(c: any, e: string, cb: Function) { log('write ' + show(c)); setTimeout(cb, 1); } });
        w.on('finish', () => log('finish')); log('ret ' + w.write('a')); log('ret ' + w.write('b')); w.end('c');
    },
    'Writable: final is called before finish': (S, log) => {
        const w = new S.Writable({ write(_c: any, _e: string, cb: Function) { cb(); }, final(cb: Function) { log('final'); cb(); } });
        w.on('finish', () => log('finish')); w.end('z');
    },
    'Writable: write after end is an error': (S, log) => { const w = new S.Writable({ write(_c: any, _e: string, cb: Function) { cb(); } }); w.on('error', (e: any) => log('error ' + e.code)); w.end(); w.write('x'); },
    'Transform with flush': (S, log) => {
        const t = new S.Transform({ transform(c: any, _e: string, cb: Function) { cb(null, c.toString().toUpperCase()); }, flush(cb: Function) { this.push('!'); cb(); } });
        t.on('data', (c: any) => log('data ' + c.toString())); t.on('end', () => log('end')); t.on('finish', () => log('finish')); t.write('ab'); t.write('cd'); t.end();
    },
    'PassThrough pipes one stream into another': (S, log) => {
        const out: string[] = []; const src = S.Readable.from(['1', '2']); const pt = new S.PassThrough(); const w = new S.Writable({ write(c: any, _e: string, cb: Function) { out.push(c.toString()); cb(); } });
        src.pipe(pt).pipe(w); w.on('finish', () => log('finish ' + out.join('+')));
    },
    'pipeline(source, transform, writable, cb)': (S, log) => {
        const out: string[] = [];
        S.pipeline(S.Readable.from(['a', 'b']), new S.Transform({ transform(c: any, _e: string, cb: Function) { cb(null, c.toString() + c.toString()); } }),
            new S.Writable({ write(c: any, _e: string, cb: Function) { out.push(c.toString()); cb(); } }), (e: any) => log('done ' + (e ? e.message : 'ok') + ' ' + out.join(',')));
    },
    'pipeline reports the first error': (S, log) => {
        S.pipeline(S.Readable.from(['a']), new S.Transform({ transform(_c: any, _e: string, cb: Function) { cb(new Error('boom')); } }), new S.Writable({ write(_c: any, _e: string, cb: Function) { cb(); } }), (e: any) => log('done ' + (e ? e.message : 'ok')));
    },
    'async iteration of a Readable': async (S, log) => { for await (const c of S.Readable.from(['p', 'q'])) log('it ' + show(c)); log('after'); },
    'stream/promises pipeline and finished': async (S, log) => {
        const w = new S.Writable({ write(c: any, _e: string, cb: Function) { log('w ' + c.toString()); cb(); } });
        await S.promises.pipeline(S.Readable.from(['m', 'n']), w); log('pipeline done');
        const r = S.Readable.from(['k']); r.resume(); await S.promises.finished(r); log('finished done');
    },
    'a Readable error reaches the error listener': (S, log) => { const r = new S.Readable({ read() { this.destroy(new Error('bad')); } }); r.on('error', (e: any) => log('error ' + e.message)); r.on('close', () => log('close')); r.resume(); },
};

describe('streams match node:stream', () => {
    for (const [name, run] of Object.entries(scenarios)) it(name, async () => {
        const a: string[] = [], b: string[] = [];
        await run(nodeStream, s => a.push(s)); await settle();
        await run(mine, s => b.push(s)); await settle();
        expect(b).toEqual(a);
        expect(a.length).toBeGreaterThan(0);
    });
    it('the data chunks of a string push are Buffers, as in Node', () => {
        let got: any; const r = new mine.Readable({ read() {} }); r.on('data', (c: any) => { got = c; }); r.push('hi');
        return settle().then(() => { expect(NodeBuffer.isBuffer(got) || got instanceof FB).toBe(true); expect([...got]).toEqual([104, 105]); });
    });
});

// readline over an input stream (createInterface ignored `input`: `readline.createInterface({ input: fs.createReadStream(f) })` never saw a line)
import * as nodeRl from 'node:readline';
import { createMiscModule } from '../shiro/node-compat/modules/misc';

const myRl: any = createMiscModule('readline', { ctx: {} as any, FakeBuffer: FB, fakeProcess: {}, fakeConsole: {}, getBuiltinModule: (n: string) => n === 'stream' ? mine : null, fileCache: new Map(), moduleCache: new Map(), requireModule: (() => null) as any });
const feed = (S: any, chunks: string[]) => S.Readable.from(chunks, { objectMode: false });
describe('readline over a stream matches node:readline', () => {
    const inputs: Record<string, string[]> = { 'lines split mid-line, CRLF and a last line without newline': ['one\ntw', 'o\r\nthree\n', 'four'], 'empty lines and a trailing newline': ['\n\na\n\n'], 'one chunk': ['x\ny\n'] };
    for (const [name, chunks] of Object.entries(inputs)) {
        it(`'line' and 'close': ${name}`, async () => {
            const run = async (S: any, rl: any) => { const log: string[] = []; const i = rl.createInterface({ input: feed(S, chunks) }); i.on('line', (l: string) => log.push('line ' + JSON.stringify(l))); i.on('close', () => log.push('close')); await settle(); return log; };
            expect(await run(mine, myRl)).toEqual(await run(nodeStream, nodeRl));
        });
        it(`for await: ${name}`, async () => {
            const run = async (S: any, rl: any) => { const log: string[] = []; for await (const l of rl.createInterface({ input: feed(S, chunks) })) log.push(JSON.stringify(l)); return log; };
            expect(await run(mine, myRl)).toEqual(await run(nodeStream, nodeRl));
        });
    }
    it('question takes the next line instead of a line event', async () => {
        const run = async (S: any, rl: any) => {
            const log: string[] = []; const i = rl.createInterface({ input: feed(S, ['name\nrest\n']) });
            i.on('line', (l: string) => log.push('line ' + l)); await new Promise<void>(r => i.question('? ', (a: string) => { log.push('answer ' + a); r(); })); await settle(); return log;
        };
        expect(await run(mine, myRl)).toEqual(await run(nodeStream, nodeRl));
    });
});
