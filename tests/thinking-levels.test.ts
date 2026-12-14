// The thinking levels (settings-defs.ts THINKING_LEVELS): one list read by the WebUI toolbar, the TUI (flag, /thinking, Settings panel) and fg-run,
// and mapped to each provider's own budget or effort.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { THINKING_LEVELS, THINKING_LEVEL_LABELS, isThinkingLevel } from '../settings-defs.ts';
import { SETTINGS_DEF, keyedFields, numberFieldError } from '../panel-defs.ts';
import { buildChatPayload } from '../payload-builder.ts';
import { HELP } from '../bin/route.mjs';

const W = window as any;
beforeAll(async () => {
    W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    await import('../settings-ui.ts');
});
beforeEach(() => { localStorage.clear(); });
afterEach(() => { localStorage.clear(); document.body.innerHTML = ''; });

const budget = (provider: string, level: string) => { localStorage.setItem('fg_thinking_level', level); return W.thinkingLevelBudget(provider); };
const payload = (provider: string, thinkingBudget: number, model = 'm') =>
    buildChatPayload({ provider, model } as any, { messages: [{ role: 'user', content: 'hi' }], maxTokens: 100, stream: true, thinkingBudget } as any) as any;

describe('thinking levels', () => {
    it('are the common ones, each with a label', () => {
        expect([...THINKING_LEVELS]).toEqual(['default', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
        for (const l of THINKING_LEVELS) expect(THINKING_LEVEL_LABELS[l]).toBeTruthy();
        expect(isThinkingLevel('xhigh')).toBe(true);
        expect(isThinkingLevel('extreme')).toBe(false);
    });

    it('a stored value that is not a level reads as default, not as off', () => {
        localStorage.setItem('fg_thinking_level', 'medum');
        expect(W.getThinkingLevel()).toBe('default');
        expect(W.thinkingLevelBudget('custom')).toBe(-1);   // -1: no thinking field is sent
    });

    it.each(['google', 'nvidia', 'custom'])('%s: the budget grows with the level, and xhigh and max stay above high', provider => {
        const b = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(l => budget(provider, l));
        expect(b[0]).toBe(0);
        for (let i = 1; i < b.length; i++) expect(b[i], `${provider} step ${i}`).toBeGreaterThan(b[i - 1]);
        expect(budget(provider, 'default')).toBe(-1);
    });

    it('Requesty gets every level as its own effort (minimal is sent as low, which it does not document)', () => {
        const effort = (l: string) => payload('requesty', budget('requesty', l)).reasoning_effort;
        expect(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(effort)).toEqual(['none', 'low', 'low', 'medium', 'high', 'xhigh', 'max']);
        expect(effort('default')).toBeUndefined();
    });

    it('MoonMath, which has low, high and max, sends max for xhigh and max', () => {
        const effort = (l: string) => payload('moonmath', budget('moonmath', l), 'deepseek-v4.1-flash').reasoning_effort;
        expect(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(effort)).toEqual(['none', 'low', 'low', 'high', 'max', 'max', 'max']);
    });

    it('Google gets reasoning_effort, the field its OpenAI-compatible endpoint documents (the Anthropic-shaped thinking field was ignored); Off is "none" on 2.5 only', () => {
        const eff = (b: number, model = 'gemini-3.5-flash-lite') => payload('google', b, model).reasoning_effort;
        expect(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'].map(l => eff(budget('google', l)))).toEqual(['minimal', 'low', 'medium', 'high', 'high', 'high']);
        expect(payload('google', 49152).thinking).toBeUndefined();
        expect(eff(0, 'gemini-2.5-flash-lite')).toBe('none');
        expect(eff(0, 'gemini-3.5-flash-lite')).toBeUndefined();   // Gemini 3 and 4 cannot be turned off
        expect(eff(-1, 'gemini-2.5-flash-lite')).toBeUndefined();                            // default: nothing is sent
    });

    it('the WebUI toolbar offers all of them, in order, with the saved one selected', () => {
        document.body.innerHTML = '<select id="hdr-reasoning"></select><span id="hdr-model-display"></span>';
        localStorage.setItem('fg_thinking_level', 'xhigh');
        W.updateActiveModelDisplay();
        const sel = document.getElementById('hdr-reasoning') as HTMLSelectElement;
        expect([...sel.options].map(o => o.value)).toEqual([...THINKING_LEVELS]);
        expect([...sel.options].find(o => o.value === 'xhigh')!.textContent).toBe('Thinking: XHigh');
        expect(sel.value).toBe('xhigh');
        sel.value = 'max'; W.applyHdrReasoning();
        expect(localStorage.getItem('fg_thinking_level')).toBe('max');
    });

    it('the WebUI worker budget select reaches the XHigh and Max budgets', () => {
        const html = readFileSync(`${process.cwd()}/index.html`, 'utf8');
        const sel = html.slice(html.indexOf('id="worker-thinking-budget"'), html.indexOf('</select>', html.indexOf('id="worker-thinking-budget"')));
        expect([...sel.matchAll(/<option value="(-?\d+)"/g)].map(m => m[1])).toEqual(['-1', '0', '512', '1024', '8192', '24576', '32768', '49152']);
    });

    it('the TUI Settings panel has the level (every one of them) and the worker budget, and /set checks both', () => {
        const fields = keyedFields(SETTINGS_DEF);
        const level: any = fields.find(f => f.key === 'fg_thinking_level');
        expect(level.kind).toBe('select');
        expect(level.options.map((o: any) => o.value)).toEqual([...THINKING_LEVELS]);
        const worker: any = fields.find(f => f.key === 'fg_worker_thinking_budget');
        expect(numberFieldError(worker, '-1')).toBeNull();
        expect(numberFieldError(worker, '49152')).toBeNull();
        expect(numberFieldError(worker, '-2')).toMatch(/at least -1/);
        expect(numberFieldError(worker, 'high')).toMatch(/not a number/);
    });
});

describe('thinking level on the command line', () => {
    const run = (file: string, ...a: string[]) => spawnSync(process.execPath, ['--import', 'tsx', file, ...a], { cwd: process.cwd(), encoding: 'utf8', input: '', timeout: 60_000,
        env: { ...process.env, FREEWORKER_PROVIDER: '', FREEGENT_THINKING_LEVEL: '' } });
    it('fg-run takes the new levels and still refuses a typo', () => {
        expect(run('fg-run.ts', '--help').stderr).toMatch(/--thinking-level <level>\s+Thinking: default\|off\|minimal\|low\|medium\|high\|xhigh\|max/);
        const r = run('fg-run.ts', '--prompt', 'hi', '--thinking-level', 'extreme');
        expect(r.status).toBe(2);
        expect(r.stderr).toContain('default, off, minimal, low, medium, high, xhigh, max');
    }, 90_000);
    it('the TUI refuses an unknown level or a missing one before it draws anything', () => {
        for (const a of [['--thinking-level', 'extreme'], ['--thinking-level']]) {
            const r = run('fg-tui.tsx', ...a);
            expect(r.status, a.join(' ')).toBe(2);
            expect(r.stderr).toContain('--thinking-level takes default, off, minimal, low, medium, high, xhigh, max');
        }
    }, 90_000);
    it('freegent --help names every level and the TUI options that were missing from it', () => {
        for (const w of ['xhigh', '--thinking-level', '--privacy', '--developer-key', '--log-file', '--detect-local', '--yolo', '/thinking', '--temperature', '--version'])
            expect(HELP, w).toContain(w);
    });
});
