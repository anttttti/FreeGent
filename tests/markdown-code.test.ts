// codex report 8, cases 372-373, 376-379, 381: Markdown rendering keeps code literal and links to workspace files work.
import { describe, it, expect, beforeAll } from 'vitest';
import { _workspacePathFromHref, _dropRemoteMedia } from '../chat-render.ts';

const W: any = window;
beforeAll(async () => {
    W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    await import('../settings-ui.ts');
    await import('../chat-render.ts');
    // The jsdom renderer has no marked: use a tiny stand-in that keeps fences and inline code, so what the preprocessing does to
    // code is visible in the output.
    W.marked = { parse: (t: string) => t.replace(/```(\w*)\n([\s\S]*?)```/g, (_m, l, c) => `<pre><code class="language-${l}">${c.replace(/</g, '&lt;')}</code></pre>`)
        .replace(/`([^`]+)`/g, (_m, c) => `<code>${c.replace(/</g, '&lt;')}</code>`) };
    W.DOMPurify = { sanitize: (h: string) => h };
    W.katex = { renderToString: (e: string) => `<span class="katex">${e}</span>` };
});

describe('code stays literal (377/379/381)', () => {
    it('SVG source in a fence and in inline code is not turned into an image slot', () => {
        const html = W.renderMarkdown('Source:\n\n```svg\n<svg width="10"><circle r="4"/></svg>\n```\n\nInline `<svg><g/></svg>` too.');
        expect(html).not.toContain('md-img-slot');
        expect(html).toContain('&lt;svg width="10">');
        expect(html).toContain('&lt;svg>&lt;g/>&lt;/svg>');
    });
    it('a literal code-slot marker in the text stays literal and does not pull in a snippet (Z016)', () => {
        const html = W.renderMarkdown('Typed %%FWCODE0%% and %%FWCODE7%% here.\n\n```js\nSNIPPET\n```');
        expect(html).toContain('%%FWCODE0%%');
        expect(html).toContain('%%FWCODE7%%');
        expect(html.match(/SNIPPET/g)).toHaveLength(1);   // the real fence only, not also at the literal marker
    });
    it('SVG outside code is still an image slot', () => {
        expect(W.renderMarkdown('Look: <svg width="10"><circle r="4"/></svg>')).toContain('md-img-slot');
    });
    it('math syntax in code is kept as typed, outside code it is rendered', () => {
        const html = W.renderMarkdown('```tex\n$$x^2+y^2$$\n```\n\nInline `\\(a\\)` and real $$e^{i\\pi}$$.');
        expect(html).toContain('$$x^2+y^2$$');
        expect(html).toContain('\\(a\\)');
        expect(html.match(/class="katex"/g)).toHaveLength(1);
    });
    it('an unclosed fence protects the rest of the text', () => {
        const html = W.renderMarkdown('```html\n<svg><g/></svg>');
        expect(html).not.toContain('md-img-slot');
    });
    it('text around code keeps its line breaks', () => {
        const html = W.renderMarkdown('one\n\n```js\nlet a;\n```\ntwo');
        expect(html).toContain('one\n\n<pre>');
        expect(html).toContain('</pre>\ntwo');
    });
});

describe('workspace links (372/373)', () => {
    it.each([
        ['/workspace/guide.md', 'guide.md'], ['/workspace/my%20notes.md', 'my notes.md'], ['/workspace/caf%C3%A9.txt', 'café.txt'],
        ['/workspace/%70lan.md', 'plan.md'], ['docs/a%20b.md', 'docs/a b.md'], ['./x.csv', 'x.csv'],
    ])('%s opens %s', (href, path) => expect(_workspacePathFromHref(href)).toBe(path));
    it.each(['https://example.com/a.md', '//host/a.md', '#top', 'mailto:a@b.c', '../secret.md', '/etc/passwd.txt', '/workspace/dir//x.md', '/workspace/noext', '%6aavascript:x.md', '%6A%61vascript:x.md', '%64ata:text/html,x.md'])('%s is not a workspace link', href => {
        expect(_workspacePathFromHref(href)).toBeNull();
    });
});

