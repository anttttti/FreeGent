// guest-quota.ts — the guest quota on the page side. The Worker's guest quota (cf-worker/worker.js, "Guest quota")
// runs a visitor's requests on the operator's free-tier accounts at Groq, Kilo, OpenRouter and TokenHarbor, through
// the Worker (Routed level) after a Turnstile check, while the operator has it switched on, up to a daily number of
// requests per network.
//  - At Routed the page asks the Worker anyway (/keys), so while it offers the guest quota, the guest providers' models
//    count as having a key (config.ts loadCfWorkerKeys) and show up in the lists like any other.
//  - The offer: a send with no usable key on a hosted page below Routed shows "Use the guest quota" or "Add my own
//    key". The page asks the Worker nothing until the visitor picks the guest quota, so Provider-only still never
//    contacts a Worker; picking it switches Privacy to Routed, and back if the quota is off.
//  - Keeping up: the operator can switch the quota on or off at any time, so /keys is looked up again when the tab
//    comes back into view and every few minutes while it is visible, and at once when a call is refused because the
//    quota is off. A refusal for the day's limit pauses the guest models until 00:00 UTC.
import { isStaticHost } from './static-hosts.js';
import { getPrivacyLevel } from './privacy.js';
import { isWorkerUrl } from './proxy.js';
import { guestQuotaOn, guestModeOn, getCfKeysDiagnostics, loadCfWorkerKeys, guestQuotaDaily, guestQuotaPausedUntil, pauseGuestQuota, cfWorkerKeysAttemptedAt } from './config.js';

const DIALOG_ID = 'fg-guest-quota-dialog';
const PROVIDERS_URL = 'https://freegent.ai/docs/models/providers';
const TERMS: [string, string][] = [
    ['Groq', 'https://console.groq.com/docs/legal'],
    ['Kilo', 'https://kilo.ai/terms'],
    ['OpenRouter', 'https://openrouter.ai/terms'],
    ['TokenHarbor', 'https://tokenharbor.ai/terms'],
];
const REFRESH_MIN_MS = 60_000;          // at most one /keys lookup a minute from focus changes and refusals
const REFRESH_EVERY_MS = 5 * 60_000;    // while the tab is visible

/** On a hosted page (no local server with its own keys), and not at the Local level, which allows no Worker. */
export function canOfferGuestQuota(): boolean {
    try { return isStaticHost(window.location.hostname) && getPrivacyLevel() !== 'local'; } catch { return false; }
}

const _utcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };
const _pausedText = () => `This network has used today's guest quota. Add your own key, or come back after 00:00 UTC (${new Date(_utcMidnight()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} your time).`;

/** Shows the choice. `retry` re-runs the send once the guest quota is in use. */
/** `usable` says whether the send would now find a model it can call: with none (a list of models the guest quota does not cover) the dialog stays and says so instead of reopening after the retry. */
// The level the visitor had before "Use the guest quota" moved them to Routed. Module-level: an offer that replaces an open one (which moved the level and was removed without a click)
// hands over the restore to the new dialog.
let _guestPrior: string | null = null;
export function offerGuestQuota(retry: () => void, usable?: () => boolean): void {
    document.getElementById(DIALOG_ID)?.remove();
    const overlay = document.createElement('div');
    overlay.id = DIALOG_ID;
    overlay.className = 'fg-modal-overlay';
    overlay.addEventListener('click', e => { if (e.target === overlay) { overlay.remove(); undo(); } });
    const terms = TERMS.map(([name, url]) => `<a href="${url}" target="_blank" rel="noopener">${name}</a>`).join(', ');
    overlay.innerHTML = `<div class="fg-modal" role="dialog" aria-modal="true" aria-labelledby="fg-guest-quota-title" style="max-width:520px;width:95%">
  <div class="fg-modal-header">
    <span class="fg-modal-title" id="fg-guest-quota-title">No API key yet</span>
    <button class="fg-modal-close" aria-label="Close" data-act="close">✕</button>
  </div>
  <div class="fg-modal-body" style="padding:12px 16px">
    <p><b>Use the guest quota.</b> FreeGent runs your requests on its own free-tier accounts at Groq, Kilo, OpenRouter and
    TokenHarbor, while it is switched on. Everyone shares it, and each network gets a limited number of requests a day.
    Requests go through FreeGent's Cloudflare Worker (Privacy: Routed) after a Cloudflare bot check. The providers' terms
    apply (${terms}), and free models may use your prompts for training: don't send anything private.</p>
    <p><b>Add your own key.</b> A free key from Gemini, OpenRouter, Groq or others takes a minute to get
    (<a href="${PROVIDERS_URL}" target="_blank" rel="noopener">where to get one</a>). Your requests then go straight to that
    provider, and your key is always used before the guest quota.</p>
    <p class="settings-hint" data-role="status" role="status" style="margin:0"></p>
  </div>
  <div class="fg-modal-btns">
    <button class="fg-modal-btn fg-modal-btn-cancel" data-act="key">Add my own key</button>
    <button class="fg-modal-btn fg-modal-btn-ok" data-act="guest">Use the guest quota</button>
  </div>
</div>`;
    const status = overlay.querySelector('[data-role="status"]') as HTMLElement;
    const guestBtn = overlay.querySelector('[data-act="guest"]') as HTMLButtonElement;
    // The level the visitor had before "Use the guest quota" moved them to Routed: put back on every path that ends without a guest send.
    let sent = false;
    const setLevel = (level: string) => (window as any).onPrivacyLevelChange?.(level);
    const undo = () => { if (_guestPrior !== null && !sent) { setLevel(_guestPrior); _guestPrior = null; } };
    overlay.querySelector('[data-act="close"]')!.addEventListener('click', () => { overlay.remove(); undo(); });
    overlay.querySelector('[data-act="key"]')!.addEventListener('click', () => { overlay.remove(); undo(); (window as any).showSettings?.('credentials'); });
    guestBtn.addEventListener('click', async () => {
        if (guestQuotaPausedUntil()) { status.textContent = _pausedText(); return; }
        guestBtn.disabled = true;
        status.textContent = 'Checking the guest quota…';
        const before = getPrivacyLevel();
        if (before !== 'routed' && _guestPrior === null) { _guestPrior = before; setLevel('routed'); }
        try { await loadCfWorkerKeys(); } catch {}
        // Closed while the lookup ran: the visitor withdrew the offer, so the send does not go ahead.
        if (!overlay.isConnected) { undo(); return; }
        if (guestQuotaOn() && usable && !usable()) {
            status.textContent = 'Guest access is on, but none of the models in your priority list runs on it. Add a Groq, Kilo, OpenRouter or TokenHarbor model in Settings → Models, or add your own key.';
            guestBtn.disabled = false;
            return;
        }
        if (guestQuotaOn()) { sent = true; _guestPrior = null; overlay.remove(); retry(); return; }
        undo();
        status.textContent = 'The guest quota is off right now. Add your own key, or try again later.';
        guestBtn.disabled = false;
    });
    document.body.appendChild(overlay);
    guestBtn.focus();
}

