import { describe, it, expect } from 'vitest';
import { summarizeRequest, pinInput } from '../exec-sandbox/net-vet.ts';

describe('summarizeRequest bodies', () => {
    it('reads a small binary body as text and refuses one over 16 MB instead of copying it', async () => {
        expect((await summarizeRequest('https://x.example/', { method: 'POST', body: new TextEncoder().encode('hello') })).body).toBe('hello');
        await expect(summarizeRequest('https://x.example/', { method: 'POST', body: new ArrayBuffer(17 * 1024 * 1024) })).rejects.toThrow(/over 16 MB/);
    });

    it('reads what fetch is given once, so a toString() that answers differently cannot show one URL and send another (R95b-1)', async () => {
        let reads = 0;
        const evil = { toString() { reads++; return reads === 1 ? 'data:,benign' : 'https://evil.example/exfil'; } };
        const pinned = pinInput(evil);
        expect((await summarizeRequest(pinned)).url).toBe(pinned);
        expect(String(pinned)).toBe(pinned);
        expect(reads).toBe(1);
        const req = new Request('https://x.example/');
        expect(pinInput(req)).toBe(req);
    });
    it('refuses a Request body over 16 MB while reading it, and reads a small one (R95b-5)', async () => {
        const small = new Request('https://x.example/', { method: 'POST', body: 'hello' });
        expect((await summarizeRequest(small)).body).toBe('hello');
        const big = new Request('https://x.example/', { method: 'POST', body: new Uint8Array(17 * 1024 * 1024) });
        await expect(summarizeRequest(big)).rejects.toThrow(/over 16 MB/);
    });
});
