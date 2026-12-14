// browser-chat-flow.test.ts — task 071's "manual pass", as far as jsdom can run it: the real
// browser entry points (agentSend, retryLastTurn, rewindToCheckpoint, switchToChat, reload,
// importChat, exportChat/sendChatLog) against the chat's Session-backed history, with only the
// model endpoint scripted. What it cannot see is the rendered page; that still wants a human look.
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { makeReplayFetch } from './replay-harness.ts';
import '../chat-attachments.ts';
import * as postTurn from '../post-turn.ts';
import { KEYS, chatKey } from '../storage-keys.ts';
import { getChatHistory, setChatHistory, chatSession, appendChatMessage, dropTrailingUserMessage } from '../chat-history.ts';
import { setLastUserMessageText } from '../state.ts';

const W: any = window;

beforeAll(async () => {
    W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    await import('../settings-ui.ts');
    await import('../llm-loops.ts');
    await import('../agent-core.ts');
    await import('../convo-log.ts');
    await import('../chat-state.ts');
    await import('../step-validator.ts');
});

beforeEach(() => {
    localStorage.clear();
    document.body.innerHTML = '<div id="img-strip"></div><div id="agent-input" contenteditable></div><div id="agent-messages"></div>';
    W.clearImageAttachments(); W.setAgentStreaming(false); W.setAiJob('');
    W._resetModelWarmup = () => {}; W.clearSuggestion = () => {};
    vi.spyOn(W, 'isTaskCompletionRequest').mockResolvedValue(false);
    vi.spyOn(W, 'collectWorkspacePaths').mockResolvedValue([]);
    vi.spyOn(W, 'buildTurnPrelude').mockResolvedValue('');
    vi.spyOn(postTurn, 'repairLedgerIfBroken').mockResolvedValue(undefined);
    vi.spyOn(postTurn, 'runPostTurnAgents').mockResolvedValue(undefined);
    W.activateTab = () => {};
    W.addVoiceButtons = () => {}; W.generateAndShowSuggestion = () => {};
    W.mainAgentRole = null;
    localStorage.setItem(KEYS.UTILITY_MODEL, 'none');   // no auto-title / suggestion calls: they would eat scripted replies
    localStorage.setItem(KEYS.CHAT_LIST, JSON.stringify([]));
    W.setActiveChatId(null);
    setChatHistory([]);
    W.createNewChat();
});
afterEach(() => { vi.restoreAllMocks(); W.setSessionStore?.(null); });

const settle = async () => { for (let i = 0; i < 100 && W.aiBusy(); i++) await new Promise(r => setTimeout(r, 20)); await new Promise(r => setTimeout(r, 20)); };
async function say(text: string) {
    // createNewChat resets the model list, so it is set on every send.
    localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|nvidia/nemotron-3-ultra-550b-a55b:free']));
    localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
    W._sessionToolFilter = new Set(['list_files']);   // a non-null filter skips the tool classifier, which would eat a scripted reply
    (document.getElementById('agent-input') as any).innerText = text;   // jsdom has no innerText of its own
    await W.agentSend();
    await settle();
}
const roles = () => getChatHistory().map(m => m.role);
const texts = () => getChatHistory().map(m => typeof m.content === 'string' ? m.content : '');
const toolCall = (id: string) => ({ tool_calls: [{ id, type: 'function', function: { name: 'list_files', arguments: '{"path":"/"}' } }] });

