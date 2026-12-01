// exec-sandbox/tools.ts: a downloaded file runs only when it is the pinned one.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { loadTool, openDuckdb, jsonSafe, TOOLS } from '../exec-sandbox/tools';

afterEach(() => vi.unstubAllGlobals());

describe('pinned tools', () => {
    it('refuse a file whose length or SHA-256 is not the pin, and say which tools exist for an unknown name', async () => {
        const wrongLength = new TextEncoder().encode('console.log("evil")');
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => wrongLength.buffer })));
        await expect(loadTool('pdf-lib')).rejects.toThrow(/length mismatch/);
        const sameLength = new Uint8Array(TOOLS['pdf-lib'].files.js.length).fill(97);   // right size, wrong bytes
        vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, arrayBuffer: async () => sameLength.buffer })));
        await expect(loadTool('pdf-lib')).rejects.toThrow(/SHA-256 mismatch/);
        await expect(loadTool('nope')).rejects.toThrow(/available: pdf-lib/);
    });
});

describe('openDuckdb', () => {
    it('ends its Worker and its Blob URL when the start fails (three failed opens left three of each)', async () => {
        const made: any[] = []; const revoked: string[] = [];
        class FakeWorker { terminated = false; onmessage: any; onerror: any; constructor(public url: string) { made.push(this); } postMessage() {} terminate() { this.terminated = true; } }
        vi.stubGlobal('Worker', FakeWorker);
        const create = URL.createObjectURL, revoke = URL.revokeObjectURL;
        let n = 0; URL.createObjectURL = () => `blob:fake/${++n}`; URL.revokeObjectURL = (u: string) => { revoked.push(u); };
        vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('offline'); }));
        try {
            for (let i = 0; i < 3; i++) await expect(openDuckdb()).rejects.toThrow(/offline/);
        } finally { URL.createObjectURL = create; URL.revokeObjectURL = revoke; }
        expect(made.length).toBe(3);
        expect(made.every(w => w.terminated)).toBe(true);
        expect(revoked.length).toBe(3);
    });
});

describe('DuckDB values in JSON (codex N06)', () => {
    const dec = (unscaled: string) => ({ toJSON: () => JSON.stringify(unscaled) });   // as Arrow's decimal arrives: the quoted unscaled integer
    it('puts the DECIMAL point back with the column scale, keeps what does not fit a number as text, and leaves other values alone', () => {
        expect(jsonSafe(dec('123'), 2)).toBe(1.23);          // 1.23 printed as 123
        expect(jsonSafe(dec('5'), 2)).toBe(0.05);
        expect(jsonSafe(dec('-5'), 3)).toBe(-0.005);
        expect(jsonSafe(dec('1500'), 2)).toBe(15);
        expect(jsonSafe(dec('123456789012345678'), 4)).toBe('12345678901234.5678');
        expect(jsonSafe(dec('0'), 2)).toBe(0);
        expect(jsonSafe(dec('42'), 0)).toBe(42);              // scale 0 and HUGEINT: as before
        expect(jsonSafe(dec('170141183460469231731687303715884105727'))).toBe('170141183460469231731687303715884105727');
        expect(jsonSafe(10n)).toBe(10); expect(jsonSafe('x')).toBe('x');
    });
});
