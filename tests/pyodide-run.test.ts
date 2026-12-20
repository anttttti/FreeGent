// pyodide-run.ts on a real Pyodide: the program runs from its exact source, with sys.path as
// CPython sets it. (Output, exit status and file sync are compared with CPython by
// scripts/exec-diff.sh.)
import { runInPyodide, micropipPlan, boundedOutput } from '../pyodide/pyodide-run';
import { loadNodePyodide } from './parity-utils';

let py: any;
beforeAll(async () => { py = await loadNodePyodide(); }, 60_000);
const run = (code: string, files: Record<string, string> = {}) => runInPyodide(py, { code, files });

describe('pyodide-run', () => {
    it('output is bounded: the start is kept, then only the last part with a note, so the error at the end still shows', async () => {
        const b = boundedOutput(10, 6), enc = (t: string) => new TextEncoder().encode(t);
        for (const t of ['0123456789', 'abc', 'def', 'ghi', 'END']) b.write(enc(t));
        expect(new TextDecoder().decode(new Uint8Array(b.bytes().flatMap(x => [...x])))).toBe('0123456789\n[... 6 bytes of output cut ...]\nghiEND');
        const r = await run("print('x' * 5_500_000)\nprint('the end')");
        expect(r.stdout.length).toBeLessThan(5_200_000);
        expect(r.stdout).toMatch(/bytes of output cut/);
        expect(r.stdout.endsWith('the end\n')).toBe(true);
    }, 60_000);

    it('serializes staging, execution, output capture and cleanup on a shared interpreter', async () => {
        const results = await Promise.all([
            run('import asyncio\nawait asyncio.sleep(0.02)\nprint(open("input.txt").read())',{'input.txt':'first'}),
            run('print(open("input.txt").read())',{'input.txt':'second'}),
        ]);
        expect(results.map(result => [result.stdout,result.stderr,result.exit_code])).toEqual([['first\n','',0],['second\n','',0]]);
    });
    it('keeps whitespace-only lines inside string literals (Pyodide\'s eval_code emptied them)', async () => {
        const r = await run('code = """def f():\n    x = 1\n    \n    return x\n"""\nprint(repr(code))');
        expect(r.stdout).toBe("'def f():\\n    x = 1\\n    \\n    return x\\n'\n");
    });

    it('still runs code that is indented as a whole, and reports real indentation errors', async () => {
        expect((await run('    x = 1\n    print(x + 1)')).stdout).toBe('2\n');
        const bad = await run('x = 1\n  print(x)');
        expect([bad.exit_code, /IndentationError/.test(bad.stderr)]).toEqual([1, true]);
    });

    it('supports top-level await', async () => {
        expect((await run('import asyncio\nawait asyncio.sleep(0)\nprint("awaited")')).stdout).toBe('awaited\n');
    });

    it('starts sys.path with "" as python3 -c does; workspace sub-folders come after the standard library', async () => {
        const files = { 'lib/string.py': 'SHADOW = True\n', 'lib/helper.py': 'VALUE = 7\n' };
        const r = await run([
            'import sys, string',
            'print(repr(sys.path[0]), hasattr(string, "ascii_letters"), hasattr(string, "SHADOW"))',
            'import helper',
            'print(helper.VALUE)',
        ].join('\n'), files);
        expect(r.stdout).toBe("'' True False\n7\n");
    });
});

describe('imports that need micropip', () => {
    it('are installed under their distribution name and pin, and the ones with no Pyodide build get a note instead of a failing install', () => {
        expect(micropipPlan(['docx', 'pptx', 'reportlab', 'pypdf', 'duckdb', 'img2pdf'])).toEqual({
            install: ['python-docx', 'python-pptx', 'reportlab==4.4.4', 'pypdf'],
            notes: [expect.stringContaining('duckdb command in bash'), expect.stringContaining('Pillow')],
        });
    });
    it('says what to use instead when such a package is imported', async () => {
        const r = await run('import duckdb');
        expect(r.exit_code).toBe(1);
        expect(r.stdout + r.stderr).toMatch(/duckdb has no Pyodide build/);
    });
});
