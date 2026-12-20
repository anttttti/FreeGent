// The app page's script-src has no 'unsafe-inline': every inline script in index.html is allowed by its hash, and an edited one stops running until its hash follows.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
// @ts-ignore: plain .mjs
import { moduleFiles } from '../scripts/module-files.mjs';
import { createHash } from 'node:crypto';

const html = readFileSync('index.html', 'utf8');
const scriptSrc = /http-equiv="Content-Security-Policy" content="script-src ([^;"]*)/.exec(html)![1].split(' ');

describe('Content-Security-Policy of index.html', () => {
    it('does not allow inline scripts in general', () => {
        expect(scriptSrc).not.toContain("'unsafe-inline'");
    });
    it('lists exactly the hashes of the inline scripts', () => {
        const actual = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map(m => `'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
        expect(scriptSrc.filter(s => s.startsWith("'sha256-")).sort()).toEqual(actual.sort());
    });
    it('no markup of the app has an inline event handler (the policy drops them without a word; write data-on<event>, inline-actions.ts)', () => {
        const found: string[] = [];
        for (const f of ['index.html', ...moduleFiles('.')]) {
            if (f === 'exec-sandbox-host.ts') continue;   // its one handler is in the sandbox frame's document, which the frame host loads
            readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
                if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
                if (/(^|[\s`'"])on[a-z]+=\\?["']/.test(line)) found.push(`${f}:${i + 1}: ${line.trim().slice(0, 120)}`);
            });
        }
        expect(found).toEqual([]);
    });
    it('the frame host runs nothing outside an opaque origin', () => {
        expect(readFileSync('public/fg-frame.html', 'utf8')).toContain("if (self.origin !== 'null' || parent === self) return;");
    });
});
