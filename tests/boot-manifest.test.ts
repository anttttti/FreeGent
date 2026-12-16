import { describe, it, expect } from 'vitest';
import { spawnSync } from 'node:child_process';

describe('boot manifest and window bridge', () => {
    it('index.html, headless-runner.ts and tests/setup.js load what scripts/boot-manifest.json says, and no module put a new name on window', () => {
        const r = spawnSync(process.execPath, ['scripts/boot-manifest.mjs', '--check'], { encoding: 'utf8' });
        expect(r.stderr, 'run: node scripts/boot-manifest.mjs --write (only when the change is meant)').toBe('');
        expect(r.status).toBe(0);
    });
});
