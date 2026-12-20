// tui-input-log.ts: what was typed is kept per workspace, so ↑ offers "/loop 5x say hi" and not only the bare prompt the chat stored.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inputLogPath, loadInputLog, appendInputLog } from '../tui/tui-input-log.ts';
import { setPast, entries } from '../tui/tui-input-history.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'fg-inlog-')); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); setPast([]); });

describe('input log', () => {
    it('keeps slash commands as typed, multi-line text whole, in order', () => {
        const p = inputLogPath('/work/a', dir);
        for (const t of ['/loop 5x say hi', 'two\nlines', '/goal ship it']) appendInputLog(p, t);
        expect(loadInputLog(p)).toEqual(['/loop 5x say hi', 'two\nlines', '/goal ship it']);
    });
    it('is per workspace and owner-only', () => {
        const a = inputLogPath('/work/a', dir), b = inputLogPath('/work/b', dir);
        expect(a).not.toBe(b);
        appendInputLog(a, 'x');
        expect(loadInputLog(b)).toEqual([]);
        expect(statSync(a).mode & 0o077).toBe(0);
    });
    it('does not keep a credential typed into /set', () => {
        const p = inputLogPath('/work/a', dir);
        for (const t of ['/set fg_openai_key sk-abc123', '/set fg_mcp_servers [{}]', '/set fg_openai_url http://u:pw@host/v1', '/set fg_thinking_level low']) appendInputLog(p, t);
        expect(loadInputLog(p)).toEqual(['/set fg_thinking_level low']);
    });
    it('ignores blank lines, an over-long entry and a damaged file', () => {
        const p = inputLogPath('/work/a', dir);
        appendInputLog(p, '   ');
        expect(loadInputLog(p)).toEqual([]);
        writeFileSync(p, JSON.stringify('x'.repeat(20_001)) + '\n');
        expect(loadInputLog(p)).toEqual([]);
        writeFileSync(p, '"ok"\nnot json\n\n42\n"also"\n');
        expect(loadInputLog(p)).toEqual(['ok', 'also']);
        expect(loadInputLog(join(dir, 'missing.jsonl'))).toEqual([]);
        expect(readFileSync(p, 'utf8')).toContain('not json');   // reading never rewrites it
    });
});

describe('the log joins the chats\' own past', () => {
    it('a text typed twice is offered once, at its latest place', () => {
        setPast(['say hi', 'other', '/loop 5x say hi', 'say hi']);   // chat-derived first, then the log
        expect(entries([])).toEqual(['other', '/loop 5x say hi', 'say hi']);
    });
});
