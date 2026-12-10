import { describe, it, expect } from 'vitest';
import { gzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { gunzipSync, inflateRaw } from '../inflate.js';

describe('inflate fallback', () => {
    it('decodes gzip output (dynamic, fixed, stored)', () => {
        const big = new TextEncoder().encode(JSON.stringify({ a: Array.from({ length: 5000 }, (_, i) => ({ i, s: 'x'.repeat(i % 50) })) }));
        for (const input of [big, new TextEncoder().encode('hi'), new Uint8Array(0), new Uint8Array(randomBytes(70000))]) {
            for (const level of [0, 1, 9]) {
                expect(Buffer.from(gunzipSync(new Uint8Array(gzipSync(input, { level }))))).toEqual(Buffer.from(input));
            }
        }
    }, 30_000);   // 2 s on a fast machine: it was the test that timed out at 5 s on the CI runner (exploration G01)
    it('checks the trailer: a flipped payload byte or a wrong size throws, and concatenated members are all decoded', () => {
        const gz = new Uint8Array(gzipSync(new TextEncoder().encode('hello hello hello hello')));
        const badCrc = gz.slice(); badCrc[badCrc.length - 8] ^= 1;
        expect(() => gunzipSync(badCrc)).toThrow(/checksum/);
        const badSize = gz.slice(); badSize[badSize.length - 1] ^= 1;
        expect(() => gunzipSync(badSize)).toThrow(/checksum/);
        expect(() => gunzipSync(gz.slice(0, gz.length - 4))).toThrow(/Truncated|Unexpected/);
        const two = Buffer.concat([gzipSync('first '), gzipSync('second')]);
        expect(Buffer.from(gunzipSync(new Uint8Array(two))).toString()).toBe('first second');
    });
    it('refuses gzip data that expands past the limit', () => {
        const bomb = new Uint8Array(gzipSync(new Uint8Array(4 * 1024 * 1024)));
        expect(() => gunzipSync(bomb, 1024 * 1024)).toThrow(/expands past/);
        expect(gunzipSync(bomb).length).toBe(4 * 1024 * 1024);
    });
});

describe('stored blocks', () => {
    it('checks the complement of the length, and reads a good block', () => {
        expect(new TextDecoder().decode(inflateRaw(Uint8Array.from([0x01, 0x05, 0x00, 0xfa, 0xff, ...new TextEncoder().encode('HELLO')])))).toBe('HELLO');
        expect(() => inflateRaw(Uint8Array.from([0x01, 0x05, 0x00, 0x00, 0x00, ...new TextEncoder().encode('HELLO')]))).toThrow(/stored block/);
    });
});
