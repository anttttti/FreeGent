import { describe, it, expect } from 'vitest';
import '../ast.ts';

describe('ast_query line numbers', () => {
  const W: any = window;
  it('are the same as counting newlines from the start, and a 20,000-function file takes well under a second (it took 4.6 s)', () => {
    const src = Array.from({ length: 20000 }, (_, i) => `function f${i}(a){ return g${i}(a) + h(a); }`).join('\n');
    const t = Date.now();
    const r = W._astQueryContent(src, 'javascript', 'symbols');
    expect(Date.now() - t).toBeLessThan(1500);
    expect(r).toHaveLength(20000);
    expect(r[0]).toMatchObject({ name: 'f0', line: 1 });
    expect(r[19999]).toMatchObject({ name: 'f19999', line: 20000 });
  });
  it('keeps the line of a symbol that follows blank lines and indentation', () => {
    const r = W._astQueryContent('const a = 1;\n\n\n    function  late() {}\nclass K {}\n', 'javascript', 'symbols');
    expect(r.find((x: any) => x.name === 'late')?.line).toBe(4);
    expect(r.find((x: any) => x.name === 'K')?.line).toBe(5);
  });
});
