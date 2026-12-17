import { describe, it, expect } from 'vitest';
import { summarizeRequest } from '../exec-sandbox/net-vet.ts';

describe('summarizeRequest bodies', () => {
    it('reads a small binary body as text and refuses one over 16 MB instead of copying it', async () => {
        expect((await summarizeRequest('https://x.example/', { method: 'POST', body: new TextEncoder().encode('hello') })).body).toBe('hello');
        await expect(summarizeRequest('https://x.example/', { method: 'POST', body: new ArrayBuffer(17 * 1024 * 1024) })).rejects.toThrow(/over 16 MB/);
    });
});
