// A model that rejects the thinking controls (NVIDIA z-ai/glm-5.3: "Unsupported parameter(s): `reasoning_budget`") is remembered and sent without them.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { buildChatPayload, markModelRejectsThinkingFields, modelRejectsThinkingFields, clearThinkingFieldRefusals, stripThinkingFields, hasThinkingFields } from '../payload-builder.ts';
import { isThinkingFieldRefusal } from '../retry.js';

afterEach(() => clearThinkingFieldRefusals());
const nv = { provider: 'nvidia', model: 'z-ai/glm-5.3', url: 'https://x/v1/chat/completions', key: 'k' };
const req = (ep: any) => buildChatPayload(ep, { messages: [{ role: 'user', content: 'hi' }], temperature: 0.5, maxTokens: 100, thinkingBudget: 4096 });

describe('thinking-field refusal', () => {
    it('recognises a 400 that names a thinking control as unsupported', () => {
        expect(isThinkingFieldRefusal('[nvidia|z-ai/glm-5.3] HTTP 400: Validation: Unsupported parameter(s): `reasoning_budget`')).toBe(true);
        expect(isThinkingFieldRefusal('HTTP 400: unknown field "enable_thinking"')).toBe(true);
        expect(isThinkingFieldRefusal('HTTP 400: extra inputs are not permitted: thinking_token_budget')).toBe(true);
    });
    it('ignores other errors', () => {
        expect(isThinkingFieldRefusal('HTTP 400: maximum context length is 30000 tokens')).toBe(false);
        expect(isThinkingFieldRefusal('HTTP 429: reasoning_budget exceeded, unsupported plan')).toBe(false);
        expect(isThinkingFieldRefusal('HTTP 400: At most 0 image(s) may be provided')).toBe(false);
    });
    it('sends the control until the model is marked, then leaves it out', () => {
        expect(req(nv).reasoning_budget).toBe(4096);
        markModelRejectsThinkingFields('nvidia|z-ai/glm-5.3');
        expect(modelRejectsThinkingFields('nvidia|z-ai/glm-5.3')).toBe(true);
        const p = req(nv);
        expect(p.reasoning_budget).toBeUndefined();
        expect(p.chat_template_kwargs).toBeUndefined();
        expect(req({ ...nv, model: 'other/model' }).reasoning_budget).toBe(4096);   // another model keeps it
    });
    it('stripThinkingFields drops every thinking control and keeps the rest', () => {
        const p = stripThinkingFields({ model: 'm', temperature: 1, reasoning_budget: 1, thinking: { type: 'enabled' }, thinking_token_budget: 2, chat_template_kwargs: { enable_thinking: true, preserve_thinking: true, other: 1 } });
        expect(p).toEqual({ model: 'm', temperature: 1, chat_template_kwargs: { other: 1 } });
        expect(stripThinkingFields({ model: 'm', chat_template_kwargs: { enable_thinking: false } })).toEqual({ model: 'm' });
    });
    it('Vultr: Off sends reasoning.enabled:false (probed against both free models), any other level sends nothing', () => {
        const vu = { provider: 'vultr', model: 'qwen3.8-flash-next:free', url: 'https://api.vultrinference.com/v1/chat/completions', key: 'k' };
        const r = (thinkingBudget: number) => buildChatPayload(vu, { messages: [{ role: 'user', content: 'hi' }], temperature: 0.5, maxTokens: 100, thinkingBudget });
        expect(r(0).reasoning).toEqual({ enabled: false });
        expect(r(4096).reasoning).toBeUndefined();
        expect(stripThinkingFields(r(0)).reasoning).toBeUndefined();
        expect(buildChatPayload({ ...vu, model: 'not-a-thinking-model' }, { messages: [{ role: 'user', content: 'hi' }], temperature: 0.5, maxTokens: 100, thinkingBudget: 0 }).reasoning).toBeUndefined();   // a model the catalog does not mark as thinking refuses the field
    });
    it('NVIDIA Off sends enable_thinking:false (omitting it leaves a Qwen3 template thinking), and a refusal strips it (ZE38)', () => {
        const off = buildChatPayload(nv, { messages: [{ role: 'user', content: 'hi' }], temperature: 0.5, maxTokens: 100, thinkingBudget: 0 });
        expect(off.chat_template_kwargs).toEqual({ enable_thinking: false });
        expect(off.reasoning_budget).toBeUndefined();
        expect(hasThinkingFields(off)).toBe(true);
        expect(stripThinkingFields(off).chat_template_kwargs).toBeUndefined();
    });
    it('a refusal survives a reload within the hour, and a stale one does not (Q21)', async () => {
        const bridge = (window as any).clearLearnedRefusals;   // a fresh copy of the module re-registers it on window: put the first one back
        try {
            markModelRejectsThinkingFields('nvidia|z-ai/glm-5.3');
            expect(JSON.parse(localStorage.getItem('fg_thinking_refusals')!)['nvidia|z-ai/glm-5.3']).toBeTypeOf('number');
            vi.resetModules();
            const fresh = await import('../payload-builder.ts');   // a new page: the map is empty, storage is not
            expect(fresh.modelRejectsThinkingFields('nvidia|z-ai/glm-5.3')).toBe(true);
            localStorage.setItem('fg_thinking_refusals', JSON.stringify({ 'nvidia|old': Date.now() - 2 * 3_600_000 }));
            vi.resetModules();
            expect((await import('../payload-builder.ts')).modelRejectsThinkingFields('nvidia|old')).toBe(false);
        } finally { (window as any).clearLearnedRefusals = bridge; localStorage.removeItem('fg_thinking_refusals'); }
    });
    it('hasThinkingFields: a request built before the model was marked still has them, one built after does not', () => {
        const before = req(nv);
        markModelRejectsThinkingFields('nvidia|z-ai/glm-5.3');
        expect(hasThinkingFields(before)).toBe(true);   // llm-loops resends this one without them instead of failing the worker turn
        expect(hasThinkingFields(req(nv))).toBe(false);
        expect(hasThinkingFields(stripThinkingFields(before))).toBe(false);
    });
    it('is forgotten when the model list is saved (a custom model whose URL changed keeps its provider|model key)', () => {
        markModelRejectsThinkingFields('custom|m');
        (globalThis as any).saveCustomModels([{ provider: 'custom', model: 'm', name: 'M', url: 'http://new-server:8000/v1' }]);
        expect(modelRejectsThinkingFields('custom|m')).toBe(false);
    });
});
