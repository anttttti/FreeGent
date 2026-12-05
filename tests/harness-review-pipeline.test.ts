// Agy harness review of 2026-12-05 (bench/notes/2026_12_05_v1.01_harnessreview_agy.md): request pipeline and prompt sections.
import { describe, it, expect } from 'vitest';
import { estimateTokens } from '../config.ts';

describe('3.3 estimateTokens', () => {
    it('counts a base64 image as about a thousand tokens, not by its length', () => {
        const mb = 'data:image/jpeg;base64,' + 'A'.repeat(1_000_000);
        const t = estimateTokens([{ role: 'user', content: [{ type: 'text', text: 'what is this?' }, { type: 'image_url', image_url: { url: mb } }] }]);
        expect(t).toBeGreaterThan(900); expect(t).toBeLessThan(1500);
    });
    it('counts text as before, and takes undefined', () => {
        expect(estimateTokens('x'.repeat(400))).toBe(Math.ceil(402 / 4));
        expect(estimateTokens(undefined)).toBe(0);
    });
});
