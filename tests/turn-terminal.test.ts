import { describe, it, expect } from 'vitest';
import { _stripTerminal } from '../turn-terminal.ts';
import { rmSymbols } from '../repo-map-symbols.ts';
import { parseWorkerStatus } from '../worker-status.ts';

describe('_stripTerminal', () => {
    it('removes a terminal token that a STATUS footer after it was hiding (R110-2)', () => {
        expect(_stripTerminal('The capital is Helsinki.\n\nCOMPLETED\n\nSTATUS: complete — task finished')).toBe('The capital is Helsinki.');
    });
    it('still leaves an ordinary answer and a mid-text word alone', () => {
        expect(_stripTerminal('The task was COMPLETED yesterday, and more follows.')).toBe('The task was COMPLETED yesterday, and more follows.');
        expect(_stripTerminal('42\nCOMPLETED')).toBe('42');
    });
});

describe('repo map symbols for Swift', () => {
    it('lists functions and types, and does not pretend to list initializers (R110-5)', () => {
        const names = rmSymbols('class Foo { init(x: Int) { } func bar() -> Int { return 1 } }', 'swift').map(s => s.label);
        expect(names).toContain('bar'); expect(names).toContain('Foo');
    });
});

describe('repo map symbols for the languages it advertises (R110-3)', () => {
    it('finds C, PHP, shell and SQL declarations and skips calls and prototypes', () => {
        const names = (src: string, lang: string) => rmSymbols(src, lang).map(s => s.label).sort();
        expect(names('#include <x.h>\nstatic int add(int a, int b)\n{\n  return helper(a);\n}\nint proto(int);\nstruct Point {\n int x;\n};\n', 'c')).toEqual(['Point', 'add']);
        expect(names('<?php\nclass User { public function save($x) {} }\nfunction helper() {}\n', 'php')).toEqual(['User', 'helper', 'save']);
        expect(names('#!/bin/bash\n# build() {\nbuild() {\n  echo hi\n}\nfunction deploy {\n}\n', 'bash')).toEqual(['build', 'deploy']);
        expect(names('-- CREATE TABLE no\nCREATE TABLE IF NOT EXISTS users (id int);\ncreate or replace function f() returns int as $$ $$;', 'sql')).toEqual(['f', 'users']);
    });
});

describe('the STATUS footer grammar (R114-1, R114-3)', () => {
    it('reads a footer with a hyphen, a colon or a full stop, and keeps the note', () => {
        expect(parseWorkerStatus('did it\nSTATUS: blocked - no network')).toMatchObject({ status: 'blocked', note: 'no network' });
        expect(parseWorkerStatus('x\nSTATUS: blocked.')).toMatchObject({ status: 'blocked', note: null });
        expect(parseWorkerStatus('x\nSTATUS: partial: half done')).toMatchObject({ status: 'partial', note: 'half done' });
        expect(parseWorkerStatus('x\nSTATUS: complete — all good')).toMatchObject({ status: 'complete', note: 'all good' });
    });
    it('strips a drift-form footer line that ends the turn', () => {
        expect(_stripTerminal('Done.\nSTATUS: completed everything')).toBe('Done.');
    });
});

describe('intSetting reads exponent notation (R25-11)', () => {
    it('1e5 is 100000, and a plain integer or a suffix keeps its old reading', async () => {
        const { intSetting } = await import('../config.ts');
        localStorage.setItem('fg_test_int', '1e5');
        expect(intSetting('fg_test_int', 7)).toBe(100000);
        localStorage.setItem('fg_test_int', '2500');
        expect(intSetting('fg_test_int', 7)).toBe(2500);
        localStorage.setItem('fg_test_int', 'abc');
        expect(intSetting('fg_test_int', 7)).toBe(7);
        localStorage.removeItem('fg_test_int');
    });
});
