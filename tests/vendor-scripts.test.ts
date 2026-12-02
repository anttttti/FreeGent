// The WebUI shows <p>…</p> in messages when public/vendor/purify.min.js does not run: it was committed ending in a stray "/" line
// (SyntaxError), so DOMPurify never loaded and renderMarkdown escaped marked's HTML instead of sanitizing it.
import { describe, it, expect, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';

const VENDOR = join(__dirname, '..', 'public', 'vendor');
const scripts = [...readdirSync(VENDOR), ...readdirSync(join(VENDOR, 'katex')).map(f => join('katex', f))].filter(f => f.endsWith('.js'));
const W: any = window;

describe('vendored scripts', () => {
    it('finds the scripts index.html loads (positive control)', () => {
        for (const f of ['marked.min.js', 'purify.min.js', 'highlight.min.js', 'katex/katex.min.js']) expect(scripts).toContain(f);
    });
    it.each(scripts)('%s parses', f => {
        expect(() => new Script(readFileSync(join(VENDOR, f), 'utf8'), { filename: f })).not.toThrow();
    });
});

describe('renderMarkdown with the real marked and DOMPurify', () => {
    beforeAll(async () => {
        W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        await import('../settings-ui.ts');
        await import('../chat-render.ts');
        for (const f of ['marked.min.js', 'purify.min.js']) W.eval(readFileSync(join(VENDOR, f), 'utf8'));
    });

    it('loads both libraries', () => {
        expect(typeof W.marked?.parse).toBe('function');
        expect(typeof W.DOMPurify?.sanitize).toBe('function');
    });
    it('turns paragraphs into elements, not into literal <p> text', () => {
        const html = W.renderMarkdown('Hello **world**\n\nSecond paragraph');
        expect(html).not.toContain('&lt;');
        const box = document.createElement('div');
        box.innerHTML = html;
        expect(box.querySelectorAll('p')).toHaveLength(2);
        expect(box.textContent).not.toMatch(/<\/?p>/);
        expect(box.querySelector('strong')?.textContent).toBe('world');
    });
    it('still removes scripts and event handlers', () => {
        const box = document.createElement('div');
        box.innerHTML = W.renderMarkdown('hi <img src=x onerror="alert(1)"> <script>alert(2)</script>');
        expect(box.querySelector('script')).toBeNull();
        expect(box.querySelector('img')?.hasAttribute('onerror')).toBeFalsy();
    });
});
