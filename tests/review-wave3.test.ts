// Regression tests for the 2026-12-15 deep review, wave 3 (persistence, workspace, UI races).
import { describe, it, expect } from 'vitest';
import { statusOf } from '../git/git-project.js';

describe('T3: file names that are object properties', () => {
    it('a file called constructor is added, not "already known"', () => {
        const st = statusOf({}, { constructor: { sha: 'a' } as any, toString: { sha: 'b' } as any });
        expect(st.added.sort()).toEqual(['constructor', 'toString']);
    });
});

describe('U5: tool approvals', () => {
    it('two questions are asked one after the other, and Stop denies both', async () => {
        const store = await import('../tui/tui-store.js');
        const first = store.askToolApproval({ toolName: 'write_file', summary: 'a' });
        const second = store.askToolApproval({ toolName: 'write_file', summary: 'b' });
        await Promise.resolve(); await Promise.resolve();
        store.dismissToolApproval();
        expect(await first).toBe('deny');
        expect(await second).toBe('deny');
    });
});

describe('U2: a deletion waits for the save that is running', () => {
    it('runs the operations of one chat in order, not beside each other', async () => {
        await import('../session-store.js');
        const mod: any = window;
        const log: string[] = [];
        let releaseSave!: () => void;
        mod.setSessionStore({
            replaceMessages: () => new Promise<void>(r => { log.push('save started'); releaseSave = () => { log.push('save done'); r(); }; }),
            deleteChat: async () => { log.push('deleted'); },
        });
        const saved = mod.sessionSaveHistory('c1', [{ role: 'user', content: 'x' }]);
        mod.sessionDeleteChat('c1');
        await Promise.resolve(); await Promise.resolve();
        expect(log).toEqual(['save started']);   // the deletion does not start until the save has finished
        releaseSave();
        expect(await saved).toBe(true);
        await new Promise(r => setTimeout(r, 0));
        expect(log).toEqual(['save started', 'save done', 'deleted']);
        mod.setSessionStore(null);
    });
    it('a save that arrives while an idle chat is being deleted waits for the deletion', async () => {
        await import('../session-store.js');
        const mod: any = window;
        const log: string[] = [];
        let releaseDelete!: () => void;
        mod.setSessionStore({
            deleteChat: () => new Promise<void>(r => { log.push('delete started'); releaseDelete = () => { log.push('delete done'); r(); }; }),
            replaceMessages: async () => { log.push('saved'); },
        });
        mod.sessionDeleteChat('c2');
        const saved = mod.sessionSaveHistory('c2', [{ role: 'user', content: 'x' }]);
        await Promise.resolve(); await Promise.resolve();
        expect(log).toEqual(['delete started']);
        releaseDelete();
        await saved;
        expect(log).toEqual(['delete started', 'delete done', 'saved']);
        mod.setSessionStore(null);
    });
});

describe('one reading of a workspace path (path-norm.ts)', () => {
    it('workspaceName, write-allow and the credential check agree', async () => {
        const { normalizeWorkspacePath } = await import('../path-norm.js');
        for (const [raw, want] of [['./a/./b//c/', 'a/b/c'], ['/workspace/x/../y', 'y'], ['C:\\dir\\f.txt', 'dir/f.txt'], ['./workspace/x', 'workspace/x']] as const)
            expect(normalizeWorkspacePath(raw).path, raw).toBe(want);
        expect(normalizeWorkspacePath('../x').error).toMatch(/outside the workspace/);
        const { parseWriteAllow, setWriteAllow, checkWriteAllowed } = await import('../write-allow.js');
        setWriteAllow(parseWriteAllow('out/'));
        try {
            expect(checkWriteAllowed('write_file', './out/./a.txt')).toBeNull();
            expect(checkWriteAllowed('write_file', '/workspace/out/a.txt')).toBeNull();
            expect(checkWriteAllowed('write_file', 'out/../src/a.txt')).toMatch(/outside/);
        } finally { setWriteAllow(null); }
    });
});

describe('message HTML cannot carry an inline action (a29e061 review, P1)', () => {
    it('data-onclick written by a model is dropped by the sanitizer, a plain attribute is kept', async () => {
        const { readFileSync } = await import('node:fs');
        const W: any = window;
        W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        await import('../settings-ui.ts');
        await import('../chat-render.ts');
        (0, eval)(readFileSync('public/vendor/purify.min.js', 'utf8'));
        W.marked = { parse: (t: string) => t };
        const html = W.renderMarkdown('<button data-onclick="deleteCurrentChat()" data-onchange="x()" title="t" data-ok="1">go</button>');
        expect(html).not.toMatch(/data-on/i);
        expect(html).toContain('title="t"');
    });
});

