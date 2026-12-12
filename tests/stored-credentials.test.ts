// stored-credentials.ts: the one list of saved credential values, and the provider/MCP error paths that
// redact with it (a provider that echoes the request's key must not put it on screen or in a log).
import { describe, it, expect, beforeEach } from 'vitest';
import { storedCredentialValues } from '../stored-credentials.ts';
import { _httpErrorFromResponse } from '../retry.ts';
import { streamOAICompat, nonStreamOAICompat } from '../stream-decode.ts';

const GROQ = 'gsk_' + 'A'.repeat(40);
const ODD = 'opaque-moonmath-value-123';   // no well-known shape: only the known-value list redacts it

beforeEach(() => localStorage.clear());

describe('credential list', () => {
    it('includes credential-named entries, MCP headers, custom-model keys and a proxy password; not a token budget', () => {
        localStorage.setItem('fg_moonmath_key', ODD);
        localStorage.setItem('fg_github_token', 'opaque-github-credential');
        localStorage.setItem('fg_pass', 'opaque-legacy-pass');   // the old Worker password: the word list does not match its name
        localStorage.setItem('fg_mcp_servers', JSON.stringify([{ id: 'a', headers: { 'X-Api-Key': 'opaque-mcp-credential' } }]));
        localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'custom', model: 'm', key: 'opaque-custom-credential' }]));
        localStorage.setItem('fg_search_proxy', 'https://user:opaque-proxy-pass@proxy.example/');
        localStorage.setItem('fg_openai_url', 'https://gateway.example/v1?api_key=opaque-query-credential&region=eu');
        localStorage.setItem('fg_agent_compact_tokens', '10000000');
        localStorage.setItem('fg_groq_model', 'llama-3.3-70b-versatile');
        const vals = storedCredentialValues();
        for (const v of [ODD, 'opaque-legacy-pass', 'opaque-github-credential', 'opaque-mcp-credential', 'opaque-custom-credential', 'opaque-proxy-pass', 'opaque-query-credential']) expect(vals).toContain(v);
        expect(vals).not.toContain('eu');
        expect(vals).not.toContain('10000000');
        expect(vals).not.toContain('llama-3.3-70b-versatile');
    });
});

describe('credentials inside saved URLs (exploration I025, I026, I028)', () => {
    it('are listed for an MCP server, a custom model and a URL setting: a key in the query, a password, a token alone in the user part', () => {
        localStorage.setItem('fg_mcp_servers', JSON.stringify([{ id: 'a', url: 'https://user:opaque-mcp-pass@mcp.example/x?api_key=opaque-mcp-query&page=2' }]));
        localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'custom', model: 'm', url: 'https://llm.example/v1?access_token=opaque-model-query' }]));
        localStorage.setItem('fg_search_proxy', 'https://opaque-user-token@proxy.example/path');
        const vals = storedCredentialValues();
        for (const v of ['opaque-mcp-pass', 'user:opaque-mcp-pass', 'opaque-mcp-query', 'opaque-model-query', 'opaque-user-token']) expect(vals).toContain(v);
        expect(vals).not.toContain('2');   // a query value that is not named like a credential
    });
    it('a bad percent sequence in the password does not hide the query key; the encoded spelling and a scheme-less proxy are listed too (codex review of 8424213)', () => {
        localStorage.setItem('fg_mcp_servers', JSON.stringify([{ id: 'a', url: 'https://user:pa%zz@mcp.example/x?api_key=opaque%2fvalue&page=2' }]));
        localStorage.setItem('fg_search_proxy', 'proxy.example/path?key=opaque-proxy-token');
        const vals = storedCredentialValues();
        for (const v of ['opaque/value', 'opaque%2fvalue', 'opaque-proxy-token']) expect(vals, v).toContain(v);
        localStorage.setItem('fg_search_proxy', ' user:opaque-proxy-pass@proxy.example/path');   // scheme-less with userinfo: parses as scheme 'user:' (agy review of 9206d80)
        expect(storedCredentialValues()).toContain('opaque-proxy-pass');
    });
});

describe('provider error text', () => {
    const echo = `Invalid API key: ${ODD} (also ${GROQ})`;
    beforeEach(() => localStorage.setItem('fg_moonmath_key', ODD));

    it('an HTTP error that echoes the key is redacted before it reaches the chat', async () => {
        const body = JSON.stringify({ error: { message: echo } });
        const e: any = await _httpErrorFromResponse(new Response(body, { status: 401 }), '[moonmath|m]');
        expect(e.message).toContain('Invalid API key');
        expect(e.message).not.toContain(ODD);
        expect(e.message).not.toContain(GROQ);
        expect(e.status).toBe(401);
    });

    it('a 200 JSON error envelope is redacted', async () => {
        const resp = { json: async () => ({ error: { message: echo } }) };
        const e: any = await nonStreamOAICompat(resp, () => {}).catch(x => x);
        expect(e.message).toContain('Invalid API key');
        expect(e.message).not.toContain(ODD);
    });

    it('an error event in a 200 stream is redacted', async () => {
        const enc = new TextEncoder();
        const lines = [`data: ${JSON.stringify({ error: { message: echo } })}\n`, 'data: [DONE]\n'];
        let i = 0;
        const resp = { body: { getReader: () => ({
            read: async () => i < lines.length ? { value: enc.encode(lines[i++]), done: false } : { value: undefined, done: true },
            cancel: async () => {}, releaseLock: () => {},
        }) } };
        const e: any = await streamOAICompat(resp, () => {}).catch(x => x);
        expect(e.message).toContain('Invalid API key');
        expect(e.message).not.toContain(ODD);
        expect(e.message).not.toContain(GROQ);
    });
    it('a query parameter named authorization, auth or sig is a credential too', () => {
        localStorage.setItem('fg_search_proxy', 'https://proxy.example/p?authorization=opaque-auth-value&sig=opaque-sig-value&page=2');
        const vals = storedCredentialValues();
        expect(vals).toContain('opaque-auth-value');
        expect(vals).toContain('opaque-sig-value');
        expect(vals).not.toContain('2');
    });
});
