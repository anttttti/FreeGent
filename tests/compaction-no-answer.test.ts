// A summary request whose models give no response tries the whole list before it backs off, like the main loop (it stopped at the fourth).
import { describe, it, expect, vi } from 'vitest';
const models = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock('../config.js', async (orig) => ({ ...(await orig<any>()), getActiveMainModelList: () => models.list }));
vi.mock('../models/model-router.js', async (orig) => ({ ...(await orig<any>()), specToEndpoint: (spec: string) => { const [provider, model] = spec.split('|'); return { provider, model, url: `https://${provider}.test/${model}` }; } }));
import { _makeCompactRetryHandler } from '../llm-shared';

const at = (spec: string) => { const [provider, model] = spec.split('|'); return { provider, model, url: `https://${provider}.test/${model}` }; };

describe('compaction requests that never get an answer', () => {
    it('try every model in the list, then back off', () => {
        const list = Array.from({ length: 8 }, (_, i) => `kilo|compact-walk-${i}`);
        models.list = list;
        let ep: any = at(list[0]);
        const h = _makeCompactRetryHandler({ getEp: () => ep, setEp: (e: any) => { ep = e; }, onNote: () => {} });
        const tried = new Set([`${ep.provider}|${ep.model}`]);
        for (let n = 0; n < list.length - 1; n++) { h(n, new Error('Load failed'), 3000); tried.add(`${ep.provider}|${ep.model}`); }
        expect([...tried].sort()).toEqual([...list].sort());
        expect(h(8, new Error('Load failed'), 3000)).toBe(3000);
    });
});

describe('compaction requests a custom server refuses as such', () => {
    it('stop after a few HTTP 400 answers instead of 20 (R105 carryover)', () => {
        models.list = [];
        const ep: any = { provider: 'custom', model: 'm', url: 'http://127.0.0.1:1/v1' };
        const h = _makeCompactRetryHandler({ getEp: () => ep, setEp: () => {}, onNote: () => {} });
        const answers = Array.from({ length: 5 }, (_, n) => h(n, new Error('HTTP 400: bad request'), 3000));
        expect(answers.indexOf(false)).toBeGreaterThanOrEqual(0);
        expect(answers.indexOf(false)).toBeLessThanOrEqual(2);
    });
});
