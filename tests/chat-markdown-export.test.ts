// codex M20: an assistant message whose content is a list of text parts (an imported file) ended the Markdown download with "trim is not a function".
import { describe, it, expect, beforeAll } from 'vitest';
import { chatKey } from '../storage-keys.ts';

const W: any = window;
beforeAll(async () => {
    W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    await import('../chat-attachments.ts'); await import('../settings-ui.ts'); await import('../agent-core.ts'); await import('../chat-state.ts'); await import('../convo-log.ts');
});

describe('readable Markdown download', () => {
    it('writes an assistant answer given as text parts, and a plain one, in order', async () => {
        const history = [
            { role: 'user', content: [{ type: 'text', text: 'the question' }] },
            { role: 'assistant', content: [{ type: 'text', text: 'first part.' }, { type: 'text', text: 'second part.' }] },
            { role: 'user', content: 'again' },
            { role: 'assistant', content: 'plain answer' },
        ];
        localStorage.setItem(chatKey.oh('c-md'), JSON.stringify(history));
        let blob: Blob | null = null;
        (URL as any).createObjectURL = (b: Blob) => { blob = b; return 'blob:test'; };
        await W.exportChatMarkdown('c-md');
        const text = await new Promise<string>(res => { const r = new FileReader(); r.onload = () => res(String(r.result)); r.readAsText(blob!); });
        expect(text).toMatch(/## User\n\nthe question\n[\s\S]*## Assistant\n\nfirst part\.\nsecond part\.\n[\s\S]*## User\n\nagain\n[\s\S]*## Assistant\n\nplain answer/);
    });
});
