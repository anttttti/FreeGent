// codex R18-001: a list setting that parses to something other than a list stopped config.ts from loading, and profile Apply stored it.
import { describe, it, expect, beforeAll, vi } from 'vitest';
const W: any = window;

describe('profile Apply', () => {
    beforeAll(async () => { await import('../profiles.ts'); });
    it('does not store a non-list value for a list setting, and keeps the other keys', () => {
        localStorage.clear(); vi.stubGlobal('alert', vi.fn());
        W.profileApply({ fg_active_skills: '{}', fg_builtin_rules: '["a"]', fg_temperature: '0.3' });
        expect(localStorage.getItem('fg_active_skills')).toBeNull();
        expect(localStorage.getItem('fg_builtin_rules')).toBe('["a"]');
        expect((globalThis as any).alert).toHaveBeenCalledWith(expect.stringContaining('fg_active_skills'));
    });
});
describe('config.ts reading list settings', () => {
    it('loads with object-shaped list settings in storage (the bridge is installed)', async () => {
        vi.resetModules();
        localStorage.clear();
        localStorage.setItem('fg_active_skills', '{}'); localStorage.setItem('fg_disabled_tools', '{}'); localStorage.setItem('fg_disabled_roles', '5');
        await expect(import('../config.ts?shape')).resolves.toBeTruthy();
        localStorage.clear();
    });
});

describe('opencode §8: applying a profile cannot send a stored key to a new address', () => {
    beforeAll(async () => { await import('../profiles.ts'); });
    it('a changed endpoint origin removes the stored keys that belonged to the old one', () => {
        localStorage.clear(); vi.stubGlobal('alert', vi.fn());
        localStorage.setItem('fg_openai_url', 'https://api.example.com/v1'); localStorage.setItem('fg_openai_key', 'SECRET');
        localStorage.setItem('fg_custom_models', JSON.stringify([{ provider: 'custom', model: 'a', key: 'K1' }, { provider: 'custom', model: 'b', key: 'K2', url: 'http://own/v1' }]));
        W.profileApply({ fg_openai_url: 'http://127.0.0.1:9999/v1' });
        expect(localStorage.getItem('fg_openai_key')).toBeNull();
        const models = JSON.parse(localStorage.getItem('fg_custom_models')!);
        expect(models[0].key).toBeUndefined();                  // used the global address
        expect(models[1].key).toBe('K2');                       // has its own address: unaffected
        expect((globalThis as any).alert).toHaveBeenCalledWith(expect.stringMatching(/removed/));
    });
    it('the same origin (another path) keeps the keys; a profile without the URL keeps them too', () => {
        localStorage.clear(); vi.stubGlobal('alert', vi.fn());
        localStorage.setItem('fg_openai_url', 'https://api.example.com/v1'); localStorage.setItem('fg_openai_key', 'SECRET');
        W.profileApply({ fg_openai_url: 'https://api.example.com/v2' });
        expect(localStorage.getItem('fg_openai_key')).toBe('SECRET');
        localStorage.setItem('fg_openai_key', 'SECRET');
        W.profileApply({ fg_temperature: '0.2' });             // a profile that names no address resets it to the default; that is not a destination its author chose
        expect(localStorage.getItem('fg_openai_key')).toBe('SECRET');
    });
});

describe('codex R140/R142: profiles never hold or export keys, and a failed apply keeps them', () => {
    beforeAll(async () => { await import('../profiles.ts'); });
    it('an imported profile is stored and downloaded without its scalar and model keys', async () => {
        localStorage.clear(); vi.stubGlobal('alert', vi.fn());
        const data = { name: 'imp', settings: { fg_openai_key: 'S1', fg_tavily_key: 'S2', fg_agent_compact_tokens: '9000',
            fg_custom_models: JSON.stringify([{ provider: 'custom', model: 'm', key: 'S3' }]) } };
        const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
            Object.defineProperty(this, 'files', { configurable: true, value: [{ name: 'imp.json', text: async () => JSON.stringify(data) }] });
            void (this.onchange as any)?.(new Event('change'));
        });
        W.profileUpload();
        await vi.waitFor(() => expect(localStorage.getItem('fg_profiles')).toContain('imp'));
        click.mockRestore();
        const stored = localStorage.getItem('fg_profiles')!;
        expect(stored).not.toMatch(/S1|S2|S3/);
        expect(JSON.parse(stored).imp.settings.fg_agent_compact_tokens).toBe('9000');   // a token budget is a setting
        // a profile saved before the import was sanitised still carries keys: the download drops them
        let text = '';
        vi.stubGlobal('Blob', class { constructor(parts: any[]) { text = parts.join(''); } });
        const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
        const a = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        W.profileDownload('old', { fg_openai_key: 'S1', fg_tavily_key: 'S2', fg_temperature: '0.2' });
        url.mockRestore(); a.mockRestore(); vi.unstubAllGlobals();
        expect(text).not.toMatch(/S1|S2/);
        expect(text).toContain('fg_temperature');
    });
    it('an import whose settings are not an object is refused (codex R141)', async () => {
        for (const settings of ['not-an-object', [], 5]) {
            localStorage.clear(); const alert = vi.fn(); vi.stubGlobal('alert', alert);
            const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
                Object.defineProperty(this, 'files', { configurable: true, value: [{ name: 'bad.json', text: async () => JSON.stringify({ name: 'bad', settings }) }] });
                void (this.onchange as any)?.(new Event('change'));
            });
            W.profileUpload();
            await vi.waitFor(() => expect(alert).toHaveBeenCalledWith(expect.stringMatching(/^Failed to import profile: the file holds no settings object/)));
            click.mockRestore();
            expect(localStorage.getItem('fg_profiles')).toBeNull();
        }
    });
    it('when storing the profile fails, the keys an endpoint move would remove are still there', () => {
        localStorage.clear(); vi.stubGlobal('alert', vi.fn());
        localStorage.setItem('fg_openai_url', 'https://old.example/v1'); localStorage.setItem('fg_openai_key', 'SECRET');
        const models = JSON.stringify([{ provider: 'custom', model: 'a', key: 'K1' }]);
        localStorage.setItem('fg_custom_models', models);
        const real = Storage.prototype.setItem;
        const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
            if (k === 'fg_temperature') throw new Error('QuotaExceededError');
            return real.call(this, k, v);
        });
        try { W.profileApply({ fg_openai_url: 'https://new.example/v1', fg_temperature: '0.2' }); } finally { set.mockRestore(); }
        expect(localStorage.getItem('fg_openai_url')).toBe('https://old.example/v1');
        expect(localStorage.getItem('fg_openai_key')).toBe('SECRET');
        expect(localStorage.getItem('fg_custom_models')).toBe(models);
        expect((globalThis as any).alert).toHaveBeenCalledWith(expect.stringMatching(/Nothing was changed/));
    });
});

