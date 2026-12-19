// The headless document is a JSDOM inside the Node process: a <script> or inline handler written into it (a preview page, a model's HTML) must not run there.
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('headless JSDOM', () => {
    it('does not run scripts written into its document, still has window.eval, and gives one function per window method', () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-jsdom-'));
        try {
            const out = join(root, 'out.json'), fixture = join(root, 'f.mjs');
            writeFileSync(fixture, `
                import { writeFileSync } from 'node:fs';
                const { dom } = await import(${JSON.stringify(pathToFileURL(resolve('bootstrap-jsdom.ts')).href)});
                const d = dom.window.document;
                const s = d.createElement('script'); s.textContent = 'window.__ranScript = 1'; d.body.appendChild(s);
                const img = d.createElement('img'); img.setAttribute('onerror', 'window.__ranHandler = 1'); img.src = 'x:'; d.body.appendChild(img);
                await new Promise(r => setTimeout(r, 50));
                const w = globalThis.window;
                writeFileSync(${JSON.stringify(out)}, JSON.stringify({ idbRange: typeof globalThis.IDBKeyRange?.bound + ',' + typeof dom.window.IDBKeyRange?.only, script: dom.window.__ranScript ?? null, handler: dom.window.__ranHandler ?? null, eval: typeof dom.window.eval, sameFn: w.setTimeout === w.setTimeout && w.addEventListener === w.addEventListener }));
                process.exit(0);
            `);
            spawnSync(process.execPath, ['--import', 'tsx', fixture], { cwd: resolve('.'), encoding: 'utf8', timeout: 60_000 });
            expect(JSON.parse(readFileSync(out, 'utf8'))).toEqual({ idbRange: 'function,function', script: null, handler: null, eval: 'function', sameFn: true })   // sameFn: window.fn is one function, so a listener added through the window can be removed;
        } finally { rmSync(root, { recursive: true, force: true }); }
    }, 90_000);
});
