// A profile file is settings: headless-runner saveProfile / loadProfile leave out the keys that hold one chat's data. A 5 MB profile that carried
// every chat's history filled the headless storage quota, and the CLI died on its first write (uncaught DOMException, 2026-12-02).
import { describe, it, expect } from 'vitest';
import { chatKey, isChatDataKey, KEYS } from '../storage-keys.ts';

describe('isChatDataKey', () => {
    it('matches every key the chat builders write', () => {
        for (const k of chatKey.all('57781eb24dfc70ee0mx1s1u3i31f70b')) expect(isChatDataKey(k), k).toBe(true);
    });
    it('does not match settings that share the prefix, nor the chat list', () => {
        for (const k of [KEYS.CHAT_AUTOCONTINUE, KEYS.CHAT_LIST, KEYS.ACTIVE_CHAT, KEYS.MAIN_MODELS, 'fg_privacy_level']) expect(isChatDataKey(k), k).toBe(false);
    });
});
