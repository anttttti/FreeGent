import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';

describe('syntax-check acorn', () => {
    it('serves the pinned npm acorn from our own origin, not a CDN', () => {
        expect(readFileSync('public/vendor/acorn.mjs', 'utf8')).toBe(readFileSync('node_modules/acorn/dist/acorn.mjs', 'utf8'));
        expect(readFileSync('syntax-check.ts', 'utf8')).not.toMatch(/esm\.sh|https?:\/\/[^'"]*acorn/);
    });
});
