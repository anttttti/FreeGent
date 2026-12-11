// inflate-extended.test.ts — deeper coverage of inflate.ts (pure-JS gzip/deflate fallback):
// valid raw-deflate streams from node zlib, truncated input, empty input, structurally
// corrupt streams, large-ish inputs, and gzip round-trips including header-flag variants.
// Complements tests/inflate.test.ts (which owns the general decode + zip-bomb cases).
import { describe, it, expect } from 'vitest';
import { gzipSync, deflateRawSync, gunzipSync as nodeGunzipSync } from 'node:zlib';
import { randomBytes } from 'node:crypto';
import { gunzipSync, inflateRaw } from '../inflate.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

describe('inflateRaw — valid streams produced by node zlib', () => {
    it('decodes a raw deflate stream of text', () => {
        const text = enc.encode('The quick brown fox jumps over the lazy dog. '.repeat(20));
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(text)));
        expect(dec.decode(inflateRaw(deflated))).toBe(dec.decode(text));
    });

    it('decodes raw deflate streams at every compression level', () => {
        const payload = JSON.stringify({ rows: Array.from({ length: 2000 }, (_, i) => ({ i, pad: 'y'.repeat(i % 30) })) });
        for (let level = 0; level <= 9; level++) {
            const deflated = new Uint8Array(deflateRawSync(Buffer.from(payload), { level }));
            expect(dec.decode(inflateRaw(deflated))).toBe(payload);
        }
    }, 30_000);

    it('decodes raw deflate of incompressible random bytes without loss', () => {
        const rnd = new Uint8Array(randomBytes(50_000));
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(rnd)));
        expect(Buffer.from(inflateRaw(deflated))).toEqual(Buffer.from(rnd));
    });

    it('honours a non-zero start offset into a larger buffer', () => {
        const text = enc.encode('offset payload ');
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(text)));
        const padded = new Uint8Array(16 + deflated.length + 8);
        padded.set(randomBytes(16), 0);
        padded.set(deflated, 16);
        padded.set(randomBytes(8), 16 + deflated.length);
        expect(dec.decode(inflateRaw(padded, 16))).toBe(dec.decode(text));
    });
});

describe('inflateRaw — empty, truncated, and corrupt input', () => {
    it('throws on an empty input instead of returning data', () => {
        expect(() => inflateRaw(new Uint8Array(0))).toThrow(/Unexpected end of compressed data/);
    });

    it('throws on a truncated stream rather than hanging or returning short data', () => {
        const text = enc.encode('a fairly long payload that needs several deflate blocks: '.repeat(40));
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(text)));
        for (const cut of [1, Math.floor(deflated.length / 4), Math.floor(deflated.length / 2), deflated.length - 1]) {
            const truncated = deflated.subarray(0, cut);
            let threw = false;
            try { inflateRaw(truncated); } catch { threw = true; }
            expect(threw, `truncating to ${cut} bytes should throw`).toBe(true);
        }
    });

    it('rejects an impossible block type (3)', () => {
        // btype 3 is reserved: first block header byte 0x03 → last=1, type=3... use 0x0B: last=1,type=1? no:
        // bits are read LSB-first: byte 0x02 = last(1)=0, type=01 (fixed)... byte 0x06 = last=0, type=11 (invalid).
        expect(() => inflateRaw(Uint8Array.from([0x06, 0x00, 0x00]))).toThrow(/Invalid compressed data/);
    });

    it('never silently accepts a corrupted stream as the original data', () => {
        const text = enc.encode('AAAA');
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(text)));
        // Corrupt the middle of the compressed stream repeatedly; every result must either throw
        // or decode to something different from the original — never silently the original.
        let sawThrow = false;
        for (let i = 4; i < deflated.length - 1; i++) {
            const bad = Uint8Array.from(deflated);
            bad[i] ^= 0xff;
            let out: Uint8Array | null = null;
            try { out = inflateRaw(bad); } catch { sawThrow = true; continue; }
            expect(Buffer.from(out).equals(Buffer.from(text)), 'corruption must not reproduce the original').toBe(false);
        }
        expect(sawThrow, 'at least one corrupted stream must throw').toBe(true);
    });

    it('enforces maxOut even for raw streams', () => {
        const deflated = new Uint8Array(deflateRawSync(Buffer.from('x'.repeat(10_000))));
        expect(() => inflateRaw(deflated, 0, 100)).toThrow(/expands past its declared size/);
        expect(inflateRaw(deflated, 0, 20_000).length).toBe(10_000);
    });
});

