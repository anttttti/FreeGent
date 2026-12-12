import { describe, it, expect, vi, afterEach } from 'vitest';
import { KEYS } from '../storage-keys.ts';

// R23c-13: the end of a turn called updateChatMetaLastAt before saveHistory; a full localStorage made the first throw and the history was never saved.
describe('a full localStorage at the end of a turn', () => {
    afterEach(() => { vi.restoreAllMocks(); localStorage.clear(); });
    it('does not stop updateChatMetaLastAt from returning (so saveHistory, which follows it, still runs)', async () => {
        await import('../chat-state.ts');
        const W: any = window;
        localStorage.setItem(KEYS.CHAT_LIST, JSON.stringify([{ id: 'c1', name: 'x', createdAt: 1, lastAt: 1 }]));
        const real = Storage.prototype.setItem;
        vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
            if (k === KEYS.CHAT_LIST) throw new DOMException('full', 'QuotaExceededError');
            return real.call(this, k, v);
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
        expect(() => W.updateChatMetaLastAt('c1')).not.toThrow();
    });
});

describe('a chat the session store cannot save', () => {
    it('is announced in a toast once, not only in the console (R52a-1)', async () => {
        await import('../chat-state.ts');
        document.body.innerHTML = '';
        window.dispatchEvent(new CustomEvent('fg-save-failed', { detail: { chatId: 'c1', error: 'QuotaExceededError' } }));
        expect(document.getElementById('fg-chat-toast')?.textContent).toMatch(/could not be saved/);
        document.getElementById('fg-chat-toast')?.remove();
        window.dispatchEvent(new CustomEvent('fg-save-failed', { detail: { chatId: 'c1' } }));
        expect(document.getElementById('fg-chat-toast')).toBeNull();   // within the minute: not again
    });
});