let _refreshing: Promise<void> | null = null;
function _refresh(force = false): void {
    if (_refreshing || (!force && Date.now() - cfWorkerKeysAttemptedAt() < REFRESH_MIN_MS)) return;
    if (getPrivacyLevel() !== 'routed') return;   // no Worker below Routed: nothing to look up
    _refreshing = loadCfWorkerKeys().catch(() => {}).finally(() => { _refreshing = null; });
}

/** Watches Worker replies for guest refusals (X-FG-Guest) and keeps the /keys lookup fresh. */
export function installGuestQuotaWatch(): void {
    const w = window as any;
    if (w._fgGuestQuotaWatch) return;
    w._fgGuestQuotaWatch = true;
    window.fetch = withGuestQuotaWatch(window.fetch);
    startGuestQuotaRefresh();
}
export function withGuestQuotaWatch(inner: typeof fetch): typeof fetch {
    return async function (input: any, init?: any) {
        const resp = await inner.call(window, input, init);
        try {   // a failing watcher must never break the request the person is waiting on
            const kind = isWorkerUrl(typeof input === 'string' ? input : input?.url ?? String(input)) ? resp.headers?.get?.('X-FG-Guest') : null;   // another origin cannot pause our guest quota (S9)
            if (kind === 'limit') { pauseGuestQuota(_utcMidnight()); _refresh(true); }
            else if (kind === 'off') _refresh(true);
        } catch (e: any) { console.warn('[guest-quota] watcher failed:', e?.message); }
        return resp;
    } as typeof fetch;
}
export function startGuestQuotaRefresh(): void {
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') _refresh(); });
    window.addEventListener('focus', () => _refresh());
    setInterval(() => { if (document.visibilityState === 'visible') _refresh(); }, REFRESH_EVERY_MS);
}

// ── "Guest access" in Settings → Models, after Populate and Defaults ──────────
// A status, not a switch: whether FreeGent's Worker has its guest quota on (FG_GUEST_QUOTA, set by the operator), as its
// last /keys reply said. No answer (including a failed lookup) is unknown, not a disabled quota.
export function renderGuestAccess(): void {
    const el = document.getElementById('guest-access-status');
    if (!el) return;
    const on = guestModeOn();
    const diag = getCfKeysDiagnostics();
    const known = !!diag.loaded && !!diag.guestKnown;
    const daily = guestQuotaDaily();
    const checking = !known && !diag.skipped && !diag.error && diag.status == null && !!diag.proxy;
    el.textContent = `Guest access: ${known ? on ? 'Enabled' : 'Disabled' : checking ? 'Checking…' : 'Unknown'}`;
    el.classList.toggle('guest-access-on', known && on);
    const tip = !known
        ? 'Guest access has not been confirmed. Checking it needs a reachable Cloudflare Worker and Privacy: Routed.'
        : on
        ? 'FreeGent\'s Worker has guest access on: visitors without a key of their own for Groq, Kilo, OpenRouter or TokenHarbor can '
          + `run those models on FreeGent's free-tier accounts${daily ? `, up to ${daily} requests a day per network` : ''}.`
        : 'FreeGent\'s Worker has guest access off. Add your own provider key in Settings → Credentials.';
    el.dataset.tip = tip;   // the hover/focus explanation (styles.css .guest-access-status::after)
    el.setAttribute('aria-label', `${el.textContent}. ${tip}`);
}

Object.assign(window, { renderGuestAccess });
