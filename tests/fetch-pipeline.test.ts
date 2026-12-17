// The order of the WebUI's fetch layers is a security property: the Developer key is added only to what the privacy guard let through.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { FETCH_LAYERS, installFetchPipeline } from '../fetch-pipeline';
import { withPassHeader, withPrivacyGuard } from '../proxy';
import { withRelaySession } from '../relay-session';
import { withGuestQuotaWatch } from '../guest-quota';

const W = window as any, real = window.fetch;
afterEach(() => { window.fetch = real; for (const k of ['_fgFetchPipeline', '_fgPrivacyGuard', '_fgRelaySession', '_fgGuestQuotaWatch']) delete W[k]; localStorage.clear(); vi.restoreAllMocks(); });

describe('fetch pipeline', () => {
    it('has the Developer key innermost and the privacy guard outside it', () => {
        expect(FETCH_LAYERS).toEqual([withPassHeader, withPrivacyGuard, withRelaySession, withGuestQuotaWatch]);
    });
    it('at Local privacy a request to the Worker is refused before the key layer or the network sees it', async () => {
        localStorage.setItem('fg_privacy_level', 'local');
        const net = vi.fn(async () => new Response('ok'));
        window.fetch = net as any;
        vi.spyOn(window, 'setInterval').mockReturnValue(0 as any);
        installFetchPipeline();
        await expect(window.fetch('https://proxy.freegent.ai/keys')).rejects.toMatchObject({ name: 'PrivacyBlockedError' });
        expect(net).not.toHaveBeenCalled();
    });
    it('refuses every request when a layer cannot be installed', async () => {
        const net = vi.fn(async () => new Response('ok'));
        window.fetch = net as any;
        vi.spyOn(console, 'error').mockImplementation(() => {});
        installFetchPipeline([() => { throw new Error('boom'); }]);
        await expect(window.fetch('https://example.com/')).rejects.toThrow(/nothing was sent/);
        expect(net).not.toHaveBeenCalled();
    });
});
