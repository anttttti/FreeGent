import { describe, it, expect } from 'vitest';
import { column } from '../shiro/commands/column';

describe('column', () => {
  it('lays out 200,000 entries (Math.max(...spread) over that many raised a RangeError)', async () => {
    const ctx: any = { args: [], fs: null, shell: null, cwd: '/', env: {}, stdin: Array.from({ length: 200000 }, (_, i) => 'e' + i).join('\n'), stdout: '', stderr: '' };
    expect(await column.exec(ctx)).toBe(0);
    expect(ctx.stderr).toBe('');
    expect(ctx.stdout).toContain('e199999');
  });
});

import { fold as foldCmd } from '../shiro/commands/fold';
import * as stringsMod from '../shiro/commands/strings';
describe('numeric options', () => {
  it('fold -w and strings -n refuse a value that is not a number instead of doing nothing with exit 0', async () => {
    const run = async (cmd: any, args: string[], stdin: string) => { const ctx: any = { args, fs: null, shell: null, cwd: '/', env: {}, stdin, stdout: '', stderr: '' }; return { code: await cmd.exec(ctx), err: ctx.stderr as string }; };
    const strings: any = Object.values(stringsMod).find((v: any) => v?.name === 'strings');
    expect((await run(foldCmd, ['-w', 'x'], 'aaaa')).code).toBe(1);
    expect((await run(strings, ['-n', 'xyz'], 'hello world')).code).toBe(1);
  });
});
