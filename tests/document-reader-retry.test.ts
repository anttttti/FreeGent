// codex M02: a reader script that loaded but did not define its global left every later attach waiting for a load event that had already fired.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';
const W: any = window;
beforeAll(async () => { await import('../workspace.ts'); });
afterEach(() => { document.head.innerHTML = ''; delete (globalThis as any).XLSX; });

describe('document reader loading', () => {
    it('a script that loaded without its global is fetched again on the next attach', async () => {
        document.head.innerHTML = '<script async src="vendor/xlsx.full.min.js"></script>';
        const original = document.querySelector('script');
        const first = W.documentLibrary('XLSX', 'script[src*="xlsx"]');
        original!.dispatchEvent(new Event('load'));                               // loaded, but no XLSX global
        await expect(first).rejects.toThrow(/unavailable/);
        const second = W.documentLibrary('XLSX', 'script[src*="xlsx"]');          // a fresh element: the one whose load already fired never fires again
        expect(document.querySelector('script')).not.toBe(original);
        (globalThis as any).XLSX = { read: () => null };
        document.querySelector('script')!.dispatchEvent(new Event('load'));
        await expect(second).resolves.toBe((globalThis as any).XLSX);
    });
});