describe('Run buttons use the full language names (376)', () => {
    it('javascript and typescript fences get a Run button like js and ts', () => {
        const el = document.createElement('div');
        for (const l of ['js', 'ts', 'javascript', 'typescript', 'python', 'rust']) el.innerHTML += `<pre><code class="language-${l}">x</code></pre>`;
        const r = W.buildResponseEl('x');   // exercises the builder; the buttons themselves come from _addCodeBlockButtons
        void r;
        const holder = W.buildResponseEl('```javascript\nlet a = 1;\n```\n\n```typescript\nlet b = 2;\n```\n\n```rust\nfn main() {}\n```');
        expect(holder.querySelectorAll('.artifact-run-btn')).toHaveLength(2);
    });
});

describe('copied text (375/380)', () => {
    it('keeps the line breaks of a user bubble and leaves its controls out', () => {
        document.body.innerHTML = '<div id="agent-messages"></div>';
        const div = W.appendMessage('user', '東京<br>Second line');
        const bubble = div.querySelector('.agent-msg-bubble')!;
        expect(W.plainTextOf(bubble)).toBe('東京\nSecond line');
    });
    it('leaves the Run label and the action row out of a copied reply', () => {
        const el = W.buildResponseEl('Here:\n\n```html\n<b>x</b>\n```\n\nDone.');
        const bubble = document.createElement('div'); bubble.appendChild(el); bubble.appendChild(W.buildResponseActionRow(el));
        const copied = W.plainTextOf(el, 'button, [data-action], .artifact-run-btn, .agent-turn-diff-row');
        expect(copied).not.toContain('▶ Run');
        expect(copied).not.toContain('❐');
    });
});

describe('model SVG in a message', () => {
    it('is shown in a frame that cannot run scripts (no allow-scripts, no same-origin)', () => {
        const el = document.createElement('div');
        el.innerHTML = W.renderMarkdown('<svg width="40" height="40"><circle r="4"/></svg>');
        W.processImgSlots(el);
        const frame = el.querySelector('iframe') as HTMLIFrameElement;
        expect(frame).toBeTruthy();
        expect(frame.getAttribute('sandbox')).toBe('');
        expect(frame.getAttribute('sandbox')).not.toMatch(/allow-/);
    });
    it('the same holds for an SVG sent as a data: URI, including one carrying a script', () => {
        const svg = '<svg width="10" height="10"><script>parent.postMessage(1,"*")</script></svg>';
        const el = document.createElement('div');
        el.innerHTML = W.renderMarkdown(`![x](data:image/svg+xml;base64,${btoa(svg)})`);
        W.processImgSlots(el);
        const frame = el.querySelector('iframe') as HTMLIFrameElement;
        expect(frame).toBeTruthy();
        expect(frame.getAttribute('sandbox')).toBe('');
    });
});

describe('code that spans lines stays literal (459-461)', () => {
    it('a multiline inline code span with SVG is not turned into an image slot', () => {
        const html = W.renderMarkdown('Before `SVG_START <svg width="10">\n<text>x</text></svg> END` after');
        expect(html).not.toContain('md-img-slot');
        expect(html).toContain('&lt;svg width="10">');
    });
    it('a blank line ends the search for a closing backtick', () => {
        expect(W.renderMarkdown('a ` b\n\n<svg width="10"><g/></svg> c ` d')).toContain('md-img-slot');
    });
    it('four-space indented SVG is code, not an image slot', () => {
        const html = W.renderMarkdown('Intro\n\n    <svg width="10"><circle r="4"/></svg>\n\nafter');
        expect(html).not.toContain('md-img-slot');
        expect(html).toContain('<svg width="10">');
    });
});

