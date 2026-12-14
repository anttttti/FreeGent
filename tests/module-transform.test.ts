import { describe, it, expect } from 'vitest';
import { transformTS, transformESModules } from '../shiro/commands/jseval/module-transform.ts';

describe('transformTS keeps what is not a type', () => {
    it('keeps `a as b` in an import or export list, and still strips casts', () => {
        expect(transformTS('import { readFile as rf, x as y } from "fs";')).toBe('import { readFile as rf, x as y } from "fs";');
        expect(transformTS('export { a as b };')).toBe('export { a as b };');
        expect(transformTS('import React, { useState as useS } from "react";')).toBe('import React, { useState as useS } from "react";');
        expect(transformTS('const z = (q as any);')).toBe('const z = (q );');
    });
    it('keeps the false branch of a ternary whose true branch is parenthesized', () => {
        expect(transformTS('const v = flag ? (x) : y, w = 2;')).toBe('const v = flag ? (x) : y, w = 2;');
        expect(transformTS('f(flag ? (a) : b, c)')).toBe('f(flag ? (a) : b, c)');
        expect(transformTS('const g = (n: number): string => String(n);')).toBe('const g = (n)=> String(n);');
    });
    it('an `import type` without a semicolon removes only itself, also over several lines', () => {
        expect(transformTS('import type { Foo } from "foo"\nconst x = 1;')).toBe('\nconst x = 1;');
        expect(transformTS('import type {\n A,\n B\n} from "foo";\nconst y = 2;')).toBe('\nconst y = 2;');
    });
});

describe('transformESModules', () => {
    it('reads $-named bindings in imports', () => {
        expect(transformESModules('import $ from "jq";\nimport { a as $b, c } from "m";\nimport * as $ns from "n";'))
            .toBe('const $ = require("jq");\nconst { a: $b, c } = require("m");\nconst $ns = require("n");');
    });
});
