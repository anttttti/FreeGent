// Regression tests for the 2026-12-15 deep review, wave 3 (persistence, workspace, UI races).
import { describe, it, expect } from 'vitest';
import { statusOf } from '../git-project.js';

describe('T3: file names that are object properties', () => {
    it('a file called constructor is added, not "already known"', () => {
        const st = statusOf({}, { constructor: { sha: 'a' } as any, toString: { sha: 'b' } as any });
        expect(st.added.sort()).toEqual(['constructor', 'toString']);
    });
});

describe('U5: tool approvals', () => {
    it('two questions are asked one after the other, and Stop denies both', async () => {
        const store = await import('../tui-store.js');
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
