import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';

const src = (f: string) => readFileSync(`${process.cwd()}/${f}`, 'utf8');

describe('browser-tour fixes', () => {
    it('tab selectors escape quotes and backslashes in file names', () => {
        const s = src('tabs.ts');
        expect(s).toContain('_attrEsc(key)');
        expect(s).not.toMatch(/\[data-panel="\$\{key\}"\]/);
    });
    it('the click that focuses the input does not accept the ghost suggestion', () => {
        expect(src('init.ts')).toContain('_wasFocusedOnDown');
    });
});

describe('browser-tour fixes, low-severity round', () => {
    it('the stop/send button keeps its aria-label in step with its state', () => {
        expect(src('agent-core.ts')).toContain("'aria-label', enabled ? 'Send message' : 'Stop now'");
    });
    it('an HTML error body is reduced to its text', async () => {
        const { _httpErrorFromResponse } = await import('../retry.ts');
        const resp = new Response('<html><head><style>x{}</style></head><body><h1>502 Bad Gateway</h1><p>nginx</p></body></html>', { status: 502 });
        const e: any = await _httpErrorFromResponse(resp);
        expect(e.message).toBe('HTTP 502: 502 Bad Gateway nginx');
    });
    it('an error detail that is an object or a list keeps its message (D030)', async () => {
        const { _httpErrorFromResponse } = await import('../retry.ts');
        const msg = 'maximum context length is 8192 tokens. However, you requested 6000 input tokens and 6000 output tokens';
        for (const body of [{ detail: { message: msg } }, { detail: [{ msg }] }, { error: { metadata: { raw: { error: { message: msg } } } } }]) {
            const e: any = await _httpErrorFromResponse(new Response(JSON.stringify(body), { status: 400 }));
            expect(e.message, JSON.stringify(body)).toBe('HTTP 400: ' + msg);
            expect(e.message).not.toContain('[object Object]');
        }
    });
    it('a structured error code is kept when the message is generic, so a context overflow is recognised (review of fee2a3c)', async () => {
        const { _httpErrorFromResponse, _isContextOverflowError } = await import('../retry.ts') as any;
        const e: any = await _httpErrorFromResponse(new Response(JSON.stringify({ error: { code: 'context_length_exceeded', message: 'Bad request' } }), { status: 400 }));
        expect(e.message).toBe('HTTP 400: Bad request (context_length_exceeded)');
        const ok: any = await _httpErrorFromResponse(new Response(JSON.stringify({ error: { code: 'invalid_api_key', message: 'Invalid api key (invalid_api_key)' } }), { status: 401 }));
        expect(ok.message.match(/invalid_api_key/g)).toHaveLength(1);
    });
    it('task slugs keep the base letters of accented titles', () => {
        const slug = (t: string) => t.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 50) || 'task';
        expect(slug('Ünïcödé 日本語 🎉')).toBe('unicode');
        expect(src('tasks.ts')).toContain("title.normalize('NFKD')");
    });
});

describe('cross-tab chat history', () => {
    it('the interactive send persists the message right after it enters history', () => {
        const s = src('agent-core.ts');
        const i = s.indexOf('_pushHistoryMessage(provider, _mediaGeminiModel');
        expect(s.slice(i, i + 400)).toContain('saveHistory()');
    });
    it('a send and New Chat take the other tab\'s messages instead of overwriting them', () => {
        const a = src('agent-core.ts'), c = src('chat-state.ts');
        expect(a).toContain('reloadChatIfChangedElsewhere()');
        expect(a).toContain('chatChangedElsewhere()');
        expect(c).toContain('if (!force && !chatChangedElsewhere()) saveHistory();');
        expect(c).toContain("window.addEventListener('storage'");
    });
});

describe('empty reply and sandbox hint', () => {
    it('interactive turns that end with no text show a note instead of an empty bubble', () => {
        const s = src('agent-core.ts');
        expect(s).toContain('_EMPTY_REPLY_NOTE');
        expect(s.match(/placeholder\.finalize\(_uiFinalText\(finalText\)\)/g)?.length).toBe(4);
    });
    it('the JS sandbox hint no longer says there is no network access', () => {
        const h = src('index.html');
        expect(h).not.toContain('no network access');
        expect(h).toContain('reaches public URLs');
    });
});

describe('empty-reply retry burst', () => {
    it('consecutive empty/cut replies back off and stop after a few', () => {
        const s = src('llm-loops.ts');
        expect(s).toContain('const _MAX_EMPTY_STREAK = 2');
        expect(s).toMatch(/\+\+(ctx\.)?_emptyStreak >= _MAX_EMPTY_STREAK/);
        expect(src('retry.ts')).toContain('EMPTY_REPLY_ATTEMPTS');
        expect(s).toMatch(/(ctx\.)?_cutOffStreak = 0; (ctx\.)?_emptyStreak = 0;/);
    });
});

describe('responseCutOff (review of 6ecd069)', () => {
    it('a stalled stream is a cut-off response, like a token cap', async () => {
        const { responseCutOff } = await import('../retry.ts');
        expect(responseCutOff({ finish_reason: 'idle_timeout' })).toBe('finish_reason:idle_timeout');
        expect(responseCutOff({ finish_reason: 'length' })).toBe('finish_reason:length');
        expect(responseCutOff({ finish_reason: 'stop' })).toBeNull();
    });
});
