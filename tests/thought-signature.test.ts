// Gemini 3 refuses a request whose current-turn function calls lack their thought signature (HTTP 400); every other provider must never see the field.
import { describe, it, expect } from 'vitest';
import { buildChatPayload, withThoughtSignatures } from '../payload-builder.js';
import { streamOAICompat } from '../stream-decode.js';

const sig = { google: { thought_signature: 'SIG1' } };
const call = (id: string, extra?: any) => ({ id, type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' }, ...(extra ? { extra_content: extra } : {}) });
const history = (calls: any[]) => [
    { role: 'user', content: 'weather?' },
    { role: 'assistant', content: null, tool_calls: calls },
    { role: 'tool', tool_call_id: calls[0].id, name: 'get_weather', content: '18C' },
];
const req = (provider: string, model: string, calls: any[]) =>
    buildChatPayload({ provider, model, url: 'https://x/v1/chat/completions', key: 'k' }, { messages: history(calls), temperature: 0.5, maxTokens: 100 });
const tcs = (p: any) => p.messages.find((m: any) => m.role === 'assistant').tool_calls;

describe('thought signatures', () => {
    it('sends Google the signature it gave, unchanged', () => {
        expect(tcs(req('google', 'gemini-3.5-flash-lite', [call('a', sig)]))[0].extra_content).toEqual(sig);
    });
    it('gives a Gemini 3 call without one the documented stand-in, on the first call only', () => {
        const [a, b] = tcs(req('google', 'gemini-3.5-flash-lite', [call('a'), call('b')]));
        expect(a.extra_content.google.thought_signature).toBe('skip_thought_signature_validator');
        expect(b).not.toHaveProperty('extra_content');
    });
    it('leaves Gemini 2.5 and Gemma calls alone', () => {
        for (const m of ['gemini-2.5-flash-lite', 'gemma-4-31b-it']) expect(tcs(req('google', m, [call('a')]))[0]).not.toHaveProperty('extra_content');
    });
    it('strips it for every other provider, even for the model name of a Gemini', () => {
        for (const p of ['openrouter', 'groq', 'custom', 'vllm', 'nvidia', 'mistral']) expect(tcs(req(p, 'gemini-3.5-flash-lite', [call('a', sig)]))[0], p).not.toHaveProperty('extra_content');
    });
    it('does not touch messages without tool calls', () => {
        const m = [{ role: 'user', content: 'x' }, { role: 'assistant', content: 'y' }];
        expect(withThoughtSignatures(m, 'google', 'gemini-3.5-flash-lite')).toEqual(m);
    });
    it('the decoder keeps extra_content on the streamed call', async () => {
        const chunk = (o: any) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: o }] })}\n\n`;
        const body = chunk({ tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Paris"}' }, extra_content: sig }] })
            + chunk({ tool_calls: [{ id: 'call_1', type: 'function', function: { name: '', arguments: '' } }] })
            + `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;
        const resp = new Response(body, { headers: { 'content-type': 'text/event-stream' } });
        const msg: any = await streamOAICompat(resp, () => {});
        expect(msg.tool_calls).toHaveLength(1);
        expect(msg.tool_calls[0].extra_content).toEqual(sig);
    });
});
