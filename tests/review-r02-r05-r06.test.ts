// Regression tests for the codex v0.61 commit-review findings R02, R05 and R06.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The deployment script lives in the bench repo (bench/deploy.sh; ./deploy.sh is a wrapper). A checkout without the bench repo has nothing to scan.
const DEPLOY_SH = join(__dirname, '..', 'bench', 'deploy.sh');

describe('R02: runner task label is text, not HTML', () => {
    it('does not create elements from a task title', async () => {
        document.body.innerHTML = '<div id="runner-current-task"></div>';
        const runner: any = await import('../runner.ts');
        runner._setRunnerChatIdForTest('chat-1');
        runner._updateRunnerCurrentTask({ path: 'fg-tasks/001-x.md', fm: { id: '1', title: '<img src=x onerror="window.__pwn=1">' } });
        const el = document.getElementById('runner-current-task')!;
        expect(el.querySelector('img')).toBeNull();
        expect(el.textContent).toContain('<img src=x');
    });
});

describe('R05: an expired negative tool format is renewed', () => {
    beforeEach(() => { localStorage.clear(); vi.useRealTimers(); });
    it('re-learns none after the TTL', async () => {
        const { recordToolFormat, getModelToolFormat } = await import('../models/model-caps.ts');
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-01-01'));
        recordToolFormat('p', 'm', 'none');
        expect(getModelToolFormat('p', 'm')).toBe('none');
        vi.setSystemTime(new Date('2026-01-09'));
        expect(getModelToolFormat('p', 'm')).toBe('openai');   // expired
        recordToolFormat('p', 'm', 'none');
        expect(getModelToolFormat('p', 'm')).toBe('none');     // renewed
        vi.useRealTimers();
    });
});

describe('R06: history secret scan under pipefail', () => {
    it.skipIf(!existsSync(DEPLOY_SH))('finds a secret early in a large commit, unless that line is allowlisted for that file', { timeout: 60_000 }, () => {
        const dir = mkdtempSync(join(tmpdir(), 'r06-'));
        const sh = (c: string) => execFileSync('bash', ['-c', c], { cwd: dir, encoding: 'utf8' });
        sh('git init -q && git config user.email a@b && git config user.name t && git commit -q --allow-empty -m base');
        const secret = 'ghp_' + 'A'.repeat(36);
        writeFileSync(join(dir, 'big.txt'), secret + '\n' + 'filler line\n'.repeat(200000));
        sh('git add . && git commit -q -m big');
        // The scan section of deploy.sh, run under its shell options. Only the history findings are read.
        const m = readFileSync(DEPLOY_SH, 'utf8').match(/# Verified false positives:[\s\S]*?(?=if \[ \$\{#LEAKS\[@\]\} -gt 0 \])/);
        expect(m).not.toBeNull();
        const scan = () => sh(`set -euo pipefail; SECRET_RE='ghp_[A-Za-z0-9]{36,}'; _PUSH_RANGE=HEAD~1..HEAD; ${m![0]}
            if printf '%s\\n' "\${LEAKS[@]:-}" | grep -c 'added in pending commit' >/dev/null; then echo FOUND; else echo MISSED; fi`).trim();
        expect(scan()).toBe('FOUND');
        // A hand-checked false positive is skipped by path and exact line, and only there.
        mkdirSync(join(dir, 'bench'));
        const hash = createHash('sha256').update(secret).digest('hex');
        writeFileSync(join(dir, 'bench', 'deploy-secret-allow.txt'), `${hash} other.txt\n`);
        expect(scan()).toBe('FOUND');
        writeFileSync(join(dir, 'bench', 'deploy-secret-allow.txt'), `${hash} big.txt\n`);
        expect(scan()).toBe('MISSED');
    });
});
