import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('TUI model priority at launch', () => {
    it('uses the defaults, honors saved rankings, and puts a startup model first', () => {
        const scratch = mkdtempSync(join(tmpdir(), 'fg-tui-model-priority-'));
        try {
            const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-'], {
                cwd: resolve('.'),
                env: { PATH: process.env.PATH, NODE_NO_WARNINGS: '1', XDG_CONFIG_HOME: scratch },
                encoding: 'utf8',
                timeout: 10_000,
                input: `
                    import assert from 'node:assert/strict';
                    import fs from 'node:fs';
                    import { syncBuiltinESMExports } from 'node:module';
                    const profilePath = ${JSON.stringify(resolve('fg-current-profile.json'))};
                    let settings;
                    const read = fs.readFileSync;
                    fs.readFileSync = (path, ...args) => path === profilePath
                        ? JSON.stringify({ settings }) : read(path, ...args);
                    syncBuiltinESMExports();
                    globalThis.fetch = async () => { throw new Error('Unexpected request in model priority fixture'); };
                    const { dom, getHeadlessPrimaryModel } = await import('./headless-runner.ts');
                    process.chdir(${JSON.stringify(scratch)});
                    const { getDefaultMainModelList, getMainModelList } = await import(${JSON.stringify(resolve('config.ts'))});
                    const defaults = getDefaultMainModelList();
                    const saved = [defaults[2], defaults[1]];
                    const options = { provider: 'custom', model: 'fixture-model' };
                    const spec = 'custom|fixture-model';
                    const fixtureModel = { provider: 'custom', model: 'fixture-model', note: 'headless' };
                    function launch(profile, opts = {}, tui = true) {
                        settings = profile;
                        dom.window.localStorage.clear();
                        dom.window._fgTui = tui;
                        getHeadlessPrimaryModel(opts);
                        return getMainModelList();
                    }
                    assert(defaults.length > 2);
                    assert.deepEqual(launch({}), defaults);
                    assert.deepEqual(launch({ fg_main_models: [] }), []);
                    assert.deepEqual(launch({ fg_primary_models: saved }), saved);
                    assert.deepEqual(launch({}, options), [spec, ...defaults]);
                    assert.deepEqual(launch({ fg_primary_models: saved }, options), [spec, ...saved]);
                    assert.deepEqual(launch({ fg_main_models: [spec], fg_custom_models: [fixtureModel] }), [spec, ...defaults]);
                    assert.deepEqual(launch({ fg_main_models: [spec], fg_primary_models: saved, fg_custom_models: [fixtureModel] }), [spec, ...saved]);
                    assert.deepEqual(launch({ fg_primary_models: [spec], fg_custom_models: [fixtureModel] }), [spec]);
                    assert.deepEqual(launch({ fg_main_models: [spec], fg_custom_models: [{ ...fixtureModel, note: 'tui' }] }), [spec]);
                    assert.deepEqual(launch({ fg_primary_models: saved }, options, false), [spec]);
                    process.exit(0);
                `,
            });
            expect(child.status, child.error?.message || child.stderr).toBe(0);
        } finally {
            rmSync(scratch, { recursive: true, force: true });
        }
    }, 15_000);
});
