// A chat restored from saved HTML has its ▶ Run buttons without their onclick: a click is still served (R116-1).
import { describe, it, expect, vi, beforeAll } from 'vitest';
const W = window as any;
beforeAll(async () => { await import('../chat-render.ts'); });

describe('▶ Run on a restored code block', () => {
    it('opens the code of the block before it', () => {
        const open = vi.fn(); W.openArtifactTab = open; (globalThis as any).openArtifactTab = open;
        document.body.innerHTML = '<div id="m"><pre><code class="language-html">&lt;p&gt;hi&lt;/p&gt;</code></pre><button class="artifact-run-btn">▶ Run</button></div>';
        (document.querySelector('.artifact-run-btn') as HTMLElement).click();
        expect(open).toHaveBeenCalledWith('artifact.html', '<p>hi</p>', { generated: true });
    });
    it('does nothing twice for a button that has its own handler', () => {
        const open = vi.fn(); W.openArtifactTab = open; (globalThis as any).openArtifactTab = open;
        document.body.innerHTML = '<div><pre><code class="language-html">x</code></pre><button class="artifact-run-btn">▶ Run</button></div>';
        const btn = document.querySelector('.artifact-run-btn') as HTMLButtonElement;
        btn.onclick = () => {};
        btn.click();
        expect(open).not.toHaveBeenCalled();
    });
});

describe('a user bubble with markdown media (R23-4)', () => {
    it('shows a pasted data-URI image, not an empty slot', async () => {
        const { appendMessage, userBubbleHtml } = await import('../chat-render.ts');
        document.body.innerHTML = '<div id="agent-messages"></div>';
        const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';
        const div = appendMessage('user', userBubbleHtml({ text: `look ![x](${png})` }), document.getElementById('agent-messages'));
        expect(div.querySelector('.md-img-slot')).toBeNull();
        expect(div.querySelector('img, object, canvas')).not.toBeNull();
    });
});
