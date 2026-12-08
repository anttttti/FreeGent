// The WebUI shows <p>…</p> in messages when public/vendor/purify.min.js does not run: it was committed ending in a stray "/" line
// (SyntaxError), so DOMPurify never loaded and renderMarkdown escaped marked's HTML instead of sanitizing it.
import { describe, it, expect, beforeAll } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Script } from 'node:vm';
import { createHash } from 'node:crypto';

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

// A vendored library has no SRI or version line of its own: a file that changed without its pin changing is a replaced or hand-edited library (F12). An upgrade updates tests/vendor-pins.json with it.
describe('vendored files are pinned', () => {
    const pins: Record<string, string> = JSON.parse(readFileSync(join(__dirname, 'vendor-pins.json'), 'utf8'));
    const files = [...scripts, ...readdirSync(VENDOR).filter(f => f.endsWith('.css')), ...readdirSync(join(VENDOR, 'katex')).filter(f => f.endsWith('.css')).map(f => join('katex', f))];
    it('every vendored script and stylesheet has a pin, and no pin is for a missing file', () => {
        expect([...new Set(files)].sort()).toEqual(Object.keys(pins).sort());
    });
    it.each(Object.keys(pins))('%s matches its pin', f => {
        expect(createHash('sha256').update(readFileSync(join(VENDOR, f))).digest('hex')).toBe(pins[f]);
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
