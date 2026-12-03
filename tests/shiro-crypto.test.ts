import { describe, it, expect } from 'vitest';
import { createHmac as nodeHmac, createHash as nodeHash, pbkdf2Sync as nodePbkdf2 } from 'node:crypto';
import { createCryptoModule } from '../shiro/node-compat/modules/crypto';
import { sha256 as sha256sync } from '../shiro/commands/checksums';
import { sha1sync, md5sync } from '../shiro/commands/jseval/crypto';
import { createFakeBuffer } from '../shiro/node-compat/buffer';

// Night exploration N011-N013: the shell's crypto returned digests it did not compute, kept the caller's buffer instead of its bytes, and ignored fill ranges.
const FB = createFakeBuffer();
const c: any = createCryptoModule({ sha256sync, sha1sync, md5sync, FakeBuffer: FB } as any);

describe('shell crypto', () => {
    it('pbkdf2Sync equals Node\'s for every digest, long keys and several output blocks', () => {
        for (const d of ['sha1', 'sha256', 'sha384', 'sha512'])
            for (const [pw, salt, it, len] of [['password', 'salt', 1, 20], ['password', 'salt', 50, 64], ['p'.repeat(200), 'NaCl', 7, 100], ['', 'x', 3, 5]] as const)
                expect(Buffer.from(c.pbkdf2Sync(pw, salt, it, len, d)).toString('hex'), `${d} ${it} ${len}`).toBe(nodePbkdf2(pw, salt, it, len, d).toString('hex'));
    });
    it('sha384 and sha512 (and their HMACs) equal Node\'s, at every padding boundary', () => {
        for (const algo of ['sha384', 'sha512']) {
            for (const n of [0, 1, 3, 111, 112, 119, 120, 127, 128, 129, 255, 256, 1000]) {
                const text = 'q'.repeat(n);
                expect(c.createHash(algo).update(text).digest('hex'), `${algo} ${n}`).toBe(nodeHash(algo).update(text).digest('hex'));
            }
            for (const key of ['k', 'x'.repeat(128), 'y'.repeat(300)])
                expect(c.createHmac(algo, key).update('a message').digest('base64')).toBe(nodeHmac(algo, key).update('a message').digest('base64'));
        }
        expect(c.createHash('SHA-512').update('abc').digest('hex')).toBe(nodeHash('sha512').update('abc').digest('hex'));
    });
    it('md5 is the real MD5 (it was a 128-bit FNV hash), at every padding boundary, and randomInt stays in range', () => {
        for (const n of [0, 1, 3, 55, 56, 63, 64, 65, 119, 120, 1000])
            for (const enc of ['hex', 'base64'] as const)
                expect(c.createHash('md5').update('a'.repeat(n)).digest(enc)).toBe(nodeHash('md5').update('a'.repeat(n)).digest(enc));
        for (let i = 0; i < 200; i++) { const v = c.randomInt(3, 7); expect(v >= 3 && v < 7 && Number.isInteger(v)).toBe(true); }
        expect(() => c.randomInt(5, 5)).toThrow(/out of range/);
        for (let i = 0; i < 50; i++) { const v = c.randomInt(1e10); expect(v >= 0 && v < 1e10 && Number.isInteger(v)).toBe(true); }   // a range above 2**32 used to loop for ever
        expect(Math.max(...Array.from({ length: 200 }, () => c.randomInt(2 ** 40)))).toBeGreaterThan(2 ** 32);   // and uses the whole range
        expect(() => c.randomInt(2 ** 48)).toThrow(/out of range/);
    });
    it('HMAC matches Node for short, block-sized and long keys', () => {
        for (const algo of ['sha256', 'sha1']) for (const key of ['k', 'x'.repeat(64), 'y'.repeat(200)])
            expect(c.createHmac(algo, key).update('a message').update('!').digest('hex')).toBe(nodeHmac(algo, key).update('a message!').digest('hex'));
    });
    it('refuses a digest it cannot compute instead of inventing one', () => {
        expect(() => c.createHash('whirlpool')).toThrow(/not supported/);   // an unknown name used to get a made-up digest (D019)
        expect(() => c.createHmac('whirlpool', 'k')).toThrow(/Invalid digest/);
        expect(c.createHash('SHA256').update('abc').digest('hex')).toBe(nodeHash('sha256').update('abc').digest('hex'));
    });
    it('getHashes lists only what createHash accepts (review of 73d5912)', () => {
        for (const name of c.getHashes()) expect(() => c.createHash(name), name).not.toThrow();
    });
    it('hashes the bytes given to update(), not the buffer the caller goes on to reuse', () => {
        const buf = new Uint8Array([1, 2, 3]); const h = c.createHash('sha256'); h.update(buf); buf.fill(9);
        expect(h.digest('hex')).toBe(nodeHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex'));
    });
    it('and the same for the shell\'s Buffer, whose slice() is a view, whole or an offset slice (D019)', () => {
        for (const make of [() => FB.from([1, 2, 3]), () => FB.from([0, 1, 2, 3, 0]).subarray(1, 4)]) {
            const buf = make(); const h = c.createHash('sha256'); h.update(buf); buf.fill(9);
            expect(h.digest('hex')).toBe(nodeHash('sha256').update(new Uint8Array([1, 2, 3])).digest('hex'));
        }
    });
    it('timingSafeEqual compares the bytes of any buffer source, as node does (O013)', () => {
        const dv = (...b: number[]) => new DataView(new Uint8Array(b).buffer);
        expect(c.timingSafeEqual(dv(1, 2), dv(1, 3))).toBe(false);
        expect(c.timingSafeEqual(new Uint8Array([1, 2]).buffer, new Uint8Array([1, 2]).buffer)).toBe(true);
        expect(c.timingSafeEqual(new Float32Array([1.1]), new Float32Array([1.9]))).toBe(false);
        expect(() => c.timingSafeEqual(dv(1), dv(1, 2))).toThrow(RangeError);
        expect(() => c.timingSafeEqual('ab' as any, 'ab' as any)).toThrow(TypeError);
    });
    it('randomBytes may exceed 64 KiB, and randomFillSync fills only the range asked for', () => {
        expect(c.randomBytes(200_000).length).toBe(200_000);
        const b = new Uint8Array(200_000); c.randomFillSync(b, 100, 70_000);
        expect([...b.subarray(0, 100)].every(x => x === 0)).toBe(true);
        expect([...b.subarray(70_100)].every(x => x === 0)).toBe(true);
        expect([...b.subarray(100, 70_100)].some(x => x !== 0)).toBe(true);
        expect(() => c.randomFillSync(new Uint8Array(8), 9, 1)).toThrow(RangeError);   // outside the buffer: Node throws (D019)
        expect(() => c.randomFillSync(new Uint8Array(8), 4, 5)).toThrow(RangeError);
    });
    it('Buffer.concat of an empty list is empty whatever length is asked for', () => {
        expect(FB.concat([], 3).length).toBe(0);
        expect(FB.concat([FB.from([1])], 3).length).toBe(3);
    });
});
