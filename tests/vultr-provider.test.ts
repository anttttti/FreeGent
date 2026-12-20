import { modelPageUrl } from '../models/model-page-url.ts';

const W = window as any;
const SPEC = 'vultr|qwen3.8-flash-next:free';
beforeAll(async () => { await import('../llm-loops.ts'); });
beforeEach(() => localStorage.clear());
afterEach(() => localStorage.clear());

it('needs a key, then calls the Vultr API directly (it echoes browser origins)', () => {
    W.saveMainModelList([SPEC]);
    expect(W.getActiveMainModelList()).toEqual([]);
    localStorage.setItem('fg_vultr_key', 'synthetic-vultr-credential');
    expect(W.getActiveMainModelList()).toEqual([SPEC]);
    expect(W.oaiEndpoint()).toMatchObject({ provider: 'vultr', model: 'qwen3.8-flash-next:free', key: 'synthetic-vultr-credential',
        url: 'https://api.vultrinference.com/v1/chat/completions', proxy: false });
    expect(modelPageUrl('vultr', 'qwen3.8-flash-next:free')).toBe('https://api.vultrinference.com/docs/models/qwen3.8-flash-next%3Afree');
});
