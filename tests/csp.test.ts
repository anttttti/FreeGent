// The app page's script-src has no 'unsafe-inline': every inline script in index.html is allowed by its hash, and an edited one stops running until its hash follows.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

const html = readFileSync('index.html', 'utf8');
const scriptSrc = /script-src ([^;"]*)/.exec(html)![1].split(' ');

describe('Content-Security-Policy of index.html', () => {
    it('does not allow inline scripts in general', () => {
        expect(scriptSrc).not.toContain("'unsafe-inline'");
    });
    it('lists exactly the hashes of the inline scripts', () => {
        const actual = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
        expect(scriptSrc.filter(s => s.startsWith("'sha256-")).sort()).toEqual(actual.sort());
    });
    it('the frame host runs nothing outside an opaque origin', () => {
        expect(readFileSync('public/fg-frame.html', 'utf8')).toContain("if (self.origin !== 'null' || parent === self) return;");
    });
});
