import { modelPageUrl } from '../models/model-page-url.ts';

const W = window as any;
const SPEC = 'numes|deepseek/deepseek-v4.1-flash:free';
beforeAll(async () => { await import('../llm-loops.ts'); });
beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

it('needs a key, then routes to the Numes API through the proxy', () => {
    W.saveMainModelList([SPEC]);
    expect(W.getActiveMainModelList()).toEqual([]);
    localStorage.setItem('fg_numes_key', 'synthetic-numes-credential');
    expect(W.getActiveMainModelList()).toEqual([SPEC]);
    expect(W.oaiEndpoint()).toMatchObject({ provider: 'numes', model: 'deepseek/deepseek-v4.1-flash:free', key: 'synthetic-numes-credential',
        url: 'https://api.numes.ai/api/v1/chat/completions', proxy: true });
    expect(modelPageUrl('numes', 'x/y')).toBe('https://numes.ai/models');
});