// codex R912: at Local privacy the browser loads a remote Markdown image by itself, outside the fetch guard.
describe('remote media at Local privacy', () => {
    const img = (attr: string, v: string) => { const e = document.createElement('img'); e.setAttribute(attr, v); _dropRemoteMedia(e); return e.getAttribute(attr); };
    it('drops public addresses (also in srcset, and protocol-relative), keeps local, data and relative ones', () => {
        expect(img('src', 'https://evil.example/p.png?q=secret')).toBeNull();
        expect(img('src', '//evil.example/p.png')).toBeNull();
        expect(img('srcset', 'a.png 1x, http://8.8.8.8/b.png 2x')).toBeNull();
        // The browser strips tabs and newlines from a URL and reads https:host as the host (agy review of 904d3b9).
        for (const v of ['ht\ttps://evil.example/p.png', '\x01https://evil.example/p.png', 'https:evil.example/p.png', 'http:evil.example/p.png', 'ht\ntp://evil.example/p.png']) expect(img('src', v), JSON.stringify(v)).toBeNull();
        const div = (style: string) => { const e = document.createElement('div'); e.setAttribute('style', style); _dropRemoteMedia(e); return e.getAttribute('style'); };
        expect(div('background:url(https://evil.example/p.png?q=secret)')).toBeNull();
        expect(div("background-image: url( '//evil.example/p.png' )")).toBeNull();
        expect(div('color:red;background:url("data:image/png;base64,AA")')).toBe('color:red;background:url("data:image/png;base64,AA")');
        expect(div('color:red')).toBe('color:red');
        // Forms a regex cannot judge go with the attribute (agy review of 55f34fc): image-set, a comment inside url(), a backslash escape, an unclosed url(.
        for (const st of ["background:image-set('https://evil.example/p.png' 1x)", "background:url(/*x*/'https://evil.example/p.png')", "background:url('\\68 ttps://evil.example/p.png')", 'background:url(https://evil.example/p.png', "@import 'https://evil.example/a.css'", '--a:"/*";background:url(https://evil.example/p.png);--b:"*/"'])
            expect(div(st), st).toBeNull();
        for (const v of ['data:image/png;base64,AA', 'blob:x', 'pics/a.png', 'http://localhost:5000/a.png', 'http://192.168.1.4/a.png']) expect(img('src', v), v).toBe(v);
    });
});

describe('the fallback renderer (no marked)', () => {
    it('escapes a slot-shaped tag that carries an event handler', () => {
        const saved = W.marked; W.marked = undefined;
        try {
            const html = W.renderMarkdown('<div class="md-img-slot" onmouseover="alert(1)"></div> and ![a](https://x.test/a.png)');
            expect(html).not.toContain('<div class="md-img-slot" onmouseover');
            expect(html).toContain('&lt;div class=&quot;md-img-slot&quot; onmouseover');
        } finally { W.marked = saved; }
    });
});

describe('math before KaTeX has loaded', () => {
    it('shows the source, asks for KaTeX once, and typesets it in place when it arrives', async () => {
        const W = window as any, saved = W.katex;
        delete W.katex;
        const box = document.body.appendChild(document.createElement('div'));
        try {
            box.innerHTML = W.renderMarkdown('Area $$\\pi r^2$$ and \\(a<b\\).') + W.renderMarkdown('$$x$$');
            expect(box.textContent).toContain('$$\\pi r^2$$');
            const tags = document.head.querySelectorAll('script[src="vendor/katex/katex.min.js"]');
            expect(tags).toHaveLength(1);
            W.katex = { renderToString: (e: string, o: any) => `<b data-display="${o.displayMode}">${e.replace(/</g, '&lt;')}</b>` };
            tags[0].dispatchEvent(new Event('load'));
            await new Promise(r => setTimeout(r, 0));
            expect([...box.querySelectorAll('b')].map(b => [b.textContent, b.getAttribute('data-display')])).toEqual([['\\pi r^2', 'true'], ['a<b', 'false'], ['x', 'true']]);
            expect(box.querySelector('.fg-math-pending')).toBeNull();
        } finally { W.katex = saved; box.remove(); }
    });
});
