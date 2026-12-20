// The pure-JS SHA-256 that checks the Pyodide pins in a frame without crypto.subtle (R115-7): standard vectors, so a wrong implementation is caught here, not as a pin mismatch.
import { describe, it, expect } from 'vitest';
import { sha256Hex } from '../pyodide/pyodide-pinned.ts';

describe('sha256Hex without crypto.subtle', () => {
    it('matches the standard test vectors', async () => {
        const real = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
        Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true });
        try {
            const h = (s: string) => sha256Hex(new TextEncoder().encode(s).buffer as ArrayBuffer);
            expect(await h('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
            expect(await h('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
            expect(await h('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1');
        } finally { Object.defineProperty(globalThis, 'crypto', real); }
    });
});
