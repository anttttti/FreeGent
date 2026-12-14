import { describe, it, expect } from 'vitest';
import { transformTS } from '../shiro/commands/jseval/module-transform.ts';

describe('transformTS keeps what is not a type', () => {
    it('keeps `a as b` in an import or export list, and still strips casts', () => {
        expect(transformTS('import { readFile as rf, x as y } from "fs";')).toBe('import { readFile as rf, x as y } from "fs";');
        expect(transformTS('export { a as b };')).toBe('export { a as b };');
        expect(transformTS('const z = (q as any);')).toBe('const z = (q );');
    });
    it('an `import type` without a semicolon removes only itself, also over several lines', () => {
        expect(transformTS('import type { Foo } from "foo"\nconst x = 1;')).toBe('\nconst x = 1;');
        expect(transformTS('import type {\n A,\n B\n} from "foo";\nconst y = 2;')).toBe('\nconst y = 2;');
    });
});
