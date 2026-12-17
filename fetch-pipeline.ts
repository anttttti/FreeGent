// fetch-pipeline.ts — FreeGent: the one place where the WebUI's window.fetch is put together.
//
// Outermost first, as a request passes through them:
//   guest quota    sees the final reply, after a session retry
//   relay session  answers the Worker's "session required" and sends again; its own /session call goes through the layers below
//   privacy guard  refuses what Settings → Privacy does not allow
//   Developer key  adds the key header, innermost: only to a request the guard has let through
import { withPassHeader, withPrivacyGuard } from './proxy.js';
import { withRelaySession } from './relay-session.js';
import { withGuestQuotaWatch, startGuestQuotaRefresh } from './guest-quota.js';

type Layer = (next: typeof fetch) => typeof fetch;
export const FETCH_LAYERS: readonly Layer[] = [withPassHeader, withPrivacyGuard, withRelaySession, withGuestQuotaWatch];   // innermost first

/** Composes the layers over window.fetch and assigns it once. If they cannot be put together, no request is sent at all. */
export function installFetchPipeline(layers: readonly Layer[] = FETCH_LAYERS): void {
    const w = window as any;
    if (w._fgFetchPipeline) return;
    w._fgFetchPipeline = true;
    w._fgPrivacyGuard = w._fgRelaySession = w._fgGuestQuotaWatch = true;   // the single-layer installers do nothing after this
    try {
        window.fetch = layers.reduce((next, layer) => layer(next), window.fetch);
    } catch (e: any) {
        console.error('[fetch-pipeline] could not be installed, requests are refused:', e?.message);
        window.fetch = (() => Promise.reject(new Error('FreeGent could not set up its request checks, so nothing was sent. Reload the page.'))) as typeof fetch;
        return;
    }
    startGuestQuotaRefresh();
}
