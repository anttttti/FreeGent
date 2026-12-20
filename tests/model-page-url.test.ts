import { describe, it, expect } from 'vitest';
import { modelPageUrl } from '../models/model-page-url.ts';

describe('modelPageUrl', () => {
    it('keeps a model id\'s slashes and encodes the rest of it', () => {
        expect(modelPageUrl('openrouter', 'vendor/model:free')).toBe('https://openrouter.ai/vendor/model');
        expect(modelPageUrl('nvidia', 'meta/llama 3?x#y')).toBe('https://build.nvidia.com/meta/llama%203%3Fx%23y');
        expect(modelPageUrl('google', 'gemini-2.5-flash')).toBe('https://ai.google.dev/gemini-api/docs/models#gemini-2.5-flash');
        expect(modelPageUrl('nous', 'stepfun/step-3.7-flash:free')).toBe('https://openrouter.ai/stepfun/step-3.7-flash');
    });
});
