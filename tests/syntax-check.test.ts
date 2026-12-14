// syntax-check.test.ts — first direct coverage for checkJs/checkHtml/syntaxCheckable
// (wave O1, item O1-2): only JSONC_RE was exercised before, indirectly via
// finish-summary.test.ts. The JSX heuristic caused a real incident (chat log 45cdc500);
// these tests pin the suppression cases named in the module header.
import { checkSyntax, syntaxCheckable, JSONC_RE } from '../syntax-check.js';

describe('syntaxCheckable', () => {
    it('accepts js/mjs/cjs/html/htm and plain json', () => {
        for (const p of ['a.js', 'a.mjs', 'a.cjs', 'a.html', 'dir/page.htm', 'a.HTML', 'data.json'])
            expect(syntaxCheckable(p)).toBe(true);
    });
    it('rejects css/ts/tsx/jsx, extensionless, and JSONC-convention json', () => {
        for (const p of ['a.css', 'a.ts', 'a.tsx', 'a.jsx', 'noext', 'tsconfig.json', 'tsconfig.app.json',
            'jsconfig.json', '.vscode/settings.json', '.vscode/tasks.json'])
            expect(syntaxCheckable(p)).toBe(false);
    });
    it('JSONC_RE matches the documented convention files only', () => {
        expect(JSONC_RE.test('tsconfig.json')).toBe(true);
        expect(JSONC_RE.test('src/.vscode/launch.json')).toBe(true);
        expect(JSONC_RE.test('package.json')).toBe(false);
        expect(JSONC_RE.test('data.json')).toBe(false);
    });
});

describe('checkSyntax — JSON', () => {
    it('returns null for valid JSON', async () => {
        expect(await checkSyntax('a.json', '{"a":1,"b":[true,null]}')).toBeNull();
    });
    it('reports a SyntaxError with path:line:col for invalid JSON', async () => {
        const r = await checkSyntax('a.json', '{"a":1,}');
        expect(r).toMatch(/^a\.json:\d+:\d+: SyntaxError/);
        expect(r).not.toContain('position');   // the V8 place is cut from the message
    });
    it('treats blank/whitespace-only text as a placeholder, not a broken file', async () => {
        expect(await checkSyntax('a.json', '   \n ')).toBeNull();
        expect(await checkSyntax('a.js', '')).toBeNull();
    });
    it('does not check tsconfig.json (comments are convention there)', async () => {
        expect(await checkSyntax('tsconfig.json', '{ /* comment */ }')).toBeNull();
    });
});

describe('checkSyntax — JS', () => {
    it('accepts a valid ES module', async () => {
        expect(await checkSyntax('a.js', 'import x from "y";\nexport default 1;\n')).toBeNull();
    });
    it('accepts classic-script-only syntax in .js (either-kind routing)', async () => {
        expect(await checkSyntax('a.js', 'with (o) { x = 1; }\n')).toBeNull();
    });
    it('accepts export in .js (module kind parses) but reports it in .cjs (script kind)', async () => {
        expect(await checkSyntax('a.js', 'export {};\n')).toBeNull();
        expect(await checkSyntax('a.cjs', 'export {};\n')).toMatch(/SyntaxError/);
    });
    it('reports a genuine syntax error with a frame', async () => {
        const r = await checkSyntax('a.js', 'const a = 1;\nfunction () {\n');
        expect(r).toMatch(/^a\.js:\d+:\d+: SyntaxError/);
        expect(r).toContain('^');
    });
    it('does not report arrow JSX (() => <div/>) — the incident case from the module header', async () => {
        expect(await checkSyntax('app.js', 'const C = () => <div className="x"/>;\nexport default C;\n')).toBeNull();
    });
    it('does not report ternary JSX (p ? <b/> : <i/>)', async () => {
        expect(await checkSyntax('app.js', 'const C = (p) => p ? <b/> : <i/>;\n')).toBeNull();
    });
    // acorn stops at its first error, so a real error AFTER the first JSX cannot be seen (that file is not checkable, as before: `return (<div/>)` was always like this);
    // the old version of this test passed only because the arrow JSX itself was reported, at the JSX, not at the real error.
    it('still reports a real error that comes before the JSX', async () => {
        const r = await checkSyntax('app.js', 'const d = = 1;\nconst C = () => <div/>;\n');
        expect(r).toEqual(expect.any(String));          // a real error object, not a null fall-through
        expect(r).toMatch(/^app\.js:1:\d+: SyntaxError/);
    });
    it('does not report a fragment or an element as a prop value, but reports a "<" that opens no tag', async () => {
        expect(await checkSyntax('app.js', 'const A = () => <>x</>;\n')).toBeNull();
        expect(await checkSyntax('app.js', 'const el = <Foo bar={<Baz/>}/>;\n')).toBeNull();
        expect(await checkSyntax('app.js', 'const y = 1 +< ;\n')).toMatch(/SyntaxError/);
    });
    it('accepts a hashbang', async () => {
        expect(await checkSyntax('a.mjs', '#!/usr/bin/env node\nconsole.log(1);\n')).toBeNull();
    });
});

describe('checkSyntax — HTML', () => {
    it('returns null for a clean page', async () => {
        const html = '<html>\n<body>\n<script>\nconst x = 1;\n</script>\n</body>\n</html>\n';
        expect(await checkSyntax('p.html', html)).toBeNull();
    });
    it('reports an inline-script error with the position shifted into HTML coordinates', async () => {
        const html = '<html>\n<body>\n<script>\nconst x = ;\n</script>\n</body>\n</html>\n';
        const r = await checkSyntax('p.html', html);
        expect(r).toMatch(/^p\.html:4:\d+: SyntaxError/);   // bad line is HTML line 4
        expect(r).toContain('in the <script> at line 3');
    });
    it('skips external scripts (src=)', async () => {
        expect(await checkSyntax('p.html', '<script src="a.js">const x = ;</script>')).toBeNull();
    });
    it('checks application/json script blocks and names the type', async () => {
        const r = await checkSyntax('p.html', '<script type="application/json">{"a":}</script>');
        expect(r).toMatch(/SyntaxError/);
        expect(r).toContain('application/json');
        expect(await checkSyntax('p.html', '<script type="application/json">{"a":1}</script>')).toBeNull();
    });
    it('checks importmap blocks as JSON', async () => {
        expect(await checkSyntax('p.html', '<script type="importmap">{"imports":{}}</script>')).toBeNull();
        expect(await checkSyntax('p.html', '<script type="importmap">{"imports":}</script>')).toMatch(/SyntaxError/);
    });
    it('checks any +json script type as JSON', async () => {
        expect(await checkSyntax('p.html', '<script type="application/manifest+json">{"name":}</script>')).toMatch(/SyntaxError/);
    });
    it('an inline script with a data-src attribute is still checked', async () => {
        expect(await checkSyntax('p.html', '<script data-src="x.js">const x = ;</script>')).toMatch(/SyntaxError/);
        expect(await checkSyntax('p.html', '<script src="x.js">const x = ;</script>')).toBeNull();
    });
    it('skips other types (text/babel, templates)', async () => {
        expect(await checkSyntax('p.html', '<script type="text/babel">const x = ;</script>')).toBeNull();
    });
    it('a ">" inside a quoted attribute does not end the tag (attribute-list rule)', async () => {
        const r = await checkSyntax('p.html', '<script data-x="a>b">const y = ;</script>');
        expect(r).toMatch(/SyntaxError/);
    });
});
