// codex N23: setup() fixes the workspace, the session store and the model for the process; a later call that names another one used to be answered from the first.
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('headless setup() is process-scoped', () => {
    it('refuses a second call that names another workspace, and accepts the same one or none', () => {
        const root = mkdtempSync(join(tmpdir(), 'fg-setup-scope-'));
        try {
            const a = join(root, 'a'), b = join(root, 'b'); mkdirSync(a); mkdirSync(b);
            const fixture = join(root, 'fixture.mjs'), out = join(root, 'out.json');
            writeFileSync(fixture, `
                import { writeFileSync } from 'node:fs';
                globalThis.fetch = async () => new Response('{"data":[]}', { headers: { 'Content-Type': 'application/json' } });
                const { setup } = await import(${JSON.stringify(pathToFileURL(resolve('headless-runner.ts')).href)});
                const res = {};
                const base = { provider: 'openai', model: 'm1', apiKey: 'k', apiUrl: 'http://127.0.0.1:9/v1', sessionDbPath: ${JSON.stringify(join(root, 's.db'))}, logFile: null };
                await setup({ ...base, workspaceRoot: ${JSON.stringify(a)} });
                res.same = await setup({ ...base, workspaceRoot: ${JSON.stringify(a)} }).then(() => 'ok', e => String(e.message));
                res.none = await setup({}).then(() => 'ok', e => String(e.message));
                res.other = await setup({ ...base, workspaceRoot: ${JSON.stringify(b)} }).then(() => 'ok', e => String(e.message));
                res.model = await setup({ ...base, workspaceRoot: ${JSON.stringify(a)}, model: 'm2' }).then(() => 'ok', e => String(e.message));
                writeFileSync(${JSON.stringify(out)}, JSON.stringify(res)); process.exit(0);
            `);
            const r = spawnSync(process.execPath, ['--import', 'tsx', fixture], { cwd: resolve('.'), encoding: 'utf8', timeout: 90_000, env: { ...process.env, FREEGENT_SESSION_DB: join(root, 's.db') } });
            const res = JSON.parse(require('node:fs').readFileSync(out, 'utf8'));
            expect(res.same).toBe('ok'); expect(res.none).toBe('ok');
            expect(res.other).toMatch(/already set up.*workspaceRoot.*cannot change/);
            expect(res.model).toMatch(/model "m1".*cannot change/);
            void r;
        } finally { rmSync(root, { recursive: true, force: true }); }
    }, 120_000);
});
