// read-capped.test.ts — first direct coverage for read-capped.ts (wave O1, item O1-1):
// 8 product modules import it (mcp, tools, workspace, tabs, browser-tools, cloud-sync,
// exec-sandbox-host) and it had zero tests. Fakes are plain objects — the module only
// touches headers.get, body.getReader/cancel, resp.text/arrayBuffer.
import { readTextCapped, readBytesCapped } from '../read-capped.js';

const enc = (s: string) => new TextEncoder().encode(s);
const tooBig = () => new Error('too large');

const streamBody = (chunks: Uint8Array[], onCancel?: () => void) => {
    let i = 0;
    return {
        getReader: () => ({
            read: async () => (i < chunks.length ? { done: false, value: chunks[i++] } : { done: true, value: undefined }),
            cancel: async () => { onCancel?.(); },
        }),
        cancel: async () => { onCancel?.(); },
    };
};
const resp = (headers: Record<string, string>, body: any, extra: any = {}) =>
    ({ headers: { get: (k: string) => headers[k.toLowerCase()] ?? null }, body, ...extra });

describe('readTextCapped', () => {
    it('returns the full text when under the cap', async () => {
        const r = resp({}, streamBody([enc('hello '), enc('world')]));
        expect(await readTextCapped(r as any, 100, tooBig)).toBe('hello world');
    });
    it('throws tooLarge() and cancels the body when content-length exceeds max', async () => {
        let cancelled = false;
        const r = resp({ 'content-length': '100' }, streamBody([enc('x'.repeat(50))], () => { cancelled = true; }));
        await expect(readTextCapped(r as any, 10, tooBig)).rejects.toThrow('too large');
        expect(cancelled).toBe(true);
    });
    it('still streams when content-length is malformed (NaN falls through — benign, now pinned)', async () => {
        const r = resp({ 'content-length': 'abc' }, streamBody([enc('hi')]));
        expect(await readTextCapped(r as any, 10, tooBig)).toBe('hi');
    });
    it('throws when the stream passes max mid-read', async () => {
        const r = resp({}, streamBody([enc('0123456789'), enc('abc')]));
        await expect(readTextCapped(r as any, 10, tooBig)).rejects.toThrow('too large');
    });
    it('accepts a body exactly at max (boundary is > not >=)', async () => {
        const r = resp({}, streamBody([enc('0123456789')]));
        expect(await readTextCapped(r as any, 10, tooBig)).toBe('0123456789');
    });
    it('decodes a multibyte UTF-8 char split across chunk boundaries', async () => {
        const b = enc('café');                       // 63 61 66 C3 A9 — split inside the é
        const r = resp({}, streamBody([b.slice(0, 4), b.slice(4)]));
        expect(await readTextCapped(r as any, 100, tooBig)).toBe('café');
    });
    it('returns the empty string for an empty body', async () => {
        const r = resp({}, streamBody([]));
        expect(await readTextCapped(r as any, 10, tooBig)).toBe('');
    });
    it('falls back to resp.text() when the body has no reader', async () => {
        const r = resp({}, null, { text: async () => 'hello' });
        expect(await readTextCapped(r as any, 10, tooBig)).toBe('hello');
        const r2 = resp({}, null, { text: async () => 'hello!!' });
        await expect(readTextCapped(r2 as any, 3, tooBig)).rejects.toThrow('too large');
    });
    it('the no-reader fallback caps by CHARACTERS while the stream path caps by BYTES (inconsistency pinned)', async () => {
        // 'ééé' is 3 chars but 6 UTF-8 bytes; max=4 passes the fallback (3 > 4 is false)
        // although the same text over a stream would throw (6 > 4). Documented, not fixed.
        const r = resp({}, null, { text: async () => 'ééé' });
        expect(await readTextCapped(r as any, 4, tooBig)).toBe('ééé');
    });
});

describe('readBytesCapped', () => {
    it('concatenates chunks under the cap', async () => {
        const r = resp({}, streamBody([enc('ab'), enc('cd')]));
        const out = await readBytesCapped(r as any, 10, tooBig);
        expect(new TextDecoder().decode(out)).toBe('abcd');
    });
    it('throws tooLarge() when content-length exceeds max', async () => {
        const r = resp({ 'content-length': '99' }, streamBody([enc('ab')]));
        await expect(readBytesCapped(r as any, 5, tooBig)).rejects.toThrow('too large');
    });
    it('throws when the stream passes max mid-read', async () => {
        const r = resp({}, streamBody([enc('0123456789'), enc('01234')]));
        await expect(readBytesCapped(r as any, 10, tooBig)).rejects.toThrow('too large');
    });
    it('accepts a body exactly at max', async () => {
        const r = resp({}, streamBody([enc('0123456789')]));
        const out = await readBytesCapped(r as any, 10, tooBig);
        expect(out.byteLength).toBe(10);
    });
    it('falls back to resp.arrayBuffer() when the body has no reader', async () => {
        const buf = enc('xyz').buffer;
        const r = resp({}, null, { arrayBuffer: async () => buf });
        expect(new TextDecoder().decode(await readBytesCapped(r as any, 10, tooBig))).toBe('xyz');
        const r2 = resp({}, null, { arrayBuffer: async () => buf });
        await expect(readBytesCapped(r2 as any, 2, tooBig)).rejects.toThrow('too large');
    });
    it('returns empty bytes for an empty body', async () => {
        const r = resp({}, streamBody([]));
        const out = await readBytesCapped(r as any, 10, tooBig);
        expect(out.byteLength).toBe(0);
    });
});
