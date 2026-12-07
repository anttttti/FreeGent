// A model that needs every earlier reply's reasoning sent back (Vercel's Beam: HTTP 400 "Missing required parameter: 'messages[1].reasoning_content'")
// gets it, with a stand-in where it was not kept; every other provider still gets no reasoning_content.
import { describe, it, expect, afterEach } from 'vitest';
import { reasoningGoesBack, buildChatPayload, markModelNeedsReasoningEcho, modelNeedsReasoningEcho, clearReasoningEchoModels, withReasoningEcho, REASONING_NOT_KEPT } from '../payload-builder.ts';
import { isReasoningEchoDemand } from '../retry.js';

afterEach(() => clearReasoningEchoModels());
const beam = { provider: 'vercel', model: 'reflection/beam-free', url: 'https://x/v1/chat/completions', key: 'k' };
const history = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'Hi', reasoning_content: 'The user greets me.' },
    { role: 'user', content: 'list files' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'list_files', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'c1', name: 'list_files', content: 'a.py' },
];
const req = (ep: any) => buildChatPayload(ep, { messages: history, temperature: 0.5, maxTokens: 100 });
const assistants = (p: any) => p.messages.filter((m: any) => m.role === 'assistant');

describe('reasoning echo', () => {
    it('recognises the 400 that asks for the reasoning back', () => {
        expect(isReasoningEchoDemand("[vercel|reflection/beam-free] HTTP 400: Missing required parameter: 'messages[1].reasoning_content'. This model needs the reasoning of every earlier assistant message: send back the 'reasoning_content' returned with that message.")).toBe(true);
        expect(isReasoningEchoDemand('HTTP 400: maximum context length is 30000 tokens')).toBe(false);
        expect(isReasoningEchoDemand('HTTP 422: unknown field reasoning_content')).toBe(false);
        expect(isReasoningEchoDemand('HTTP 400: Extra inputs are not permitted: messages[2].reasoning_content')).toBe(false);
    });
    it('sends Vercel Beam every reply\'s reasoning, and a stand-in where none was kept', () => {
        expect(modelNeedsReasoningEcho('vercel|reflection/beam-free')).toBe(true);
        const [a, b] = assistants(req(beam));
        expect(a.reasoning_content).toBe('The user greets me.');
        expect(b.reasoning_content).toBe(REASONING_NOT_KEPT);
        expect(b.tool_calls).toHaveLength(1);
    });
    it('strips it for other providers and models, as before', () => {
        for (const ep of [{ ...beam, provider: 'kilo' }, { ...beam, model: 'other/model' }])
            for (const m of assistants(req(ep))) expect(m).not.toHaveProperty('reasoning_content');
    });
    it('sends it back only where the docs say the provider takes it (default: nowhere)', () => {
        for (const k of ['vllm|any', 'openrouter|deepseek/deepseek-v4-pro', 'openrouter|moonshotai/kimi-k2.6', 'openrouter|xiaomi/mimo-v2.5', 'nvidia|moonshotai/kimi-k2.6'])
            expect(reasoningGoesBack(k), k).toBe(true);
        for (const k of ['openrouter|meta-llama/llama-4', 'nvidia|z-ai/glm-5.3-flash', 'nvidia|deepseek-ai/deepseek-v4', 'groq|openai/gpt-oss-120b', 'requesty|x/deepseek', 'kilo|moonshotai/kimi', 'tokenharbor|deepseek-v4.1-flash:free', 'google|gemini-3-flash', 'custom|kimi', 'nous|deepseek'])
            expect(reasoningGoesBack(k), k).toBe(false);
        const ep = { ...beam, provider: 'openrouter', model: 'deepseek/deepseek-v4-pro' };
        expect(assistants(req(ep))[0].reasoning_content).toBe('The user greets me.');
        expect(assistants(req({ ...ep, provider: 'groq' }))[0]).not.toHaveProperty('reasoning_content');
    });
    it('a DeepSeek on OpenRouter that was learned from the 400 gets the stand-in where reasoning was not kept', () => {
        const ep = { ...beam, provider: 'openrouter', model: 'deepseek/deepseek-v4-pro' };
        markModelNeedsReasoningEcho('openrouter|deepseek/deepseek-v4-pro');
        const [a, b] = assistants(req(ep));
        expect(a.reasoning_content).toBe('The user greets me.');
        expect(b.reasoning_content).toBe(REASONING_NOT_KEPT);
    });
    it('with Preserve thinking off, no provider gets the reasoning back', () => {
        for (const [provider, model] of [['vllm', 'm'], ['openrouter', 'deepseek/deepseek-v4-pro']])
            for (const m of assistants(buildChatPayload({ ...beam, provider, model }, { messages: history, temperature: 0.5, maxTokens: 100, preserveThinking: false })))
                expect(m).not.toHaveProperty('reasoning_content');
    });
    it('recognises DeepSeek\'s 400 as a demand for the reasoning back', () => {
        expect(isReasoningEchoDemand('HTTP 400: The reasoning_content in the thinking mode must be passed back to the API.')).toBe(true);
    });
    it('a model learned from the 400 gets it from then on', () => {
        const ep = { ...beam, provider: 'openrouter', model: 'some/model' };
        expect(assistants(req(ep))[0]).not.toHaveProperty('reasoning_content');
        markModelNeedsReasoningEcho('openrouter|some/model');
        expect(assistants(req(ep))[0].reasoning_content).toBe('The user greets me.');
    });
    it('withReasoningEcho leaves the other roles alone and never sends an empty reasoning', () => {
        const out = withReasoningEcho([{ role: 'user', content: 'x' }, { role: 'assistant', content: null, reasoning_content: '  ' }]);
        expect(out[0]).toEqual({ role: 'user', content: 'x' });
        expect(out[1].reasoning_content).toBe(REASONING_NOT_KEPT);
    });
    it('the stand-in is cut by code point: an emoji at the cut is whole or absent, never half', () => {
        const text = 'a'.repeat(299) + '😀 and more';
        const r = (withReasoningEcho([{ role: 'assistant', content: text }]) as any)[0].reasoning_content;
        expect(r).toBe('a'.repeat(299) + '😀');
        expect(/[\ud800-\udbff](?![\udc00-\udfff])/.test(r)).toBe(false);
    });
    it('a reply without kept reasoning goes back with its own text, not the canned line the model would copy as its own reasoning', () => {
        const [a, b, c, d] = withReasoningEcho([
            { role: 'assistant', content: 'Let me read the notes.', reasoning_content: '' },
            { role: 'assistant', content: 'x'.repeat(1000) },
            { role: 'assistant', content: REASONING_NOT_KEPT, reasoning_content: REASONING_NOT_KEPT },   // a copy the model made earlier
            { role: 'assistant', content: 'Done.', reasoning_content: 'Checked the file.' }]);
        // a copy that went on writing (protocol tokens and a tool call as text) is no reasoning either
        const junk = `${REASONING_NOT_KEPT}<|constrain|><|end|>assistant to=run_workers<|channel|>analysis`;
        expect(withReasoningEcho([{ role: 'assistant', content: junk, reasoning_content: junk }])[0].reasoning_content).toBe(REASONING_NOT_KEPT);
        expect(a.reasoning_content).toBe('Let me read the notes.');
        expect(b.reasoning_content).toBe('x'.repeat(300));
        expect(c.reasoning_content).toBe(REASONING_NOT_KEPT);
        expect(d.reasoning_content).toBe('Checked the file.');
    });
});
