// docs/models/catalog.md and default-priority.md are the source of the model catalog and the default priority list. The generated file must match them,
// and the parser must refuse what it cannot read exactly (a wrong cell would otherwise change a model's limits or context silently).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { FREE_MODEL_BLACKLIST } from '../config.ts';
// @ts-expect-error plain .mjs script, no types
import { generate, parseCatalog, parseDefaultList } from '../scripts/gen-model-catalog.mjs';

const ROW = '| `m/x` | Name | 2026-12 | 128 | 7 | text, image | yes | no | 20 requests/min; 50 requests/day; cooldown 604800000 ms | a note |';
const table = (...rows: string[]) => ['## Prov (`prov`)', '', '| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |', '|---|---|---|---|---|---|---|---|---|---|', ...rows].join('\n');

describe('the model files', () => {
    it('model-catalog.generated.ts is what the markdown files produce (run `npm run models:build`)', () => {
        expect(readFileSync('models/model-catalog.generated.ts', 'utf8')).toBe(generate());
    });
    it('every default entry is a catalog model, and nothing is listed twice', () => {
        const cat = parseCatalog(readFileSync('docs/models/catalog.md', 'utf8'));
        const list = parseDefaultList(readFileSync('docs/models/default-priority.md', 'utf8'), cat);
        expect(list.length).toBeGreaterThan(5);
        expect(new Set(list).size).toBe(list.length);
    });
});

describe('the default priority list', () => {
    const cat = parseCatalog(readFileSync('docs/models/catalog.md', 'utf8'));
    const list: string[] = parseDefaultList(readFileSync('docs/models/default-priority.md', 'utf8'), cat);
    it('has at least one model of every provider that has a catalog model, so no provider with a free model is left out', () => {
        // a provider whose catalog models are all blacklisted (Groq's free tier refuses an agent turn) has nothing to route to
        const missing = [...new Set(cat.filter((e: any) => !FREE_MODEL_BLACKLIST.has(`${e.provider}|${e.model}`)).map((e: any) => e.provider))].filter(p => !list.some(s => s.startsWith(p + '|')));
        expect(missing).toEqual([]);
    });
});

describe('parseCatalog', () => {
    it('reads every column, and unescapes the text cells', () => {
        const [e] = parseCatalog(table(ROW.replace('a note', 'a &lt;b&gt; &#124; c &amp; d')));
        expect(e).toEqual({ provider: 'prov', model: 'm/x', label: 'Name', released: '2026-12', contextK: 128, params: 7, media: ['text', 'image'], tools: true, thinking: false, rpm: 20, rpd: 50, cooldownMs: 604800000, note: 'a <b> | c & d' });
    });
    it('— means no params and no limits', () => {
        const [e] = parseCatalog(table(ROW.replace('| 7 |', '| — |').replace('20 requests/min; 50 requests/day; cooldown 604800000 ms', '—')));
        expect(e).toMatchObject({ params: null });
        expect(e).not.toHaveProperty('rpm');
    });
    it.each([
        ['a cell too many', ROW.replace('a note |', 'a note | x |')],
        ['a model id without backticks', ROW.replace('`m/x`', 'm/x')],
        ['a bad date', ROW.replace('2026-12', '2026')],
        ['a context that is not a number', ROW.replace('| 128 |', '| 128K |')],
        ['an unknown input kind', ROW.replace('text, image', 'text, audio')],
        ['tools other than yes/no', ROW.replace('| yes |', '| true |')],
        ['an unknown limit', ROW.replace('20 requests/min', '20 per minute')],
    ])('refuses %s', (_name, row) => { expect(() => parseCatalog(table(row))).toThrow(/catalog\.md:\d+/); });
    it('refuses a model listed twice and a row before any provider heading', () => {
        expect(() => parseCatalog(table(ROW, ROW))).toThrow(/listed twice/);
        expect(() => parseCatalog(ROW)).toThrow(/before any/);
    });
});

describe('parseDefaultList', () => {
    const cat = parseCatalog(table(ROW));
    it('reads the numbered order and ignores the other sections', () => {
        expect(parseDefaultList('# t\n\n## Order\n\n1. `prov|m/x` — because\n\n## Why\n\n- anything `x|y`', cat)).toEqual(['prov|m/x']);
    });
    it('refuses an unknown model, a gap in the numbers and a duplicate', () => {
        expect(() => parseDefaultList('## Order\n\n1. `prov|nope`', cat)).toThrow(/not in the catalog/);
        expect(() => parseDefaultList('## Order\n\n2. `prov|m/x`', cat)).toThrow(/expected 1/);
        expect(() => parseDefaultList('## Order\n\n1. `prov|m/x`\n2. `prov|m/x`', cat)).toThrow(/twice/);
    });
});
