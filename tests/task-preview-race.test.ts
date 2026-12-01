// codex N04: a task preview whose file read finished late destroyed the editor of the card opened after it and built its own in a body that was gone.
import { describe, it, expect, beforeAll } from 'vitest';
const W: any = window;
beforeAll(async () => { await import('../tasks.ts'); });

describe('task preview', () => {
    it('opening another card while a slow read is pending leaves the newer card on screen; Close drops a read still pending', async () => {
        document.body.innerHTML = '<div id="task-preview"></div>';
        const gates: Record<string, () => void> = {}; const made: any[] = [];
        W.agentReadFile = (p: string) => new Promise<string>(res => { gates[p] = () => res('content of ' + p); if (p === 'fast.md') res('content of fast.md'); });
        W.createEditor = async (body: HTMLElement, p: string) => { const ed = { p, body, destroyed: false, destroy() { this.destroyed = true; } }; body.textContent = 'editor:' + p; made.push(ed); return ed; };
        const slow = W.previewTask('slow.md'); const fast = W.previewTask('fast.md');
        await fast;
        gates['slow.md'](); await slow;
        const shown = document.querySelector('.task-preview-body')!.textContent;
        expect(shown).toBe('editor:fast.md');
        expect(made.filter(e => e.p === 'fast.md')[0].destroyed).toBe(false);   // the slow read did not destroy the newer editor
        expect(made.some(e => e.p === 'slow.md')).toBe(false);                  // and made none of its own
        // Close while a read is pending: nothing is drawn afterwards
        const late = W.previewTask('late.md');
        (document.querySelector('.task-preview-header button') as HTMLElement).click();
        gates['late.md'](); await late;
        expect(made.some(e => e.p === 'late.md')).toBe(false);
    });
});
