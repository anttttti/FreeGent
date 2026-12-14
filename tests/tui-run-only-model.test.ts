// A model named on the command line (--model / --llm) in the terminal UI is for that run: saveProfile (on exit) leaves it out of the profile and of the ranking,
// as --detect-local's model is left out. (One that the profile already held is not registered by the run, so it stays.)
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('a startup model is not saved with the profile', () => {
    it('is left out of the saved entries and ranking when this run registered it', () => {
        const scratch = mkdtempSync(join(tmpdir(), 'fg-tui-run-only-'));
        try {
            const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-'], {
                cwd: resolve('.'),
                env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', XDG_CONFIG_HOME: scratch },
                encoding: 'utf8',
                timeout: 20_000,
                input: `
                    import assert from 'node:assert/strict';
                    import fs from 'node:fs';
                    import { syncBuiltinESMExports } from 'node:module';
                    const profilePath = ${JSON.stringify(resolve('fg-current-profile.json'))};
                    let settings = {}, written = null;
                    const read = fs.readFileSync, write = fs.writeFileSync, rename = fs.renameSync;
                    fs.readFileSync = (path, ...a) => path === profilePath ? JSON.stringify({ settings }) : read(path, ...a);
                    fs.writeFileSync = (path, data, ...a) => String(path).startsWith(profilePath) ? void (written = JSON.parse(data)) : write(path, data, ...a);
                    fs.renameSync = (from, to, ...a) => String(to) === profilePath ? undefined : rename(from, to, ...a);
                    syncBuiltinESMExports();
                    globalThis.fetch = async () => { throw new Error('no requests here'); };
                    const { dom, getHeadlessPrimaryModel, saveProfile } = await import('./headless-runner.ts');
                    process.chdir(${JSON.stringify(scratch)});
                    dom.window._fgTui = true;
                    dom.window.localStorage.clear();
                    getHeadlessPrimaryModel({ provider: 'custom', model: 'fixture-model' });
                    const spec = 'custom|fixture-model';
                    assert(JSON.parse(dom.window.localStorage.getItem('fg_main_models'))[0] === spec);   // used during the run
                    saveProfile();
                    const saved = written.settings;
                    assert(!(saved.fg_custom_models ?? '').includes('fixture-model'), 'entry saved: ' + saved.fg_custom_models);
                    assert(!(saved.fg_main_models ?? '').includes('fixture-model'), 'ranking saved: ' + saved.fg_main_models);

                    // A catalog model needs no entry of its own and keeps its place in the saved ranking.
                    const shipped = dom.window.getMainModelList()[1];
                    getHeadlessPrimaryModel({ provider: shipped.split('|')[0], model: shipped.split('|')[1] });
                    saveProfile();
                    assert((written.settings.fg_main_models ?? JSON.stringify((await import('./config.ts')).getDefaultMainModelList())).includes(shipped), 'catalog model dropped');

                    console.log('OK'); process.exit(0);
                `,
            });
            expect(child.stderr).toBe('');
            expect(child.stdout).toContain('OK');
            expect(child.status).toBe(0);
        } finally { rmSync(scratch, { recursive: true, force: true }); }
    });
});