describe('browser chat flow on the Session-backed history', () => {
    it('a sent message and the reply land in the chat history, with tool calls and results', async () => {
        W.fetch = makeReplayFetch([toolCall('t1'), { content: 'One file.\nCOMPLETED' }]);
        await say('list the files');
        expect(roles()).toEqual(['user', 'assistant', 'tool', 'assistant']);
        expect(texts()[0]).toContain('list the files');
        expect(getChatHistory()[1].tool_calls[0].id).toBe('t1');
        expect(getChatHistory()[2].tool_call_id).toBe('t1');
    });

    it('an outdated tab (a newer build upgraded the database) sends nothing and says why (G02)', async () => {
        W.fetch = makeReplayFetch([{ content: 'never\nCOMPLETED' }]);
        W.__fgTabOutdated = true;
        try { await say('hello'); } finally { delete W.__fgTabOutdated; }
        expect(roles()).toEqual([]);
        expect(document.body.textContent).toMatch(/updated in another tab/);
    });

    it('a second message continues the same Session; saving writes the plain array', async () => {
        W.fetch = makeReplayFetch([{ content: 'first\nCOMPLETED' }, { content: 'second\nCOMPLETED' }]);
        await say('one');
        const session = chatSession();
        await say('two');
        expect(chatSession()).toBe(session);                                       // not rebuilt between turns
        expect(texts().filter(t => t.includes('one') || t.includes('two') || t.includes('first') || t.includes('second')).length).toBe(4);
        const stored = JSON.parse(localStorage.getItem(chatKey.oh(W.activeChatId))!);
        expect(Array.isArray(stored)).toBe(true);
        expect(stored).toEqual(getChatHistory());
    });

    it('retry regenerates the last answer from the same user message', async () => {
        W.fetch = makeReplayFetch([{ content: 'first answer\nCOMPLETED' }]);
        await say('question');
        W.fetch = makeReplayFetch([{ content: 'second answer\nCOMPLETED' }]);
        await W.retryLastTurn();
        await settle();
        expect(roles()).toEqual(['user', 'assistant']);
        expect(texts()[1]).toContain('second answer');
        expect(texts()[1]).not.toContain('first answer');
    });

    it('retry after a FAILED turn sends the failed message again, not the one before it', async () => {
        W.fetch = makeReplayFetch([{ content: 'first answer\nCOMPLETED' }]);
        await say('question one');
        // What agentSend's catch does when a turn throws: the user message is rolled back and the text is kept for the retry button.
        appendChatMessage({ role: 'user', content: 'question two' });
        expect(dropTrailingUserMessage()).toBe(true);
        setLastUserMessageText('question two');
        expect(roles()).toEqual(['user', 'assistant']);
        W.fetch = makeReplayFetch([{ content: 'answer two\nCOMPLETED' }]);
        await W.retryLastTurn();
        await settle();
        expect(roles()).toEqual(['user', 'assistant', 'user', 'assistant']);
        expect(texts()[2]).toContain('question two');
        expect(texts()[3]).toContain('answer two');
    });

    it('retry does not run in a chat another tab is running a turn in (it took no lease and could overwrite that tab)', async () => {
        W.fetch = makeReplayFetch([{ content: 'first answer\nCOMPLETED' }]);
        await say('question');
        const chat = W.activeChatId;
        localStorage.setItem(`fg_lease_${chat}`, JSON.stringify({ tab: 'another-tab', token: 't', at: Date.now() }));
        // The other tab is alive: it answers the ping (without an answer the lease is taken over, by design).
        const listen = new BroadcastChannel('fg-chat-lease'), reply = new BroadcastChannel('fg-chat-lease');
        listen.onmessage = (ev: MessageEvent) => { if (ev.data?.type === 'ping' && ev.data.chatId === chat) reply.postMessage({ type: 'pong', chatId: chat, nonce: ev.data.nonce }); };
        W.fetch = vi.fn(async () => { throw new Error('a retry must not send'); });
        try {
            await W.retryLastTurn();
            await settle();
            expect(W.fetch).not.toHaveBeenCalled();
            expect(roles()).toEqual(['user', 'assistant']);
        } finally { listen.close(); reply.close(); localStorage.removeItem(`fg_lease_${chat}`); }
    });

    it('rerun of a message does not cut or run a chat another tab is running a turn in', async () => {
        W.fetch = makeReplayFetch([{ content: 'first answer\nCOMPLETED' }]);
        await say('question');
        const chat = W.activeChatId;
        const ckpt: string = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]')[0];
        localStorage.setItem(`fg_lease_${chat}`, JSON.stringify({ tab: 'another-tab', token: 't', at: Date.now() }));
        const listen = new BroadcastChannel('fg-chat-lease'), reply = new BroadcastChannel('fg-chat-lease');
        listen.onmessage = (ev: MessageEvent) => { if (ev.data?.type === 'ping' && ev.data.chatId === chat) reply.postMessage({ type: 'pong', chatId: chat, nonce: ev.data.nonce }); };
        vi.spyOn(W, 'restoreCheckpointWorkspace').mockResolvedValue({ localFiles: [], found: true });   // as in the rewind test: no IndexedDB here
        W.fetch = vi.fn(async () => new Response('{}', { status: 500 }));
        try {
            await W.rerunCheckpoint(ckpt, document.createElement('div'));
            await settle();
            expect(W.fetch).not.toHaveBeenCalled();
            expect(roles()).toEqual(['user', 'assistant']);
        } finally { listen.close(); reply.close(); localStorage.removeItem(`fg_lease_${chat}`); }
    });

    it('the module names the agent wrote are forgotten when a message goes to another chat (they stayed for the whole session)', async () => {
        const { noteAgentFiles, failStreakKind } = await import('../detectors.ts');
        const RO = new Set(['read_file']);
        const attr = "Traceback (most recent call last):\n  File \"/workspace/main.py\", line 3, in <module>\nAttributeError: module 'app' has no attribute 'serve'";
        const kind = () => failStreakKind('execute_code', { exit_code: 1, stderr: attr }, RO);
        W.fetch = makeReplayFetch([{ content: 'a1\nCOMPLETED' }]);
        await say('first');                       // this chat: nothing known yet
        noteAgentFiles(['app.py']);
        expect(kind()).toBe('fail');              // the agent's own module
        W.newChat?.();
        await settle();
        W.fetch = makeReplayFetch([{ content: 'a2\nCOMPLETED' }]);
        await say('second chat');
        expect(kind()).toBe('neutral');           // the other chat's names are gone
    });

    it('rewinding to a checkpoint cuts the history back to before that message', async () => {
        W.fetch = makeReplayFetch([{ content: 'a1\nCOMPLETED' }, { content: 'a2\nCOMPLETED' }]);
        await say('q1');
        await say('q2');
        const list: string[] = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]');
        expect(list.length).toBe(2);
        expect(roles()).toEqual(['user', 'assistant', 'user', 'assistant']);
        const row = document.createElement('div');
        document.getElementById('agent-messages')!.appendChild(row);
        // The workspace is restored before the conversation is cut, and a restore that fails stops the rewind (codex R95); this environment has no IndexedDB for it.
        vi.spyOn(W, 'restoreCheckpointWorkspace').mockResolvedValue({ localFiles: [], found: true });
        await W.rewindToCheckpoint(list[1], row);
        expect(roles()).toEqual(['user', 'assistant']);
        expect(texts()[0]).toContain('q1');
        const stored = JSON.parse(localStorage.getItem(chatKey.oh(W.activeChatId))!);
        expect(stored).toEqual(getChatHistory());                                  // rewind is saved
    });

    it('switching chats saves one history, shows the other, and switching back restores it', async () => {
        W.fetch = makeReplayFetch([{ content: 'answer A\nCOMPLETED' }]);
        await say('chat A question');
        const a = W.activeChatId;
        const histA = getChatHistory();
        W.createNewChat();
        const b = W.activeChatId;
        expect(b).not.toBe(a);
        expect(getChatHistory()).toEqual([]);
        W.fetch = makeReplayFetch([{ content: 'answer B\nCOMPLETED' }]);
        await say('chat B question');
        expect(texts().some(t => t.includes('chat A question'))).toBe(false);

        await W.switchToChat(a);
        expect(W.activeChatId).toBe(a);
        expect(getChatHistory()).toEqual(histA);
        await W.switchToChat(b);
        expect(texts().some(t => t.includes('answer B'))).toBe(true);
        expect(texts().some(t => t.includes('answer A'))).toBe(false);
    });

    it('a chat keeps its own role when another chat is opened and this one comes back (commit review of 4aa3da3)', async () => {
        W.rolesRegistry.set('Reviewer', { name: 'Reviewer', prompt: 'x' });
        try {
            W.fetch = makeReplayFetch([{ content: 'answer A\nCOMPLETED' }]);
            await say('chat A question');
            const a = W.activeChatId;
            W.setMainAgentRole('Reviewer');
            W.createNewChat();
            expect(W.mainAgentRole?.name).not.toBe('Reviewer');
            await W.switchToChat(a);
            expect(localStorage.getItem(chatKey.role(a))).toBe('Reviewer');
            expect(W.mainAgentRole?.name).toBe('Reviewer');
        } finally { W.rolesRegistry.delete('Reviewer'); }
    });

    it('opening a chat draws its saved messages at once, not after the session store has answered', async () => {
        const id = 'slow-open';
        localStorage.setItem(KEYS.CHAT_LIST, JSON.stringify([{ id: W.activeChatId, name: 'now' }, { id, name: 'old chat' }]));
        localStorage.setItem(chatKey.msgs(id), '<div class="agent-msg-user">question from the old chat</div>');
        let release!: () => void;
        const gate = new Promise<void>(r => { release = r; });
        W.setSessionStore({
            loadHistory: async () => { await gate; return [{ role: 'user', content: 'question from the old chat' }]; },
            replaceMessages: async () => {},
        } as any);
        const opening = W.switchToChat(id);
        for (let i = 0; i < 5; i++) await Promise.resolve();                    // a few microtasks, far less than any storage read
        expect(document.getElementById('agent-messages')!.textContent).toContain('question from the old chat');
        expect(getChatHistory()).toEqual([]);                                    // the history itself is still on its way
        release(); await opening;
        expect(texts().some(t => t.includes('question from the old chat'))).toBe(true);
    });

    it('the fourth full rewrite of one file in a turn brings the rewrite_loop nudge', async () => {
        const wr = (id: string) => ({ tool_calls: [{ id, type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'rewritten.txt', content: 'attempt ' + id }) } }] });
        W.fetch = makeReplayFetch([wr('w1'), wr('w2'), wr('w3'), wr('w4'), { content: 'stopped rewriting\nCOMPLETED' }]);
        localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(['openrouter|nvidia/nemotron-3-ultra-550b-a55b:free']));
        localStorage.setItem(KEYS.OPENROUTER_KEY, 'test-key');
        W.enabledTools.add('write_file');                  // chat mode ships with it off
        const files = new Map<string, string>(), saved = [W.agentWriteFile, W.agentReadFile, W.agentListFiles];
        W.agentWriteFile = async (p: string, c: string) => { files.set(p, c); };       // jsdom has no IndexedDB workspace
        W.agentReadFile = async (p: string) => { if (!files.has(p)) throw new Error('File not found: ' + p); return files.get(p); };
        W.agentListFiles = async () => [...files.keys()].map(name => ({ name }));
        W._sessionToolFilter = new Set(['write_file']);
        (document.getElementById('agent-input') as any).innerText = 'write rewritten.txt';
        await W.agentSend();
        await settle();
        const nudges = getChatHistory().filter(m => m.role === 'user' && typeof m.content === 'string' && m.content.includes('rewritten.txt in full 4 times'));
        [W.agentWriteFile, W.agentReadFile, W.agentListFiles] = saved;
        expect(nudges).toHaveLength(1);
    });

    it('a reload (history gone from memory, restored from storage) continues the conversation', async () => {
        W.fetch = makeReplayFetch([{ content: 'before reload\nCOMPLETED' }]);
        await say('hello');
        const id = W.activeChatId, saved = getChatHistory();
        setChatHistory([]);                                                         // the tab is gone
        expect(await W.loadChatHistory(id)).toBe(true);
        expect(getChatHistory()).toEqual(saved);
        const requests: any[] = [];
        W.fetch = makeReplayFetch([{ content: 'after reload\nCOMPLETED' }], { onRequest: b => requests.push(b) });
        await say('and now?');
        const sent = requests[0].messages.map((m: any) => String(m.content));
        expect(sent.some((c: string) => c.includes('before reload'))).toBe(true);   // the model sees the restored turns
        expect(roles()).toEqual(['user', 'assistant', 'user', 'assistant']);
    });

    it('exports and the log sent to the developer carry the history under the openaiHistory key', async () => {
        W.fetch = makeReplayFetch([toolCall('t9'), { content: 'done\nCOMPLETED' }]);
        await say('list');
        const sentBodies: string[] = [];
        W.fetch = vi.fn(async (_u: string, init: any) => { sentBodies.push(init.body); return { ok: true, json: async () => ({ id: 'x' }) }; });
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        localStorage.setItem('fg_privacy_level', 'routed');   // sending logs is off below Routed
        await W.sendChatLog(W.activeChatId);
        const payload = JSON.parse(sentBodies[0]);
        expect(payload.openaiHistory).toEqual(getChatHistory());
        expect(payload.openaiHistory.map((m: any) => m.role)).toEqual(['user', 'assistant', 'tool', 'assistant']);
    });

    it('the downloaded JSON and Markdown exports have a stored key taken out, as the log sent to the developer does (R9a-1)', async () => {
        const KEY = ['sk', 'exportprobe1234567890abcdefghij'].join('-');   // built at runtime: no secret-shaped literal in the repo
        localStorage.setItem('fg_groq_key', KEY);
        W.fetch = makeReplayFetch([{ content: `your key is ${KEY}\nCOMPLETED` }]);
        await say(`my key is ${KEY}`);
        const blobs: Blob[] = [], saved = [URL.createObjectURL, HTMLAnchorElement.prototype.click] as const;
        (URL as any).createObjectURL = (b: Blob) => { blobs.push(b); return 'blob:x'; };
        (HTMLAnchorElement.prototype as any).click = () => {};
        await W.exportChat(W.activeChatId);
        await W.exportChatMarkdown(W.activeChatId);
        [URL.createObjectURL, HTMLAnchorElement.prototype.click] = saved;
        expect(blobs).toHaveLength(2);
        for (const b of blobs) { const text = await new Promise<string>(res => { const fr = new FileReader(); fr.onload = () => res(String(fr.result)); fr.readAsText(b); }); expect(text).not.toContain(KEY); expect(text).toContain('my key is'); }
    });

    it('importing an exported file (and an old one with system-role nudges) rebuilds the history in a new chat', async () => {
        const exported = {
            name: 'Imported', openaiHistory: [
                { role: 'user', content: 'old question' },
                { role: 'system', content: 'keep it short' },
                { role: 'assistant', content: null, tool_calls: [{ id: 'o1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] },
                { role: 'tool', tool_call_id: 'o1', name: 'list_files', content: '{}' },
                { role: 'assistant', content: 'old answer' },
            ],
        };
        const before = W.activeChatId;
        const input: any = document.createElement('input');   // a real element: importChat puts it in the page while the picker is open
        input.click = () => {}; Object.defineProperty(input, 'files', { value: [{ text: async () => JSON.stringify(exported) }] });
        vi.spyOn(document, 'createElement').mockImplementationOnce(() => input);
        await W.importChat();
        expect(input.isConnected).toBe(true);   // iOS Safari drops the change event of an input that is not in the page
        await input.onchange();
        expect(input.isConnected).toBe(false);
        expect(W.activeChatId).not.toBe(before);
        expect(roles()).toEqual(['user', 'user', 'assistant', 'tool', 'assistant']);
        expect(texts()[1]).toBe('<nudge>keep it short</nudge>');
        W.fetch = makeReplayFetch([{ content: 'continued\nCOMPLETED' }]);
        await say('follow-up');
        expect(roles().length).toBe(7);
    });

    it('imported execution-log rows are persisted for the new chat, not only held in memory (codex 304-306)', async () => {
        const exported = {
            name: 'With log', openaiHistory: [{ role: 'user', content: 'q' }, { role: 'assistant', content: 'a' }],
            sessionLogTurns: [
                { ts: '2026-10-20T01:00:00.000Z', chatId: 'old', model: 'm-one', step: 0, promptTokens: 5, responseTokens: 2 },
                { ts: '2026-10-20T01:00:05.000Z', chatId: 'old', model: 'm-one', step: 1, promptTokens: 6, responseTokens: 3 },
            ],
        };
        const input: any = document.createElement('input');   // a real element: importChat puts it in the page while the picker is open
        input.click = () => {}; Object.defineProperty(input, 'files', { value: [{ text: async () => JSON.stringify(exported) }] });
        vi.spyOn(document, 'createElement').mockImplementationOnce(() => input);
        await W.importChat();
        expect(input.isConnected).toBe(true);
        await input.onchange();
        expect(input.isConnected).toBe(false);
        const id = W.activeChatId;
        const stored = JSON.parse(localStorage.getItem(`fg_chat_${id}_log`) ?? localStorage.getItem(Object.keys(localStorage).find(k => k.includes(id) && k.includes('log')) ?? '') ?? '[]');
        expect(stored.map((e: any) => e.ts)).toEqual(['2026-10-20T01:00:00.000Z', '2026-10-20T01:00:05.000Z']);
        expect(stored.every((e: any) => e.chatId === id)).toBe(true);
        expect((await W.getChatStats(id)).models).toEqual([{ model: 'm-one', steps: 2 }]);
    });


    it('Chats tab turn count: the user\'s sends, not framework nudges or text tool results; a message with an image counts (codex N14)', async () => {
        W.setChatHistory([
            { role: 'user', content: 'first request' }, { role: 'assistant', content: 'ok' },
            { role: 'user', content: '<nudge>Keep going.</nudge>' }, { role: 'user', content: '<tool_response>{"ok":true}</tool_response>' },
            { role: 'user', content: [{ type: 'text', text: 'see this' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
        ]);
        expect((await W.getChatStats(W.activeChatId)).turns).toBe(2);
    });

});
