// fetch_url returns what was served; only HTML is turned into text, and that keeps the structure the meaning depends on.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { htmlToText, isHtmlResponse } from '../fetch-text';

const W = window as any;
const fetchAs = async (body: string, type: string | null, path = 'page') => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new TextEncoder().encode(body), { status: 200, headers: type ? { 'content-type': type } : {} })));
    return (await W.executeToolAsync('fetch_url', { url: `https://text.example.org/${path}` })).content;
};
afterEach(() => vi.unstubAllGlobals());

describe('fetch_url and text that is not HTML', () => {
    it.each([
        ['Python', 'text/plain', 'def f(x):\n    if x < 3 and x > 1:\n        return List[int]\n    return None\n'],
        ['generics', 'text/plain; charset=utf-8', 'const m = new Map<string, number>();\n'],
        ['CSV with a blank line', 'text/csv', 'a,b\n\n1,2\n'],
        ['Markdown with a tag', 'text/markdown', '# T\n\nUse `<div>`  here.\n'],
    ])('returns %s as served', async (name, type, body) => {
        expect(await fetchAs(body, type, encodeURIComponent(name))).toBe(body);
    });

    it('turns an HTML page into text, with or without a content type', async () => {
        const html = '<!DOCTYPE html><html><head><style>p{}</style></head><body><p>one</p><script>x()</script><p>two</p></body></html>';
        expect(await fetchAs(html, 'text/html; charset=utf-8', 'a')).toBe('one\n\ntwo');
        expect(await fetchAs(html, null, 'b')).toBe('one\n\ntwo');
    });
});

describe('htmlToText', () => {
    it('keeps <pre> as written and decodes entities', () => {
        expect(htmlToText('<p>A &amp; B &lt;tag&gt; &#x2014; &#65;</p><pre><code>if x:\n    y(&quot;a&quot;)\n</code></pre>'))
            .toBe('A & B <tag> — A\n\nif x:\n    y("a")');
    });
    it('breaks lines at blocks and separates table cells', () => {
        expect(htmlToText('<ul>\n <li>one</li>\n <li>two</li>\n</ul><table><tr><td>a</td><td>b</td></tr></table>')).toBe('one\n\ntwo\n\na\tb');
    });
    it('keeps a bare "<" and an unknown entity', () => {
        expect(htmlToText('<p>1 < 2 &bogus; &constructor;</p>')).toBe('1 < 2 &bogus; &constructor;');
    });
    it('adds link targets only when asked', () => {
        const html = '<a href="/doc?a=1&amp;b=2">Docs</a> <a href="#top">Top</a> <a href="javascript:x()">Run</a>';
        expect(htmlToText(html)).toBe('Docs Top Run');
        expect(htmlToText(html, { links: 'https://h.example/x/y' })).toBe('Docs (https://h.example/doc?a=1&b=2) Top Run');
    });
    it('sniffs only when the type says nothing', () => {
        expect(isHtmlResponse('text/plain', '<!doctype html>')).toBe(false);
        expect(isHtmlResponse('', '  <!-- c -->\n<html lang="en">')).toBe(true);
        expect(isHtmlResponse('', 'x = 1')).toBe(false);
    });
});

describe('link targets', () => {
    it('takes href, not an attribute that ends in it', () => {
        const out = htmlToText('<a data-href="/other" href="/real">there</a> <a data-href="/none">no link</a>', { links: 'https://x.test/' });
        expect(out).toContain('https://x.test/real');
        expect(out).not.toMatch(/other|none/);
    });
});

describe('scripts and comments', () => {
    it('keeps the page when a script holds an unclosed comment opener and a comment follows', () => {
        const out = htmlToText('<script>var a = "<!--";</script><p>kept</p><!-- note --><p>also</p>');
        expect(out).toContain('kept');
        expect(out).toContain('also');
        expect(out).not.toContain('var a');
    });
});
