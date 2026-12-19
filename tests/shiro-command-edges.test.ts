// Edge cases of small Shiro commands found by the 2026-12-17 examination sweep (C1, C3, C4, C6).
import { describe, it, expect } from 'vitest';
import { base32Cmd as base32 } from '../shiro/commands/base32';
import { expand } from '../shiro/commands/expand';
import { unexpand } from '../shiro/commands/unexpand';
import { factorCmd as factor } from '../shiro/commands/factor';
import { comm } from '../shiro/commands/comm';

const run = async (cmd: any, args: string[], stdin = '', fs: any = { resolvePath: (f: string) => f }) => {
    const ctx: any = { args, fs, shell: null, cwd: '/', env: {}, stdin, stdout: '', stderr: '' };
    const code = await cmd.exec(ctx);
    return { code, out: ctx.stdout, err: ctx.stderr };
};

describe('small command edges', () => {
    it('base32 -d refuses a character outside the alphabet unless -i, as base64 does', async () => {
        expect((await run(base32, ['-d'], 'MFRGG!!!\n')).code).toBe(1);
        expect((await run(base32, ['-d'], 'MFRGG===\n'))).toMatchObject({ code: 0, out: 'abc' });
        expect((await run(base32, ['-d', '-i'], 'MFR!GG===\n'))).toMatchObject({ code: 0, out: 'abc' });
    });
    it('expand and unexpand refuse -t 0 instead of throwing', async () => {
        expect(await run(expand, ['-t', '0'], 'a\tb')).toMatchObject({ code: 1, err: expect.stringContaining('invalid tab size') });
        expect(await run(unexpand, ['-t', '0'], 'a       b')).toMatchObject({ code: 1 });
        expect((await run(expand, ['-t', '4'], 'a\tb')).out).toBe('a   b');
    });
    it('factor names a number past 2^53 as too large, not as invalid', async () => {
        expect((await run(factor, ['777777777777777767'])).err).toMatch(/too large/);
        expect((await run(factor, ['12abc'])).err).toMatch(/not a valid positive integer/);
        expect((await run(factor, ['12'])).out).toBe('12: 2 2 3\n');
    });
    it('comm names the operand that could not be read', async () => {
        const fs = { resolvePath: (f: string) => f, readFile: async (f: string) => { if (f === 'b') throw new Error('ENOENT'); return 'x\n'; } };
        expect((await run(comm, ['a', 'b'], '', fs)).err).toBe('comm: b: No such file or directory\n');
    });
});
