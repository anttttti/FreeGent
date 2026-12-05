// Security review 2026-12-05 M-9: a saved profile holds no address with a credential in it.
import { describe, it, expect, beforeAll, afterEach } from 'vitest';

const W = window as any;
beforeAll(async () => { await import('../profiles.ts'); });
afterEach(() => { localStorage.clear(); document.body.innerHTML = ''; });

describe('profile capture and apply', () => {
    it('profileSaveCurrent leaves out an endpoint address that carries a password', () => {
        W.alert = () => {};
        localStorage.setItem('fg_openai_url', 'https://user:pw@api.example/v1');
        localStorage.setItem('fg_temperature', '0.3');
        document.body.innerHTML = '<input id="profile-name-input" value="p">';
        W.profileSaveCurrent();
        const saved = JSON.parse(localStorage.getItem('fg_profiles')!);
        expect(JSON.stringify(saved)).not.toContain('pw@');
        expect(saved.p.settings.fg_temperature).toBe('0.3');
    });
});
