// The streaming reply is re-rendered several times a second. It is patched in place, so text the reader has selected stays selected.
import { describe, it, expect } from 'vitest';
import { patchChildren } from '../chat-render';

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
