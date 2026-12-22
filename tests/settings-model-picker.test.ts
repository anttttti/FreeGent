// The model pickers in Settings name their callback in data-onselect, and _comboSelect looks that name up on window: a callback that is only exported is never
// called, and the choice is silently not saved (87db7eb removed two of them from window).
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import '../settings-ui';

const src = readFileSync(resolve(__dirname, '../settings-ui.ts'), 'utf8');
const callbacks = [...new Set([...src.matchAll(/_renderModelChoice\([^,]+,[^,]+, '(\w+)'|data-onselect="(\w+)"/g)].map(m => m[1] ?? m[2]))];

describe('model picker callbacks', () => {
    it('finds the pickers', () => expect(callbacks.sort()).toEqual(['_selectUtilityModel', '_selectWorkerModel']));
    it.each(callbacks)('%s is reachable by name', name => expect(typeof (window as any)[name]).toBe('function'));
});
