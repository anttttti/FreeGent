import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createNativeExec } from '../native-exec.js';

describe('execute_code and the git files that run programs', () => {
    it('says so when a run edits .git/config or an existing hook', async () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-git-guard-'));
        try {
            mkdirSync(join(root, '.git', 'hooks'), { recursive: true });
            writeFileSync(join(root, '.git', 'config'), '[core]\n');
            writeFileSync(join(root, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\n');
            const run = createNativeExec({ workspaceRoot: root });
            const quiet = await run('bash', 'true');
            expect(quiet.warning).toBeUndefined();
            const edited = await run('bash', 'sleep 0.05; echo "[core]\\n  fsmonitor = x" >> .git/config; echo "echo hi" >> .git/hooks/pre-commit');
            expect(edited.warning).toMatch(/changed .*\.git\/config/);
            expect(edited.warning).toMatch(/\.git\/hooks\/pre-commit/);
        } finally { rmSync(root, { recursive: true, force: true }); }
    });
});