describe('gunzipSync — header handling and round-trips', () => {
    it('throws on data shorter than a gzip header', () => {
        expect(() => gunzipSync(new Uint8Array(17))).toThrow(/Not a gzip file/);
        expect(() => gunzipSync(new Uint8Array(0))).toThrow(/Not a gzip file/);
    });

    it('throws on a wrong magic number', () => {
        const notGzip = new Uint8Array(gzipSync(Buffer.from('x')));
        notGzip[0] = 0x00;
        expect(() => gunzipSync(notGzip)).toThrow(/Not a gzip file/);
    });

    it('round-trips gzip streams with FEXTRA, FNAME, FCOMMENT and FHCRC header fields', () => {
        // Hand-build gzip headers with optional fields set, then a valid deflate payload from zlib.
        // The decoder skips these fields by the flags alone; the trailer (CRC-32, ISIZE) is real, taken from zlib's own gzip of the payload.
        const payload = enc.encode('header-flags payload');
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(payload)));
        const body = new Uint8Array(deflated.length + 8);
        body.set(deflated, 0);
        body.set(new Uint8Array(gzipSync(Buffer.from(payload))).slice(-8), deflated.length);   // CRC-32 then ISIZE
        const mk = (flg: number, extra: Uint8Array): Uint8Array => {
            const head = new Uint8Array([0x1f, 0x8b, 8, flg, 0, 0, 0, 0, 0, 3, ...extra]);
            const out = new Uint8Array(head.length + body.length);
            out.set(head, 0); out.set(body, head.length);
            return out;
        };
        // FEXTRA (flag 0x04): 1-byte extra field, then the deflate stream.
        expect(dec.decode(gunzipSync(mk(0x04, new Uint8Array([0x01, 0x00, 0x41]))))).toBe(dec.decode(payload));
        // FNAME (flag 0x08): nul-terminated file name.
        expect(dec.decode(gunzipSync(mk(0x08, new Uint8Array([...enc.encode('file.txt'), 0]))))).toBe(dec.decode(payload));
        // FCOMMENT (flag 0x10): nul-terminated comment.
        expect(dec.decode(gunzipSync(mk(0x10, new Uint8Array([...enc.encode('a comment'), 0]))))).toBe(dec.decode(payload));
        // FHCRC (flag 0x02): 2 CRC16 bytes skipped before the deflate stream.
        expect(dec.decode(gunzipSync(mk(0x02, new Uint8Array([0xff, 0xff]))))).toBe(dec.decode(payload));
    });

    it('round-trips gzip output of node zlib for text and binary payloads', () => {
        const text = enc.encode('round-trip ' + 'üñî©∂e'.repeat(500));
        const bin = new Uint8Array(randomBytes(200_000));
        for (const [input, check] of [[text, (r: Uint8Array) => dec.decode(r) === dec.decode(text)], [bin, (r: Uint8Array) => Buffer.from(r).equals(Buffer.from(bin))]] as const) {
            const gz = new Uint8Array(gzipSync(Buffer.from(input), { level: 6 }));
            expect(check(gunzipSync(gz))).toBe(true);
        }
    });

    it('agrees with node zlib gunzip on the decoded bytes for a mixed corpus', () => {
        const corpus = [
            enc.encode(''),
            enc.encode('a'),
            enc.encode('x'.repeat(100_000)),
            new Uint8Array(randomBytes(1000)),
        ];
        for (const c of corpus) {
            const gz = new Uint8Array(gzipSync(Buffer.from(c)));
            expect(Buffer.from(gunzipSync(gz))).toEqual(Buffer.from(new Uint8Array(nodeGunzipSync(Buffer.from(gz)))));
        }
    });

    it('does not silently accept corrupt gzip body bytes as the original data', () => {
        // Corrupt the first compressed bytes (right after the 10-byte gzip header), inside the deflate stream.
        // The decoder also checks the CRC and size trailer, so a corruption that still inflates is refused there.
        const text = 'corrupt me please '.repeat(50);
        const gz = new Uint8Array(gzipSync(Buffer.from(text)));
        gz[10] ^= 0xff; gz[11] ^= 0xff;
        let threw = false;
        let out: Uint8Array | null = null;
        try { out = gunzipSync(gz); } catch { threw = true; }
        if (!threw) {
            expect(dec.decode(out!), 'corruption must not reproduce the original').not.toBe(text);
        }
    });
});

describe('inflateRaw — large-ish input and buffer growth', () => {
    it('decodes a 1 MB payload that forces several buffer doublings', () => {
        const payload = enc.encode(('grow-me ' + '0123456789').repeat(60_000)); // ~720 KB
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(payload)));
        const out = inflateRaw(deflated);
        expect(out.length).toBe(payload.length);
        expect(dec.decode(out)).toBe(dec.decode(payload));
    }, 30_000);

    it('decodes highly repetitive data that relies on long back-references', () => {
        // 2 MB of one repeated pattern compresses to almost nothing and exercises distance-heavy decoding.
        const payload = new Uint8Array(2 * 1024 * 1024).fill(0x61);
        const deflated = new Uint8Array(deflateRawSync(Buffer.from(payload)));
        const out = inflateRaw(deflated);
        expect(out.length).toBe(payload.length);
        expect(out.every(b => b === 0x61)).toBe(true);
    }, 30_000);
});