// Agy harness review 5.5: the container listing leaves out .git, node_modules and __pycache__ (head -500 was filled with .git/objects).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DockerFsAdapter } from '../node-fs-adapter.ts';

describe('DockerFsAdapter listing', () => {
    it('asks find to prune the noisy directories', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'fg-fakedocker-')), log = join(dir, 'args.log');
        writeFileSync(join(dir, 'docker'), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\nprintf '12\\t1700000000.5\\t/app/a.py\\n'\n`);
        chmodSync(join(dir, 'docker'), 0o755);
        const prev = process.env.PATH; process.env.PATH = `${dir}:${prev}`;
        try {
            const files = await new DockerFsAdapter('ctr').agentListFiles();
            expect(files[0]).toMatchObject({ name: '/app/a.py', size: 12 });
            expect(readFileSync(log, 'utf8')).toMatch(/-name \.git -o -name node_modules -o -name __pycache__ \\\) -prune -o/);
        } finally { process.env.PATH = prev; }
    });
});
