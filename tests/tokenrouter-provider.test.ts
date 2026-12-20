import { modelPageUrl } from '../models/model-page-url.ts';

const W = window as any;
const SPEC = 'tokenrouter|deepseek/deepseek-v4.1-flash-1214-free';
beforeAll(async () => { await import('../llm-loops.ts'); });
beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

it('needs a key, then routes to the TokenRouter API through the proxy', () => {
    W.saveMainModelList([SPEC]);
    expect(W.getActiveMainModelList()).toEqual([]);
    localStorage.setItem('fg_tokenrouter_key', 'synthetic-tokenrouter-credential');
    expect(W.getActiveMainModelList()).toEqual([SPEC]);
    expect(W.oaiEndpoint()).toMatchObject({ provider: 'tokenrouter', model: 'deepseek/deepseek-v4.1-flash-1214-free', key: 'synthetic-tokenrouter-credential',
        url: 'https://api.tokenrouter.com/v1/chat/completions', proxy: true });
    expect(modelPageUrl('tokenrouter', 'x/y')).toBe('https://tokenrouter.com/');
});
