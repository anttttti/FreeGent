// W1: parallel workers share one workspace and one FWFileSystem. Real execute_code runs (the browser bash) of two workers of the same
// run_workers call must not see each other's staged edits or /tmp files, and each must still see its own on its next run.
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { setWorkspaceAdapter } from '../workspace.ts';
import { newShell, resetShell } from '../shiro/shell-singleton.ts';
import { workspaceEpoch } from '../exec-limits.ts';

const W = window as any;
let disk: Record<string, string>;
// The shell reads raw records, which the workspace adapter does not cover (IndexedDB in the browser).
vi.mock('../workspace.ts', async (orig) => ({
    ...await orig<any>(),
    readWorkspaceFile: async (p: string) => (p in disk ? { name: p, content: disk[p], encoding: null } : null),
}));
let a: any, b: any;

beforeAll(async () => {
    await import('../tools.ts'); await import('../workers.ts');
    (globalThis as any).Worker ??= function () {};
    // The sandbox frame's part (exec-sandbox/bash-run.ts), in process: a new shell for the call's scope.
    W.runWithWasm = async (code: string, _p: unknown, _t: unknown, scope?: string) => {
        const r = await (await newShell(scope)).exec(code);
        return { stdout: r.stdout ?? '', stderr: r.stderr ?? '', exit_code: r.exitCode ?? 0 };
    };
});
beforeEach(async () => {
    localStorage.clear();
    localStorage.setItem('fg_sandbox_provider', 'wasm');
    W.mainAgentRole = null;
    disk = { 'a.txt': 'original\n' };
    setWorkspaceAdapter({
        agentReadFile: async (p: string) => { if (!(p in disk)) throw new Error('ENOENT'); return disk[p]; },
        agentListFiles: async () => Object.keys(disk).map(name => ({ name, size: disk[name].length, lastModified: Date.now() })),
        agentWriteFile: async (p: string, c: string) => { disk[p] = c; },
        agentDeleteFile: async (p: string) => { delete disk[p]; },
        agentFileMtime: async (p: string) => (p in disk ? 1 : null),
        agentListFilesInDir: async () => [],
    } as any);
    resetShell();
    const snapshot = await W.takeWorkspaceSnapshot();
    const peers: any[] = [];
    const ctx = () => ({ snapshot, staging: new Map(), binary: new Map(), depth: 0, codeBinary: new Set(), peers, epoch: workspaceEpoch() });
    a = ctx(); b = ctx(); peers.push(a, b);
});
afterAll(() => { setWorkspaceAdapter(null); resetShell(); });

const run = async (ctx: any, code: string) => JSON.stringify(await W.executeToolAsync('execute_code', { language: 'bash', code }, ctx));

describe('W1: execute_code of parallel workers', () => {
    it('a sibling does not see a staged edit; its author still does', async () => {
        a.staging.set('a.txt', 'edited by A\n');
        expect(await run(a, 'cat a.txt')).toContain('edited by A');
        const seenByB = await run(b, 'cat a.txt');
        expect(seenByB).toContain('original');
        expect(seenByB).not.toContain('edited by A');
        expect(await run(a, 'cat a.txt')).toContain('edited by A');
    });
    it('a sibling does not see a file the other worker\'s code created', async () => {
        await run(a, 'echo from-A > made.txt');
        expect(a.staging.get('made.txt')).toBe('from-A\n');
        expect(await run(b, 'cat made.txt 2>/dev/null || echo absent')).toContain('absent');
        expect(await run(a, 'cat made.txt')).toContain('from-A');
    });
    it('a sibling does not see a deletion', async () => {
        await run(a, 'rm a.txt');
        expect(a.staging.get('a.txt')).toBe(null);
        expect(await run(b, 'cat a.txt')).toContain('original');
        expect(await run(a, 'cat a.txt 2>/dev/null || echo absent')).toContain('absent');
    });
    it('/tmp is per worker', async () => {
        await run(a, 'echo secret-A > /tmp/scratch');
        expect(await run(b, 'cat /tmp/scratch 2>/dev/null || echo absent')).toContain('absent');
        expect(await run(a, 'cat /tmp/scratch')).toContain('secret-A');
    });
});

describe('/set count keys', () => {
    it('only token-count keys read k/m as a count', async () => {
        const { RAW_COUNT_KEYS } = await import('../panel-defs.ts');
        expect(RAW_COUNT_KEYS.has('fg_openai_context')).toBe(true);
        expect(RAW_COUNT_KEYS.has('fg_rate_limit_cooldown_min')).toBe(false);
    });
});
