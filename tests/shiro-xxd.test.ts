import { describe, it, expect } from 'vitest';
import * as mod from '../shiro/commands/xxd';

const xxd: any = Object.values(mod).find((v: any) => v?.name === 'xxd');
const run = async (args: string[], stdin: string) => {
  const ctx: any = { args, fs: null, shell: null, cwd: '/', env: {}, stdin, stdout: '', stderr: '' };
  return { code: await xxd.exec(ctx), out: ctx.stdout as string, err: ctx.stderr as string };
};

describe('xxd', () => {
  it('dumps in rows of the width asked for, and refuses a width that would never advance (-c 0 looped forever)', async () => {
    const ok = await run(['-c', '4'], 'abcdefgh');
    expect(ok.code).toBe(0);
    expect(ok.out.trim().split('\n')).toHaveLength(2);
    for (const bad of ['0', '-3', 'x']) {
      const r = await run(['-c', bad], 'abcdefgh');
      expect(r.code, bad).toBe(1);
      expect(r.err, bad).toMatch(/invalid number of columns/);
    }
  });
});
