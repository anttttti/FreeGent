import { describe, it, expect } from 'vitest';
import { buildChatPayload } from '../payload-builder.ts';

const msgs = [{ role: 'user', content: 'hi' }];
describe('the output limit field', () => {
    it('is max_completion_tokens for api.openai.com (its reasoning models refuse max_tokens) and max_tokens everywhere else (R20a-4)', () => {
        const oai: any = buildChatPayload({ provider: 'openai', url: 'https://api.openai.com/v1/chat/completions', model: 'gpt-5', key: 'k' }, { messages: msgs, maxTokens: 512 });
        expect(oai.max_completion_tokens).toBe(512);
        expect(oai.max_tokens).toBeUndefined();
        for (const ep of [{ provider: 'vllm', url: 'http://localhost:8000/v1/chat/completions', model: 'm', key: '' }, { provider: 'openrouter', url: 'https://openrouter.ai/api/v1/chat/completions', model: 'm', key: 'k' }, { provider: 'openai', url: 'https://gateway.example/v1/chat/completions', model: 'm', key: 'k' }]) {
            const b: any = buildChatPayload(ep, { messages: msgs, maxTokens: 512 });
            expect(b.max_tokens, ep.url).toBe(512);
            expect(b.max_completion_tokens, ep.url).toBeUndefined();
        }
    });
});
