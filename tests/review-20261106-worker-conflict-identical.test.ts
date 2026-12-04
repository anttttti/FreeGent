import { describe, it, expect, vi } from 'vitest';
import { resolveFileConflicts } from '../workers.ts';

describe('review: resolveFileConflicts identical versions handling', () => {
    it('auto-resolves when multiple (>2) workers write identical content without invoking the LLM', async () => {
        const mockLLM = vi.fn().mockResolvedValue('{"a.txt": "llm resolved"}');
        const conflicts = {
            'a.txt': {
                w1: 'export const x = 1;\n',
                w2: 'export const x = 1;\n',
                w3: 'export const x = 1;\n',
            },
        };

        const result = await resolveFileConflicts(conflicts, new Map([['a.txt', 'export const x = 0;\n']]), null, mockLLM);

        // When all workers wrote identical content, it should auto-merge without calling the LLM.
        expect(mockLLM).not.toHaveBeenCalled();
        expect(result.resolved['a.txt']).toBe('export const x = 1;\n');
        expect(result.stats.llm).toBe(0);
    });
});

describe('resolveFileConflicts reports the files it kept from a write-versus-delete conflict', () => {
    it('in `picked` and its count, also when no LLM merge is needed or the merge fails', async () => {
        const { resolveFileConflicts } = await import('../workers.ts');
        const snap = new Map<string, string>();
        // w1 wrote kept.txt while w2 deleted it: the writer's text is kept. conflict.txt needs the model (two different texts, no common base to merge).
        const noLlm = await resolveFileConflicts({ 'kept.txt': { w1: 'text', w2: null } }, snap, null, async () => { throw new Error('not called'); });
        expect(noLlm.picked).toEqual({ 'kept.txt': 'w1' });
        expect(noLlm.stats.picked).toBe(1);
        expect(noLlm.resolved['kept.txt']).toBe('text');
        const failed = await resolveFileConflicts({ 'kept.txt': { w1: 'text', w2: null }, 'conflict.txt': { w1: 'one\nA', w2: 'one\nB', w3: 'one\nC' } }, snap, null, async () => 'not json at all');
        expect(failed.picked).toEqual({ 'kept.txt': 'w1' });
        expect(failed.stats.picked).toBe(1);
        expect(failed.unresolved).toEqual(['conflict.txt']);
    });
});
