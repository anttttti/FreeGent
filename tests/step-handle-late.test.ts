// A finished step can still get annotations (a "[validation: ...]" note, a late prompt or output): they are recorded and reopen no panel that complete()
// closed. `append` already did this; setPrompt and setOutput reopened the Prompt and Output tabs and the aggregate panel (pm examination 191, confirmed by the director).
import { describe, it, expect } from 'vitest';
const W = globalThis as any;

describe('a finished step handle', () => {
    it('records late setPrompt, setOutput and setRequest text without changing which panes are open', () => {
        W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        document.body.innerHTML = '<div id="agent-messages"></div>';
        const ph = W.createResponsePlaceholder();
        const t = ph.addThinkingTask({ histLen: 0 });
        t.setPrompt('the prompt'); t.setRequest('the request'); t.setOutput('the answer'); t.complete();
        const open = () => JSON.stringify(['Prompt', 'Thinking', 'Output', 'Request'].map(name =>
            [...ph.div.querySelectorAll<HTMLElement>(`.step-content-pre[data-tab-name="${name}"]`)].map(p => p.style.display !== 'none')));
        const before = open();
        t.setPrompt('late prompt'); t.setOutput('late answer'); t.setRequest('late request');
        expect(open()).toBe(before);
        const text = (name: string) => [...ph.div.querySelectorAll<HTMLElement>(`.step-content-pre[data-tab-name="${name}"]`)].map(p => p.textContent).join('|');
        expect(text('Prompt')).toContain('late prompt');   // recorded, only not shown
        expect(text('Request')).toContain('late request');
    });
});
