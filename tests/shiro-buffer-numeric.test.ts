// The sandbox Buffer had 11 of Node's 52 numeric read/write methods (`writeUInt32LE`, the usual way to write a WAV or BMP header, was a TypeError).
// Every one is checked against the real node:buffer on random values and offsets: same value, same bytes, same error code.
import { describe, it, expect } from 'vitest';
import { Buffer as NodeBuffer } from 'node:buffer';
import { createFakeBuffer } from '../shiro/node-compat/buffer';

const Fake: any = createFakeBuffer();
let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const names = Object.getOwnPropertyNames(Object.getPrototypeOf(NodeBuffer.alloc(1))).filter(n => /^(read|write)(U?Int|Float|Double|BigU?Int64)/i.test(n));

describe('Buffer numeric accessors match node:buffer', () => {
    it('has every read*/write* method Node has', () => {
        const have = (b: any) => new Set(Object.getOwnPropertyNames(Object.getPrototypeOf(b)).concat(Object.getOwnPropertyNames(Object.getPrototypeOf(Object.getPrototypeOf(b)))));
        const mine = have(Fake.alloc(1));
        const missing = Object.getOwnPropertyNames(Object.getPrototypeOf(NodeBuffer.alloc(1))).filter(n => /^(read|write)(U?Int|Float|Double|BigU?Int64)/i.test(n) && !mine.has(n));
        expect(missing).toEqual([]);
    });
    it('gives Node\'s value, bytes and error code for 40 random calls of each', () => {
        const bad: string[] = [];
        for (const n of names) {
            const isW = n.startsWith('write'), nm = n.replace(/^(read|write)/, ''), big = /Big/.test(n), signed = /^(Int|BigInt)/.test(nm), flt = /Float|Double/.test(nm);
            const varLen = /^U?Int(LE|BE)$/i.test(nm), bits = /8/.test(nm) ? 8 : /16/.test(nm) ? 16 : /32/.test(nm) ? 32 : 64;
            for (let k = 0; k < 40; k++) {
                const pre = Array.from({ length: 16 }, () => Math.floor(rnd() * 256)), off = Math.floor(rnd() * 14), len = 1 + Math.floor(rnd() * 6);
                const nb = NodeBuffer.from(pre), fb = Fake.from(pre);
                let val: any = flt ? Math.fround((rnd() - 0.5) * 1e6) : big ? BigInt(Math.floor(rnd() * 2 ** 40)) * (signed && rnd() < 0.5 ? -1n : 1n)
                    : varLen ? Math.floor(rnd() * 2 ** (8 * len - (signed ? 1 : 0))) * (signed && rnd() < 0.5 ? -1 : 1)
                    : Math.floor(rnd() * 2 ** (bits - (signed ? 1 : 0))) * (signed && rnd() < 0.5 ? -1 : 1);
                if (nm.startsWith('Double')) val = (rnd() - 0.5) * 1e12;
                const call = (b: any) => { try { return isW ? (varLen ? b[n](val, off, len) : b[n](val, off)) : (varLen ? b[n](off, len) : b[n](off)); } catch (e: any) { return 'ERR:' + e.code; } };
                const a = call(nb), c = call(fb);
                if (!(Object.is(a, c) && Buffer.compare(nb, Buffer.from(fb)) === 0)) { bad.push(`${n}(${val},${off},${len}) node=${a} fake=${c}`); break; }
            }
        }
        expect(bad).toEqual([]);
    });
});

describe('Buffer search and printing match node:buffer', () => {
    const cases: Array<[string, any[]]> = [['hello hello', ['l']], ['hello hello', ['lo h']], ['hello hello', ['l', 4]], ['hello hello', ['l', -3]], ['hello', ['']], ['hello', ['z']], ['héllo', ['é']], ['hello hello', [108]], ['hello hello', ['ll', 'utf8']]];
    it('indexOf, lastIndexOf and includes give Node\'s answer for strings, numbers and Buffers', () => {
        for (const [hay, args] of cases) for (const m of ['indexOf', 'lastIndexOf', 'includes']) {
            const a = (NodeBuffer.from(hay) as any)[m](...args), b = (Fake.from(hay) as any)[m](...args);
            expect(b, `${m} ${JSON.stringify([hay, args])}`).toBe(a);
        }
        expect(Fake.from('hello').indexOf(Fake.from('ll'))).toBe(2);
    });
    it('console.log shows <Buffer ..> as Node does, with the 50-byte cut', async () => {
        const { inspect } = await import('node-inspect-extracted');
        for (const n of [0, 3, 50, 51, 52]) expect(inspect(Fake.alloc(n, 7))).toBe(inspect(NodeBuffer.alloc(n, 7)));
    });
});

describe('Buffer.alloc fill', () => {
    it('repeats a string or Buffer fill and takes a number mod 256, as Node does', () => {
        for (const args of [[5, 'ab'], [3, 'ab', 'utf8'], [4, 'ff', 'hex'], [4, 258], [3, NodeBuffer.from([1, 2])], [2, ''], [3]] as any[])
            expect([...Fake.alloc(...args)], JSON.stringify(args)).toEqual([...NodeBuffer.alloc(...args)]);
    });
});