describe('review follow-ups', () => {
    it('one pasted Google key fills one slot, not GEMINI_API_KEY and GOOGLE_API_KEY both', async () => {
        const W: any = window; W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
        const { findKeysInText } = await import('../settings-ui.js');
        const found = findKeysInText('GOOGLE_API_KEY=AIzaSyDUMMYDUMMYDUMMYDUMMYDUMMYDUMMY12345');
        expect(Object.keys(found).length).toBe(1);
    });
    it('--write-allow refuses a NUL in an entry instead of becoming an empty list', async () => {
        const { parseWriteAllow } = await import('../write-allow.js');
        expect(() => parseWriteAllow('out/\u0000x')).toThrow(/NUL/);
    });
});

describe('NodeSqliteAdapter reads back what it logs (adapter drift)', () => {
    it('turn log and raw captures round-trip, limit 0 is empty, prune drops from a time on', async () => {
        const { NodeSqliteAdapter } = await import('../node-sqlite-adapter.js') as any;
        const a = new NodeSqliteAdapter(':memory:');
        await a.logTurn({ ts: '2026-01-01T00:00:00.000Z', chatId: 'c', type: 'step', toolCalls: [{ name: 'x' }], promptTokens: 5, latencyMs: 12 });
        await a.logTurn({ ts: '2026-01-02T00:00:00.000Z', chatId: 'c', type: 'step', round: 2 });
        const all = await a.loadTurnLog('c', 10);
        expect(all.map((r: any) => r.round ?? null)).toEqual([null, 2]);
        expect(all[0].toolCalls).toEqual([{ name: 'x' }]);
        expect(all[0].latencyMs).toBe(12);
        expect(await a.loadTurnLog('c', 0)).toEqual([]);
        await a.pruneTurnLogFrom('c', Date.parse('2026-01-02T00:00:00.000Z'));
        expect((await a.loadTurnLog('c', 10)).length).toBe(1);
        await a.saveRawMessage('c', { role: 'assistant', content: 'raw', kind: 'fn_tag_strip' });
        expect((await a.loadRawMessages('c'))[0]).toMatchObject({ role: 'assistant', content: 'raw', kind: 'fn_tag_strip' });
        await a.pruneRawFrom('c', 0);
        expect(await a.loadRawMessages('c')).toEqual([]);
        await a.close();
    });
});

describe('wave 6: another tab\'s tool choice reaches this tab', () => {
    it('a storage event on the disabled-tools key re-reads the enabled set in place', async () => {
        const { enabledTools } = await import('../config.js');
        const { KEYS } = await import('../storage-keys.js');
        expect(enabledTools.has('read_file')).toBe(true);
        localStorage.setItem(KEYS.DISABLED_TOOLS, JSON.stringify(['read_file']));
        window.dispatchEvent(new StorageEvent('storage', { key: KEYS.DISABLED_TOOLS }));
        expect(enabledTools.has('read_file')).toBe(false);
        localStorage.removeItem(KEYS.DISABLED_TOOLS);
        window.dispatchEvent(new StorageEvent('storage', { key: KEYS.DISABLED_TOOLS }));
        expect(enabledTools.has('read_file')).toBe(true);
    });
});

describe('wave 6: the fallback signal combiner lets go of the other signals', () => {
    it('aborts with the reason of the signal that fired', async () => {
        const { combineSignals } = await import('../abort.js');
        const anyFn = (AbortSignal as any).any; (AbortSignal as any).any = undefined;
        try {
            const a = new AbortController();
            const sig = combineSignals(a.signal, 60_000)!;
            const sig2 = combineSignals(a.signal, undefined);
            expect(sig2).toBe(a.signal);
            a.abort(new Error('stop'));
            expect(sig.aborted).toBe(true);
            expect((sig.reason as Error).message).toBe('stop');
        } finally { (AbortSignal as any).any = anyFn; }
    });
});

describe('wave 6: workspace-zip', () => {
    it('stores entries where there is no CompressionStream, and refuses a name that leaves the folder', async () => {
        const { zipFiles } = await import('../workspace/workspace-zip.js');
        const out = await zipFiles([{ name: 'a/b.txt', data: new TextEncoder().encode('hello hello hello hello') }]);
        expect(new DataView(out.buffer).getUint32(0, true)).toBe(0x04034b50);
        expect(new DataView(out.buffer).getUint16(8, true)).toBe(0);   // method 0: stored
        await expect(zipFiles([{ name: '../evil', data: new Uint8Array([1]) }])).rejects.toThrow(/leaves the archive/);
        await expect(zipFiles([{ name: 'a/../../evil', data: new Uint8Array([1]) }])).rejects.toThrow(/leaves the archive/);
    });
});
