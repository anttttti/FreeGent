// node:zlib in the shell was an identity stub (gzipSync(x) === x; gunzipSync of a real .gz returned the compressed bytes). Now: any deflate stream is read, valid streams are written.
// Checked both ways against node:zlib: Node reads what we write, we read what Node writes (every level, text and binary, empty, > 64 KiB, concatenated gzip members).
import { describe, it, expect } from 'vitest';
import * as nz from 'node:zlib';
import { Buffer as NB } from 'node:buffer';
import { createZlibModule } from '../shiro/node-compat/modules/zlib';
import { createFakeBuffer } from '../shiro/node-compat/buffer';
import { createStreamModule } from '../shiro/node-compat/modules/stream';

const FB: any = createFakeBuffer();
const stream = createStreamModule((s, e) => FB.from(s, e));
const z: any = createZlibModule(FB, () => stream);
let seed = 3; const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) / 2 ** 32;
const samples: Record<string, Uint8Array> = {
    empty: new Uint8Array(0), one: Uint8Array.of(65), text: NB.from('hello hello hello hello, the quick brown fox '.repeat(50)), unicode: NB.from('é€😀 日本語 '.repeat(100)),
    random: Uint8Array.from({ length: 5000 }, () => Math.floor(rnd() * 256)), big: Uint8Array.from({ length: 70000 }, (_, i) => (i * 7) & 255), zeros: new Uint8Array(100000),
};
const eq = (a: any, b: any) => expect(NB.compare(NB.from(a), NB.from(b))).toBe(0);

describe('zlib matches node:zlib', () => {
    for (const [name, data] of Object.entries(samples)) {
        it(`${name}: we read Node's gzip, zlib and raw deflate at every level`, () => {
            for (const level of [0, 1, 6, 9]) {
                eq(z.gunzipSync(nz.gzipSync(data, { level })), data);
                eq(z.inflateSync(nz.deflateSync(data, { level })), data);
                eq(z.inflateRawSync(nz.deflateRawSync(data, { level })), data);
                eq(z.unzipSync(nz.gzipSync(data, { level })), data); eq(z.unzipSync(nz.deflateSync(data, { level })), data);
            }
        });
        it(`${name}: Node reads what we write, and we read our own`, () => {
            eq(nz.gunzipSync(z.gzipSync(data)), data); eq(nz.inflateSync(z.deflateSync(data)), data); eq(nz.inflateRawSync(z.deflateRawSync(data)), data);
            eq(z.gunzipSync(z.gzipSync(data)), data);
        });
    }
    it('strings, concatenated gzip members, and the errors a bad input gives', () => {
        eq(z.gzipSync('héllo'), z.gzipSync(NB.from('héllo')));
        eq(z.gunzipSync(NB.concat([nz.gzipSync('ab'), nz.gzipSync('cd')])), 'abcd');
        for (const [fn, bad] of [['gunzipSync', 'not gzip data'], ['inflateSync', 'not zlib data']] as const) {
            let a: any, b: any; try { (nz as any)[fn](bad); } catch (e) { a = e; } try { z[fn](bad); } catch (e) { b = e; }
            expect(b.code).toBe(a.code); expect(b.message).toBe(a.message);
        }
        expect(() => z.gunzipSync(nz.gzipSync('hello').subarray(0, 12))).toThrow();
        expect(z.crc32('hello')).toBe((nz as any).crc32('hello'));
    });
    it('callback forms and the Transform streams round-trip', async () => {
        const gz: Buffer = await new Promise((res, rej) => z.gzip('stream me', (e: any, r: any) => e ? rej(e) : res(r)));
        expect(nz.gunzipSync(gz).toString()).toBe('stream me');
        const chunks: any[] = []; const g = z.createGzip(); g.on('data', (c: any) => chunks.push(c));
        await new Promise<void>(r => { g.on('end', () => r()); g.write('part one, '); g.end('part two'); });
        expect(nz.gunzipSync(NB.concat(chunks.map(c => NB.from(c)))).toString()).toBe('part one, part two');
    });
    it('brotli is refused, not faked', () => { expect(() => z.brotliCompressSync('x')).toThrow(/not implemented/); });
    it('stops a decompression bomb at 256 MB instead of allocating it', () => {
        const bomb = nz.gzipSync(Buffer.alloc(300 * 1024 * 1024));   // 300 MB of zeros: some hundred KB compressed
        expect(bomb.length).toBeLessThan(1_000_000);
        expect(() => z.gunzipSync(bomb)).toThrow(/256 MB/);
    }, 60_000);
    it('the 256 MB bound covers all members of a gzip file together', () => {
        const member = nz.gzipSync(Buffer.alloc(100 * 1024 * 1024));
        expect(() => z.gunzipSync(Buffer.concat([member, member, member]))).toThrow(/256 MB/);
    }, 60_000);
});