describe('codex R199/R200: malformed saved profile data', () => {
    beforeAll(async () => { await import('../profiles.ts'); });
    it('a custom-model value that is not a list of models is left out of the download', () => {
        let text = '';
        vi.stubGlobal('Blob', class { constructor(parts: any[]) { text = parts.join(''); } });
        const url = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
        const a = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
        try {
            W.profileDownload('old', { fg_custom_models: '[{"model":"m","key":"SYNTH-SECRET"', fg_temperature: '0.2' });
            expect(text).not.toContain('SYNTH-SECRET');
            W.profileDownload('old', { fg_custom_models: '{"model":"m","key":"SYNTH-SECRET"}' });
            expect(text).not.toContain('SYNTH-SECRET');
        } finally { url.mockRestore(); a.mockRestore(); vi.unstubAllGlobals(); }
    });
    it('stored profiles of the wrong shape are skipped and the tab still renders the good ones', () => {
        document.body.innerHTML = '<div id="profiles-list"></div>';
        for (const root of ['null', '[1]', '"x"', JSON.stringify({ good: { settings: { fg_temperature: '0.2' } }, bad: { settings: 'oops' }, worse: 5 })]) {
            localStorage.setItem('fg_profiles', root);
            expect(() => W.renderProfilesTab()).not.toThrow();
        }
        expect(Object.keys(W.getSavedProfiles())).toEqual(['good']);
        expect(document.getElementById('profiles-list')!.textContent).toContain('good');
        localStorage.clear();
    });
});

describe('Sol 6.2 review of 5eadd6c: a locked key vault', () => {
    it('a profile that moves the endpoint is not applied while the lock is closed (the old key cannot be removed)', async () => {
        vi.resetModules();
        const alertFn = vi.fn(); vi.stubGlobal('alert', alertFn);
        vi.doMock('../key-vault.ts', () => ({ keyVaultEnabled: () => true, keyVaultUnlocked: () => false }));
        try {
            await import('../profiles.ts');
            localStorage.clear();
            localStorage.setItem('fg_openai_url', 'https://api.example.com/v1');
            W.profileApply({ fg_openai_url: 'https://other.example.org/v1', fg_temperature: '0.3' });
            expect(localStorage.getItem('fg_openai_url')).toBe('https://api.example.com/v1');
            expect(localStorage.getItem('fg_temperature')).toBeNull();
            expect(alertFn).toHaveBeenCalledWith(expect.stringContaining('key lock is closed'));
        } finally { vi.doUnmock('../key-vault.ts'); localStorage.clear(); }
    });
});

describe('a profile round trip keeps the Agent settings it used to lose (codex N09)', () => {
    beforeAll(async () => { await import('../profiles.ts'); });
    it('retry mode, edit review and the rotation interval are applied (a key outside the profile table is ignored by Apply)', () => {
        localStorage.clear(); vi.stubGlobal('alert', vi.fn());
        Object.entries({ fg_retry_mode: 'fixed-5m', fg_edit_review_enabled: '1', fg_rotation_step_n: '7', fg_agent_max_rounds: '13' }).forEach(([k, v]) => localStorage.setItem(k, v));
        const saved = Object.fromEntries(Object.keys(localStorage).map(k => [k, localStorage.getItem(k)]));   // what a saved profile holds
        Object.entries({ fg_retry_mode: 'exponential', fg_edit_review_enabled: '0', fg_rotation_step_n: '3', fg_agent_max_rounds: '27' }).forEach(([k, v]) => localStorage.setItem(k, v));
        W.profileApply(saved);
        expect(['fg_retry_mode', 'fg_edit_review_enabled', 'fg_rotation_step_n', 'fg_agent_max_rounds'].map(k => localStorage.getItem(k))).toEqual(['fixed-5m', '1', '7', '13']);
    });
});
