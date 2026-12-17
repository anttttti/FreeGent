import { describe, it, expect, vi } from 'vitest';
import * as M from '../shiro/commands/line-endings.ts';

const cmds: any[] = Object.values(M).filter((c: any) => c && typeof c.exec === 'function');
const ctxFor = (content: string, args: string[]) => {
    const writeFile = vi.fn(async () => {});
    return { ctx: { args, cwd: '/', stdin: '', stdout: '', stderr: '', fs: { resolvePath: (p: string) => p, readFile: async () => content, writeFile } }, writeFile };
};

describe('dos2unix and unix2dos', () => {
    it('convert text, and leave a binary file as it is, as GNU does', async () => {
        expect(cmds.map(c => c.name).sort()).toEqual(['dos2unix', 'unix2dos']);
        for (const c of cmds) {
            const text = ctxFor(c.name === 'dos2unix' ? 'a\r\nb\r\n' : 'a\nb\n', ['f']);
            expect(await c.exec(text.ctx)).toBe(0);
            expect(text.writeFile).toHaveBeenCalledWith('f', c.name === 'dos2unix' ? 'a\nb\n' : 'a\r\nb\r\n');
            const bin = ctxFor('a\0b\r\n', ['f']);
            expect(await c.exec(bin.ctx)).toBe(0);
            expect(bin.writeFile).not.toHaveBeenCalled();
            expect(bin.ctx.stderr).toMatch(/Skipping binary file f/);
        }
    });
});
