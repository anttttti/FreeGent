import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { parseActions, runActions, installInlineActions } from '../inline-actions.js';

const W = globalThis as any;
beforeEach(() => { document.body.innerHTML = ''; });

describe('inline actions', () => {
    it('parses lists of calls with literal arguments, this, event and names', () => {
        const calls = parseActions(`switchSettingsTab('voice');populateVoiceTab();foo?.(1, "a,b", true, this.value, event)`);
        expect(calls.map(c => c.name)).toEqual(['switchSettingsTab', 'populateVoiceTab', 'foo']);
        expect(calls[2].optional).toBe(true);
        expect(calls[2].args.map(a => a.kind)).toEqual(['lit', 'lit', 'lit', 'value', 'event']);
        expect((calls[2].args[1] as any).v).toBe('a,b');
    });
    it('refuses anything that is not a list of calls', () => {
        for (const bad of ['alert(1)+2', 'a.b(1)', 'f(document.cookie)', 'x=1', 'f(function(){})', '']) {
            if (bad === '') { expect(parseActions(bad)).toEqual([]); continue; }
            expect(() => parseActions(bad), bad).toThrow();
        }
    });
    it('runs a delegated click with the element, its value and the event, and honours stopPropagation', () => {
        installInlineActions(document.body);
        const seen: any[] = [];
        W.__act = (...a: any[]) => seen.push(a);
        W.__stop = (e: Event) => e.stopPropagation();
        document.body.innerHTML = `<div data-onclick="__act('outer')"><button id="b" data-onclick="__act('inner', 7);__stop(event)">x</button></div>`;
        (document.getElementById('b') as HTMLElement).click();
        expect(seen).toEqual([['inner', 7]]);   // stopped: the outer element's handler did not run
        document.body.innerHTML = `<input id="i" value="v" data-onchange="__act(this.value)">`;
        document.getElementById('i')!.dispatchEvent(new Event('change', { bubbles: true }));
        expect(seen.at(-1)).toEqual(['v']);
        delete W.__act; delete W.__stop;
    });
    it('does not run text that is not a call, and says so once', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const el = document.createElement('div');
        runActions('alert(document.cookie)', el, new Event('click'));
        runActions('alert(document.cookie)', el, new Event('click'));
        expect(warn).toHaveBeenCalledTimes(1);
        warn.mockRestore();
    });
    it('the shipped markup has no inline handler attributes left', () => {
        for (const f of ['index.html', 'init.ts', 'settings-ui.ts'])
            expect(readFileSync(f, 'utf8').replace(/<!--[\s\S]*?-->/g, '').match(/ on(?:click|change|input|keydown|mouseenter|mouseleave)=/g) ?? [], f).toEqual([]);
    });
    it('every handler in the shipped markup and templates parses', () => {
        for (const f of ['index.html', 'init.ts', 'settings-ui.ts']) {
            // ${…} interpolations stand for a literal here: what they produce is a jsArg() string or a number.
            const text = readFileSync(f, 'utf8').replace(/\$\{(?:[^{}]|\{[^{}]*\})*\}/g, '0');
            const found = [...text.matchAll(/ data-on(?:click|change|input|keydown|mouseenter|mouseleave)="([^"]*)"/g)].map(m => m[1].replace(/&quot;/g, '"'));
            expect(found.length, f).toBeGreaterThan(0);
            for (const expr of found) expect(() => parseActions(expr), `${f}: ${expr}`).not.toThrow();
        }
    });
});
