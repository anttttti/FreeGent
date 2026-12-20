import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-ignore: plain .mjs
import { keepReasons } from '../scripts/bridge-keep-reasons.mjs';

// The uses scripts/bridge-to-imports.mjs --drop must see before it takes a name off window (each one broke something in the 2026-12-20 bridge work).
describe('bridge keep reasons', () => {
    let root = '';
    beforeAll(() => {
        root = mkdtempSync(join(tmpdir(), 'fg-bridge-'));
        mkdirSync(join(root, 'bench/browser/probes'), { recursive: true });
        writeFileSync(join(root, 'owner.ts'), "export function ownHandler() {}\nexport const row = `<button data-onclick=\"ownHandler('x')\">`;\nObject.assign(window, { ownHandler });\n");
        writeFileSync(join(root, 'user.ts'), "const w = window as any;\nw.aliasRead?.();\nconst { destructured } = globalThis as any;\n(globalThis as any).dotRead();\nconst d = dom.window;\nd.jsdomRead();\nconst other = { notAlias: 1 };\nother.plainProp;\nplainFree();\n");
        writeFileSync(join(root, 'index.html'), '<button onclick="plainOn(1)">');
        writeFileSync(join(root, 'bench/browser/probes/p.mjs'), "await page.evaluate(() => probeOnly());");
    });
    afterAll(() => rmSync(root, { recursive: true, force: true }));
    const names = ['ownHandler', 'aliasRead', 'destructured', 'dotRead', 'jsdomRead', 'plainOn', 'probeOnly', 'plainProp', 'plainFree', 'neverUsed'];
    it('keeps what a handler string, an alias read, a window access or a bench probe needs', () => {
        const why = keepReasons(root, 'owner.ts', names);
        expect(why.get('ownHandler')?.[0]).toMatch(/handler in owner\.ts/);   // the owner's own template string
        expect(why.get('aliasRead')?.join()).toMatch(/alias read in user\.ts/);
        expect(why.get('destructured')?.join()).toMatch(/alias read/);
        expect(why.get('dotRead')?.join()).toMatch(/window access in user\.ts/);
        expect(why.get('jsdomRead')?.join()).toMatch(/alias read/);   // dom.window
        expect(why.get('plainOn')?.join()).toMatch(/handler in index\.html/);
        expect(why.get('probeOnly')?.join()).toMatch(/bench browser\/probes\/p\.mjs/);
    });
    it('positive control: a name nothing but a free variable uses has no reason', () => {
        const why = keepReasons(root, 'owner.ts', names);
        expect(why.has('plainFree')).toBe(false);
        expect(why.has('plainProp')).toBe(false);
        expect(why.has('neverUsed')).toBe(false);
    });
});
