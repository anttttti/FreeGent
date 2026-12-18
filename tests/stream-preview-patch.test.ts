// The streaming reply is re-rendered several times a second. It is patched in place, so text the reader has selected stays selected.
import { describe, it, expect } from 'vitest';
import { patchChildren, _selectionIn, _reselectIn } from '../chat-render';

const patch = (el: HTMLElement, html: string) => { const t = document.createElement('template'); t.innerHTML = html; patchChildren(el, t.content); };

describe('patchChildren', () => {
    it('ends up identical to a fresh render, through markup that changes shape as it streams', () => {
        const el = document.createElement('div');
        for (const html of ['<p>Hel</p>', '<p>Hello **bo</p>', '<p>Hello <strong>bold</strong></p>', '<p>Hello <strong>bold</strong></p><ul><li>a</li></ul>',
            '<p>Hello <strong>bold</strong></p><pre><code class="x">1</code></pre>', '<p class="y">Short</p>', '']) {
            patch(el, html);
            expect(el.innerHTML).toBe(html);
        }
    });
    it('keeps a selection in text that is already there', () => {
        const el = document.body.appendChild(document.createElement('div'));
        patch(el, '<p>first sentence</p>');
        const text = el.querySelector('p')!.firstChild!;
        const range = document.createRange();
        range.setStart(text, 0); range.setEnd(text, 5);
        getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
        patch(el, '<p>first sentence and more</p><p>another paragraph</p>');
        expect(el.querySelector('p')!.firstChild).toBe(text);
        expect(String(getSelection())).toBe('first');
        el.remove();
    });
});

describe('a selection when the final render replaces the preview', () => {
    const select = (html: string, pick: (el: HTMLElement) => [Node, number, Node, number]) => {
        const el = document.body.appendChild(document.createElement('div'));
        el.innerHTML = html;
        const [a, i, b, j] = pick(el), range = document.createRange();
        range.setStart(a, i); range.setEnd(b, j);
        getSelection()!.removeAllRanges(); getSelection()!.addRange(range);
        const saved = _selectionIn(el);
        el.remove();
        return saved;
    };
    const into = (html: string, saved: { text: string; start: number }) => {
        const el = document.body.appendChild(document.createElement('div'));
        el.innerHTML = html;
        getSelection()!.removeAllRanges();
        _reselectIn(el, saved);
        const got = String(getSelection());
        el.remove();
        return got;
    };
    const saved = () => select('<p>one two three</p>', el => { const t = el.querySelector('p')!.firstChild!; return [t, 4, t, 7]; })!;
    it('is found again when the markup around it changed', () => {
        expect(into('<p>one <strong>two</strong> three</p>', saved())).toBe('two');
    });
    it('takes the occurrence nearest to where it was', () => {
        expect(into('<p>one two three</p><p>and two again</p>', saved())).toBe('two');
    });
    it('selects nothing when the text is gone', () => {
        expect(into('<p>something else</p>', saved())).toBe('');
    });
});
