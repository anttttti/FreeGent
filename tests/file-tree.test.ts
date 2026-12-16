import { describe, it, expect } from 'vitest';
import { buildFileTreeFrom } from '../file-tree.js';

describe('buildFileTreeFrom', () => {
    it('nests files under their folders and strips the prefix', () => {
        const t = buildFileTreeFrom([{ name: 'local/a.txt' }, { name: 'local/src/b.ts' }, { name: 'local/src/lib/c.ts' }], 'local/');
        expect(t.files.map(f => f.name)).toEqual(['local/a.txt']);
        expect(t.dirs.get('src')!.files.map(f => f.name)).toEqual(['local/src/b.ts']);
        expect(t.dirs.get('src')!.dirs.get('lib')!.files).toHaveLength(1);
    });
    it('an empty-folder marker makes the folders and no file', () => {
        const t = buildFileTreeFrom([{ name: 'x/y/' }]);
        expect(t.dirs.get('x')!.dirs.get('y')!.files).toEqual([]);
        expect(t.files).toEqual([]);
    });
});
