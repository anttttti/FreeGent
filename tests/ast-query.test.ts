import { describe, it, expect } from 'vitest';
import '../ast.ts';

const q = (content: string, lang: string, query: string) => (window as any)._astQueryContent(content, lang, query);
const fmt = (r: any[], query: string) => (window as any)._astFormatResults(r, query, 'f');

describe('ast_query', () => {
    it('finds JS functions, classes, imports with line numbers, sorted', () => {
        const src = "import a from 'x';\nfunction foo() {}\nclass Bar {}\nconst baz = (x) => x;\n";
        const r = q(src, 'javascript', 'symbols');
        expect(r.map((s: any) => [s.name, s.line])).toEqual(expect.arrayContaining([['foo', 2], ['Bar', 3]]));
        expect(r.map((s: any) => s.line)).toEqual([...r.map((s: any) => s.line)].sort((a, b) => a - b));
    });
    it('finds Python defs and classes', () => {
        const r = q("import os\ndef f():\n    pass\nclass C:\n    def m(self): pass\n", 'python', 'functions');
        expect(r.map((s: any) => s.name)).toEqual(expect.arrayContaining(['f', 'm']));
    });
    it('calls: lists the lines of a call, symbol_at picks the enclosing function', () => {
        const src = "function a() {\n  b();\n}\nfunction c() {\n  b();\n  b();\n}\n";
        expect(fmt(q(src, 'javascript', 'calls:b'), 'calls:b')).toContain('lines: 2, 5, 6');
        expect(q(src, 'javascript', 'symbol_at:5')[0].name).toBe('c');
    });
    it('Ruby calls: finds `foo` and `foo(1)` but not `foobar` (the paren is optional there)', () => {
        const src = "foobar(1)\nfoo 2\nfoo(3)\nfoo_baz\n";
        expect(q(src, 'ruby', 'calls:foo').map((r: any) => r.line)).toEqual([2, 3]);
    });
    it('empty input, unknown language and an empty result are answered, not thrown', () => {
        expect(q('', 'javascript', 'functions')).toEqual([]);
        expect(q('x', 'cobol', 'functions')).toEqual([]);
        expect(fmt([], 'functions')).toBe('No functions found in f.');
    });
});

describe('ast_query on Python (review of 3dcee09)', () => {
    const src = "class A:\n    def m(self):\n        return 1\n    X = 5\n\ndef f():\n    s = '''\n    def fake():\n        pass\n    '''\n    return s\n";
    it('symbol_at on a class-level assignment after a method is the class, not the method', () => {
        expect(q(src, 'python', 'symbol_at:4').map((r: any) => r.name)).toEqual(['A']);
        expect(q(src, 'python', 'symbol_at:3').map((r: any) => r.name)).toEqual(['m']);
    });
    it('a def inside a triple-quoted string is not a function', () => {
        expect(q(src, 'python', 'functions').map((r: any) => r.name)).toEqual(['m', 'f']);
    });
    it('an import inside a triple-quoted string is not an import, `import` or `from … import` alike (exploration X08)', () => {
        const s = "import os\nfrom sys import path\nDOC = '''\nimport fake\nfrom fake import x\n'''\n";
        expect(q(s, 'python', 'imports').map((r: any) => r.name)).toEqual(['import os', 'from sys import path']);
    });
    it('a call named in a docstring or a comment is not a call', () => {
        const s = "def f():\n    '''calls run() first'''\n    # then run()\n    run()\n";
        expect(fmt(q(s, 'python', 'calls:run'), 'calls:run')).toContain('lines: 4');
        expect(fmt(q(s, 'python', 'calls:run'), 'calls:run')).not.toMatch(/lines: [^\n]*[23]/);
    });
    it('a triple quote inside a comment does not hide the imports below it (codex review of 4f3068d)', () => {
        const s = "# a note with \"\"\" in it\nimport os\nfrom sys import path\n";
        expect(q(s, 'python', 'imports').map((r: any) => r.name)).toEqual(['import os', 'from sys import path']);
    });
    it('a # inside a one-line string is not a comment: a triple quote after it still opens a string (agy review of 55f34fc)', () => {
        const s = 'c = "#fff"; doc = \"\"\"\nnot code\n\"\"\"\nimport sys\ndef f():\n    pass\n';
        expect(q(s, 'python', 'imports').map((r: any) => r.name)).toEqual(['import sys']);
        expect(q(s, 'python', 'functions').map((r: any) => r.name)).toEqual(['f']);
    });
    it('a block of imports is one entry per line, each with its own line number', () => {
        const r = q("import os\nimport sys, re\nfrom a import b\n\nx = 1\n", 'python', 'imports');
        expect(r.map((x: any) => [x.line, x.name])).toEqual([[1, 'import os'], [2, 'import sys, re'], [3, 'from a import b']]);
    });
});

describe('ast_query on C/C++', () => {
    it('finds functions across a return type on the previous line, and a run of blank lines does not take quadratic or worse time', () => {
        const r = q('static int\nadd(int a, int b)\n{\n  return a + b;\n}\n\nvoid run() {\n  if (x) {\n  }\n}\n', 'cpp', 'symbols');
        expect(r.map((x: any) => x.name)).toEqual(expect.arrayContaining(['add', 'run']));
        const t = performance.now();
        q('\n'.repeat(8000) + 'x\n', 'cpp', 'symbols');
        expect(performance.now() - t).toBeLessThan(1000);   // 138 s with the old pattern
    });
});

describe('ast_query on Java and C#', () => {
    it('finds methods with modifiers, generics and throws', () => {
        const java = 'class A {\n  public static void main(String[] args) {\n  }\n  private List<String> names(int n) throws IOException {\n  }\n  void run() { if (x) {} }\n}\n';
        expect(q(java, 'java', 'functions').map((x: any) => x.name)).toEqual(expect.arrayContaining(['main', 'names', 'run']));
        const cs = 'class A {\n  public async Task<int> Load(int n) {\n  }\n  internal static string Name() {\n  }\n}\n';
        expect(q(cs, 'csharp', 'functions').map((x: any) => x.name)).toEqual(expect.arrayContaining(['Load', 'Name']));
    });
    it('a long run of blank space does not freeze the query (it grew with the square of the run)', () => {
        for (const lang of ['java', 'csharp']) {
            const t = performance.now();
            q('class A {\n' + ' '.repeat(40000) + 'x\n' + '\n'.repeat(40000), lang, 'symbols');
            expect(performance.now() - t, lang).toBeLessThan(1000);
        }
    });
});
