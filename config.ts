// config.js — FreeGent: global state, settings helpers, model catalog, pyodide, utilities
// Loaded first; all other modules depend on this.
import { buildOAITools } from './tool-schemas.js';
import './key-vault.js';   // first: with the key lock on, it serves the saved keys (see key-vault.ts)
import { getChatHistory } from './chat-history.js';
import { noteCredentialInputs } from './secret-egress.js';
import { KEYS, roleBodyKey, roleBodyFnKey, roleBodyTplKey } from './storage-keys.js';
import { createSandboxedPyodideWorker, sandboxCall, EXEC_FILE_MAX_CHARS } from './exec-sandbox-host.js';
import { omittedFileWriteMessage, snapshotEpoch, snapshotWorkspace, staleGuard, addLiveFolderInput, withLiveFiles, EXEC_TIMEOUT_MS } from './exec-limits.js';
import { decodeOutputFile, encodeInputFile } from './pyodide-run.js';
import { resolveProxy, getDevKey } from './proxy.js';
import { getPrivacyLevel, providerBlockedByPrivacy } from './privacy.js';
import { isStaticHost } from './static-hosts.js';
import { parseFrontmatter } from './frontmatter.js';
import { ALL_TOOL_NAMES, OPT_IN_TOOLS } from './tool-effects.js';
import { SETTINGS, isThinkingLevel, type ThinkingLevel } from './settings-defs.js';
import { setPref } from './prefs.js';
export { KEYS } from './storage-keys.js';

export const MAX_STEPS = 500; // hard ceiling on the per-turn step setting (fg_agent_max_rounds; default 100)

// ── Session state ──────────────────────────────────────────────────────────
let agentsContext       = ''; // content of AGENTS.md, injected at top of system prompt
let _pyodideImageStore: Record<string, any> = {}; // image store for browser UI rendering
// The store had no bound: every image a run wrote, read or generated stayed in memory for the page's lifetime (codex R189). It keeps the newest
// images up to IMAGE_STORE_CHARS; an older chat's evicted image shows as its [IMAGE:…] marker (the file itself is still in the workspace).
const IMAGE_STORE_CHARS = 48_000_000;
let _imageStoreChars = 0;
const _imageChars = (v: any): number => typeof v === 'string' ? v.length : (v?.content?.length ?? 0);
export function rememberImage(key: string, value: string | { type: 'svg'; content: string }): void {
    if (key in _pyodideImageStore) { _imageStoreChars -= _imageChars(_pyodideImageStore[key]); delete _pyodideImageStore[key]; }   // re-inserted as the newest
    if (_imageChars(value) > IMAGE_STORE_CHARS) return;   // larger than the whole store: not kept, and the images already held are not evicted for it (fa91204#13)
    _pyodideImageStore[key] = value;
    _imageStoreChars += _imageChars(value);
    for (const k of Object.keys(_pyodideImageStore)) {
        if (_imageStoreChars <= IMAGE_STORE_CHARS || k === key) break;
        _imageStoreChars -= _imageChars(_pyodideImageStore[k]);
        delete _pyodideImageStore[k];
    }
}
export const skillsRegistry     = new Map(); // name → { name, description, body, path }
// A stored JSON value that no longer parses (hand-edited, truncated by a full quota) must not stop the module from loading:
// the page rendered but nothing could be sent, because the rest of the app is wired up after this file.
// `array`: the setting is a list. Valid JSON of another shape ("{}", a number) is as unusable as broken JSON and takes the fallback; used as the list it
// stopped this module from loading at all (codex R18-001).
function _storedJson(key: string, fallback: any, array = false): any {
    try { const v = JSON.parse(localStorage.getItem(key) || 'null'); return v == null || (array && !Array.isArray(v)) ? fallback : v; } catch { return fallback; }
}
const activeSkills       = new Set(_storedJson(KEYS.ACTIVE_SKILLS, [], true));
const disabledRoles      = new Set(_storedJson(KEYS.DISABLED_ROLES, [], true));
export function isRoleEnabled(name: any) { return !disabledRoles.has(name); }
export function getRoleBody(name: any)   { return localStorage.getItem(roleBodyKey(name)) || null; }
function setRoleBody(name: any, body: any) {
    if (body !== null && body !== undefined) localStorage.setItem(roleBodyKey(name), body);
    else localStorage.removeItem(roleBodyKey(name));
}
// Saved JS source for body_fn roles.  Stored as the full "method() { … }" string returned
// by body_fn.toString(); executed at runtime via new Function to produce the rendered body.
export function getRoleBodyFn(name: any)  { return localStorage.getItem(roleBodyFnKey(name)) || null; }
/** The saved text template of a dynamic role (role-template.ts), or null. */
export function getRoleBodyTpl(name: string): string | null { return localStorage.getItem(roleBodyTplKey(name)) || null; }
export function setRoleBodyTpl(name: string, text: string | null): void {
    if (text !== null && text !== undefined) localStorage.setItem(roleBodyTplKey(name), text);
    else localStorage.removeItem(roleBodyTplKey(name));
}
function setRoleBodyFn(name: any, code: any) {
    if (code !== null && code !== undefined) localStorage.setItem(roleBodyFnKey(name), code);
    else localStorage.removeItem(roleBodyFnKey(name));
}
// The built-in tool list, its Settings order and the opt-in set (default off; NOT added by roles, the classifier or skill triggers: activeTools() bypasses
// those gates for them, so enabled they are always present and disabled never) are rows of tool-effects.ts.
export { ALL_TOOL_NAMES, OPT_IN_TOOLS };

// Persist DISABLED tools rather than enabled ones, so tools shipped in a later version
// default to on instead of staying invisible until the user re-checks them.
const _loadEnabledTools = (): string[] => {
    const disabled = _storedJson(KEYS.DISABLED_TOOLS, null, true);
    if (disabled) return ALL_TOOL_NAMES.filter(t => !disabled.includes(t));
    // Fresh install (no saved prefs): opt-in tools disabled by default.
    return ALL_TOOL_NAMES.filter(t => !OPT_IN_TOOLS.has(t));
};
export const enabledTools = new Set<string>(_loadEnabledTools());

// Cowork-mode tool enablement. Same persistence pattern as enabledTools.
// Default: all tools enabled in chat are also enabled in cowork, plus update_task_status
// and write_file (required for the tasks skill) which are cowork-only defaults, and
// replace_in_file (cowork edits files; a targeted replace beats rewriting or scripting a change).
// Saved preferences win: a user whose saved list already disables it keeps it off until they enable it.
const COWORK_ONLY_DEFAULTS = new Set(['update_task_status', 'write_file', 'replace_in_file']);
const _loadCoworkTools = (): string[] => {
    const disabled = _storedJson(KEYS.DISABLED_TOOLS_COWORK, null, true);
    if (disabled) return ALL_TOOL_NAMES.filter(t => !disabled.includes(t));
    // Fresh install: same as chat defaults, plus cowork-only defaults.
    return ALL_TOOL_NAMES.filter(t => !OPT_IN_TOOLS.has(t) || COWORK_ONLY_DEFAULTS.has(t));
};
export const coworkEnabledTools = new Set<string>(_loadCoworkTools());
// Another tab changed which tools are on: this tab's sets follow (they were read once at load and kept the old choice until a reload). Updated in place: other modules hold the sets.
if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('storage', (e: StorageEvent) => {
        if (e.key === KEYS.DISABLED_TOOLS) { enabledTools.clear(); for (const t of _loadEnabledTools()) enabledTools.add(t); }
        else if (e.key === KEYS.DISABLED_TOOLS_COWORK) { coworkEnabledTools.clear(); for (const t of _loadCoworkTools()) coworkEnabledTools.add(t); }
        else if (e.key === KEYS.DISABLED_ROLES) { disabledRoles.clear(); for (const r of _storedJson(KEYS.DISABLED_ROLES, [], true)) disabledRoles.add(r); }
    });
}

// ── Mode ───────────────────────────────────────────────────────────────────
// Global UX mode: 'chat' (default) | 'cowork'.
type AppMode = 'chat' | 'cowork';

export function getMode(): AppMode {
    return (localStorage.getItem(KEYS.MODE) as AppMode) || 'chat';
}

export function setMode(m: AppMode): void {
    if (m === 'chat') localStorage.removeItem(KEYS.MODE);
    else localStorage.setItem(KEYS.MODE, m);
    // Keep select in sync (may be called programmatically)
    const sel = document.getElementById('hdr-mode') as HTMLSelectElement | null;
    if (sel && sel.value !== m) sel.value = m;
    // Visual indicator on the toolbar: add/remove a class on the toolbar element
    const tb = sel?.closest('.chat-toolbar');
    tb?.classList.toggle('mode-cowork', m === 'cowork');
}

// Drop-in replacement for enabledTools.has() used in tool and skill filtering:
// returns true when the tool is enabled for the current mode.
export function isToolActive(name: string): boolean {
    return getMode() === 'cowork' ? coworkEnabledTools.has(name) : enabledTools.has(name);
}

// ── Chat state ─────────────────────────────────────────────────────────────
let chatsDropdownOpen = false;

// ── Pyodide state ──────────────────────────────────────────────────────────
let pyodideWorker: any       = null;
let pyodideReadyPromise: any = null;
export let pyodideStatus       = 'idle'; // 'idle' | 'loading' | 'ready' | 'error'
const pyodideCallbacks: Record<string | number, any>  = {};
/** A Python run is in flight: "stop after this step" lets it finish, as it does a Bash run (the worker can only be ended, which discards its output; fa91204#1). */
export function pythonRunBusy(): boolean { return Object.keys(pyodideCallbacks).length > 0; }
let pyodideMsgId        = 0;

// ── Settings helpers ───────────────────────────────────────────────────────

// Keys the dev server holds (from ~/.config/freegent/credentials or .env). The page never sees
// their values: each is a placeholder that the page's fetch wrapper sends through /api/proxy,
// where the server swaps in the key for that provider's hosts only (dev-api.ts). Only used when
// localStorage has no value for a key.
const _serverKeys: Record<string, string> = {};

export const isServerKeyPlaceholder = (v: any): boolean => typeof v === 'string' && /^__fgsk__fg_[a-z0-9_]+__$/.test(v);

// Read the server's key list (set by the page script the dev server injects) and turn each
// entry into a placeholder. The server sends a short SHA-256 prefix per key, never the value;
// older versions copied server keys into localStorage when Settings was saved, so any stored
// value with a matching hash is removed — the placeholder takes over.
async function loadServerKeys() {
    const status: Record<string, string> = (typeof window !== 'undefined' && (window as any).__FG_SERVER_KEYS) || {};
    for (const name of Object.keys(status)) _serverKeys[name] = `__fgsk__${name}__`;
    const subtle = typeof crypto !== 'undefined' ? crypto.subtle : undefined;
    if (!subtle) {
        // Not a secure context (plain-HTTP LAN): no SHA-256 here, so stored copies can't be
        // matched. Say so, rather than leave them silently.
        const stored = Object.keys(status).filter(n => { try { return !!localStorage.getItem(n); } catch { return false; } });
        if (stored.length) console.warn(`[FreeGent] The server holds these keys, and this browser also has a saved copy it can't check over plain HTTP: ${stored.join(', ')}. If they are copies, clear them in Settings.`);
        return;
    }
    for (const [name, hash] of Object.entries(status)) {
        try {
            const stored = localStorage.getItem(name);
            if (!stored || isServerKeyPlaceholder(stored)) continue;
            const digest = await subtle.digest('SHA-256', new TextEncoder().encode(stored));
            const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
            // Re-read: a key typed or pasted while the digest ran must not be removed with the old one.
            if (hex.slice(0, 16) === hash && localStorage.getItem(name) === stored) localStorage.removeItem(name);
        } catch {}
    }
}

// localStorage with server-key fallback. If a key has never been stored in
// localStorage (returns null), the value from _serverKeys is used instead.
// Reads go through a cache — getters call ls() on hot paths (several times per agent
// step). Any write through localStorage invalidates the key via the wrappers below,
// so cached values cannot go stale. Raw values are cached (including null) so the
// _serverKeys/default fallback still applies per call.
const _lsCache = new Map();
{
    // Storage is a browser global; under Node import (headless) it is undefined, and the
    // bootstrap windowProxy binds function props (bound fns have no .prototype), so the
    // class can't be reached via window.Storage either. Derive the prototype from the
    // localStorage instance — works in browser, JSDOM, and any future environment.
    const _StorageProto = typeof Storage !== 'undefined' ? Storage.prototype
        : (typeof localStorage !== 'undefined' ? Object.getPrototypeOf(localStorage) : null);
    if (_StorageProto?.setItem) {
        const _origSetItem = _StorageProto.setItem;
        const _origRemoveItem = _StorageProto.removeItem;
        const _origClear = _StorageProto.clear;
        _StorageProto.setItem    = function (k: any, v: any) { _lsCache.delete(String(k)); return _origSetItem.call(this, k, v); };
        _StorageProto.removeItem = function (k: any)    { _lsCache.delete(String(k)); return _origRemoveItem.call(this, k); };
        _StorageProto.clear      = function ()     { _lsCache.clear(); return _origClear.call(this); };
        // Writes from another tab or window bypass the wrappers above (they patch this window's
        // Storage only), so without this a tab keeps routing chat turns by a model priority
        // list that was changed elsewhere. `key` is null when the other tab called clear().
        if (typeof window !== 'undefined' && window.addEventListener) {
            window.addEventListener('storage', (e: StorageEvent) => {
                if (e.storageArea && e.storageArea !== localStorage) return;
                if (e.key == null) _lsCache.clear(); else _lsCache.delete(e.key);
            });
            // The key lock unlocked, locked or changed: its names read differently now. After an unlock, the
            // credential migrations and the server-key check see the saved keys for the first time (a later unlock
            // from Settings would otherwise leave a stale copy shadowing a key the dev server holds).
            window.addEventListener('fg-vault-change', (e: any) => {
                const names = e?.detail?.names;
                if (!Array.isArray(names) || !names.length) _lsCache.clear(); else for (const n of names) _lsCache.delete(n);
                if (e?.detail?.reason === 'unlock') {
                    try { migrateStoredKeys(); } catch {}
                    loadServerKeys().catch(() => {});
                }
            });
        }
    }
}
// The MoonMath provider was briefly deployed as 'zro' (2026-11-01): carry its key and saved model specs over once.
// Credential migrations read vaulted names, which are unreadable while the key lock is locked: they run at load
// and again after every unlock (above), so a locked page at load does not skip them.
function migrateStoredKeys() {
    try {
        const oldKey = localStorage.getItem('fg_zro_key');
        if (oldKey != null) {
            if (!localStorage.getItem(KEYS.MOONMATH_KEY)) localStorage.setItem(KEYS.MOONMATH_KEY, oldKey);
            localStorage.removeItem('fg_zro_key');
        }
        localStorage.removeItem('fg_apinex_key');            // APInex was removed (see _REMOVED_PROVIDERS): its saved key is not kept
        localStorage.removeItem('fg_apinex_observed_rpm');
        localStorage.removeItem('fg_rl:apinex|*account');
        for (const k of [KEYS.MAIN_MODELS, KEYS.PRIMARY_MODELS, KEYS.PAUSED_MAIN, KEYS.ENABLED_MODELS, KEYS.CUSTOM_MODELS, KEYS.HIDDEN_MODELS,
                         KEYS.IMAGE_MODEL, KEYS.AUDIO_MODEL, KEYS.VIDEO_MODEL, KEYS.WORKER_MODEL, KEYS.UTILITY_MODEL]) {
            const v = localStorage.getItem(k);
            if (!v || !/\bzro\|/.test(v) && !v.includes('"provider":"zro"')) continue;
            localStorage.setItem(k, v.replace(/(^|")zro\|/g, '$1moonmath|').replace(/"provider":"zro"/g, '"provider":"moonmath"'));
        }
    } catch {}
}
migrateStoredKeys();
export const ls = (k: any, def = '') => {
    let v;
    if (_lsCache.has(k)) v = _lsCache.get(k);
    else { v = localStorage.getItem(k); _lsCache.set(k, v); }
    // Treat both null (never set) and '' (accidentally written by old saveSettings bug)
    // as absent — fall through to _serverKeys so env-loaded values are never blocked
    // by an empty-string entry that was written when the Settings form saved too early.
    return (v !== null && v !== '') ? v : (_serverKeys[k] ?? def);
};

export function getProvider() {
    const list = getActiveMainModelList();
    if (list.length) { const i = list[0].indexOf('|'); return i >= 0 ? list[0].slice(0, i) : 'google'; }
    return ls('fg_provider', 'google');
}
export function getGeminiKey()      { return ls('fg_gemini_key'); }
export function getGeminiModel()    {
    const list = getActiveMainModelList();
    if (list.length && list[0].startsWith('google|')) return list[0].slice(7);
    return ls('fg_gemini_model', 'gemini-3.5-flash-lite');
}
function getOAIUrl()         { return ls('fg_openai_url', 'https://api.openai.com/v1').replace(/\/$/, ''); }
function getOAIKey()         { return ls('fg_openai_key'); }
function getOAIModel()       { return ls('fg_openai_model', 'gpt-5.4-mini'); }
/** The input window for a request to this endpoint: for a custom or vLLM endpoint the smaller of the shared "max input tokens" setting and the model's own window when the catalog knows it; for a hosted model its own catalog window (the setting is the local server's, not a cap on theirs). A small
 *  custom model (8K) behind a shared setting of 50,000 was asked for an output larger than its whole context (codex R5-001). */
export function getEndpointContextTokens(ep: { provider?: string; model?: string } | null | undefined): number {
    const shared = getOAIContextTokens();
    try {
        const entry = ep?.model ? getAllModels().find((x: any) => x.provider === ep.provider && x.model === ep.model) : null;
        // The shared setting (fg_openai_context) is the window of the local/custom server; a hosted model's own catalog window is not cut down to it (L7: a 200K-1M model was
        // compacted as if it had 50K).
        if (entry && entry.contextK > 0) return entry.provider === 'custom' || entry.provider === 'vllm' ? Math.min(shared, entry.contextK * 1000) : entry.contextK * 1000;
    } catch { /* no catalog yet: the shared setting */ }
    return shared;
}
export function getOAIContextTokens()   { const n = parseInt(ls('fg_openai_context',  '50000'), 10); return Number.isFinite(n) && n > 0 ? n : 50000; }
function getGroqKey()        { return ls('fg_groq_key'); }
function getNvidiaKey()      { return ls('fg_nvidia_key'); }
function getOpenRouterKey()  { return ls('fg_openrouter_key'); }
function getTokenHarborKey() { return ls('fg_tokenharbor_key'); }
function getKiloKey()        { return ls('fg_kilo_key'); }
function getVercelKey()      { return ls('fg_vercel_key'); }
function getMoonmathKey()         { return ls(KEYS.MOONMATH_KEY); }
function getRequestyKey()    { return ls(KEYS.REQUESTY_KEY); }
function getNumesKey()      { return ls(KEYS.NUMES_KEY); }
function getVultrKey()      { return ls(KEYS.VULTR_KEY); }
function getNousKey()        { return ls('fg_nous_key'); }
function getSearchProvider() { return ls('fg_search_provider', 'auto'); }
// Generic thinking level: 'default' | 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' (THINKING_LEVELS in settings-defs.ts;
// provider-agnostic, stored in fg_thinking_level).
// 'default' = no thinking argument sent to the endpoint (endpoint uses its own default behaviour).
// Legacy fg_reasoning_budget / fg_custom_thinking are superseded by this.
// A stored value that is not a level (hand-edited, imported) is 'default': it used to read as 'off' below, which turned reasoning off without a word.
export function getThinkingLevel(): ThinkingLevel { const v = ls('fg_thinking_level', 'default'); return isThinkingLevel(v) ? v : 'default'; }
// A sampling field's value as saved, or null when never saved or cleared: the parameter is then left out of the request
// and the server uses its own default, as Settings → Models → Sampling says. FreeGent sets no defaults of its own.
function _sampling(key: string): string | null {
    try { return localStorage.getItem(key); } catch { return null; }
}
// The accepted range of each sampling field. The Settings inputs declare it, but they save on change, outside a form, so the browser never
// enforced it, and a profile or import can set any value: a temperature of 3 or a top_p of 2 was saved and sent, and a strict server refused
// every request (codex R255). A stored value outside its range is left out of the request (the server's default applies), as an empty one is.
const SAMPLING_KEYS = ['fg_temperature', 'fg_top_p', 'fg_top_k', 'fg_min_p', 'fg_presence_penalty', 'fg_repetition_penalty'];   // ranges: settings-defs.ts (-1 on fg_top_k is off for vLLM)
/** Why `value` is not a valid setting for sampling field `key`, or null when it is (an empty value is valid: it means "not sent"). */
export function samplingRangeError(key: string, value: string): string | null {
    const r = SAMPLING_KEYS.includes(key) ? SETTINGS[key] : null;
    if (!r || r.min == null || r.max == null || value.trim() === '') return null;
    const n = Number(value);
    if (!Number.isFinite(n)) return 'not a number';
    if (r.int && !Number.isInteger(n)) return 'must be a whole number';
    if (n < r.min || n > r.max) return `must be between ${r.min} and ${r.max}`;
    return null;
}
function _samplingNumber(key: string): number | null {
    const v = _sampling(key);
    if (v === null || v.trim() === '' || samplingRangeError(key, v)) return null;
    return Number(v);
}
// LLM sampling temperature (0–2). Stored as string; null/empty → use provider default.
export function getTemperature() { return _samplingNumber('fg_temperature'); }
export function getTopP()        { return _samplingNumber('fg_top_p'); }
export function getTopK()        { return _samplingNumber('fg_top_k'); }
function getMinP()               { return _samplingNumber('fg_min_p'); }
function getPresencePenalty()    { return _samplingNumber('fg_presence_penalty'); }
function getRepetitionPenalty()  { return _samplingNumber('fg_repetition_penalty'); }
// Returns a flat object of all non-null sampling params for injection into OpenAI-compatible payloads.
export function getSamplingParams() {
    const p: any = {};
    const t = getTemperature(); if (t !== null) p.temperature = t;
    const tp = getTopP(); if (tp !== null) p.top_p = tp;
    const tk = getTopK(); if (tk !== null) p.top_k = tk;
    const mp = getMinP(); if (mp !== null) p.min_p = mp;
    const pp = getPresencePenalty(); if (pp !== null) p.presence_penalty = pp;
    const rp = getRepetitionPenalty(); if (rp !== null) p.repetition_penalty = rp;
    return p;
}
// Token budget of each level. The Google ladder is also what the providers that take a named effort (MoonMath, Requesty) and the other hosted providers
// read through the fallback below: payload-builder.ts turns a budget back into that provider's effort name, so the steps must stay apart (xhigh and max above high).
const _THINK_BUDGETS: Record<string, Record<ThinkingLevel, number>> = {
    google: { default: 0, off: 0, minimal: 512,  low: 1024, medium: 8192,  high: 24576, xhigh: 32768, max: 49152 },   // the Google request itself is cut at 24576 (payload-builder.ts)
    nvidia: { default: 0, off: 0, minimal: 1024, low: 4096, medium: 16384, high: 32768, xhigh: 49152, max: 57344 },   // max_tokens is 65536: the answer keeps room
    custom: { default: 0, off: 0, minimal: 1024, low: 4096, medium: 6144,  high: 12288, xhigh: 24576, max: 49152 },   // vllm: sent as thinking_token_budget; 'custom': gates enable_thinking only
};
export function thinkingLevelBudget(provider: any) {
    const level = getThinkingLevel();
    // 'default' means "don't send any thinking field to the endpoint" — sentinel -1 signals
    // payload-builder to skip _thinkingFields() entirely so the endpoint uses its own default.
    if (level === 'default') return -1;
    return (_THINK_BUDGETS[provider] ?? _THINK_BUDGETS.google)[level] ?? 0;
}
function getTavilyKey()      { return ls('fg_tavily_key'); }
function getHFKey()          { return ls('fg_hf_key'); }
// Normalizes a missing scheme (e.g. "myworker.workers.dev" pasted without "https://") —
// unprefixed, fetch() resolves it as a path relative to the current page's own origin
// instead of the intended host, silently hitting the local app instead of the proxy.
function getSearchProxy() {
    const v = ls('fg_search_proxy');
    return v && !/^https?:\/\//i.test(v) ? `https://${v}` : v;
}
// Proxy selection lives in proxy.ts (resolveProxy); these keep the long-standing public names.
// Both fall back to the user-configured proxy first, then the default CF Worker on a static host,
// then the same-origin /api/proxy (see cf-worker/ for the Worker script).
function getEffectiveProxy() { return resolveProxy('get', getSearchProxy()); }
export function getLocalApiProxy() { return resolveProxy('post', getSearchProxy()); }
function getBraveKey()       { return ls('fg_brave_key'); }
function getGithubToken()      { return ls('fg_github_token'); }
function getStackExchangeKey() { return ls('fg_stackexchange_key'); }
export function getSandboxProvider()  { return ls('fg_sandbox_provider', 'wasm'); }
// Set when the bash runtime fails to start in this browser (older engines pass the feature check
// but cannot run the bundle). The prompt and tool list are rebuilt each turn, so they then stop
// offering bash instead of the AI retrying a shell that cannot work.
let _bashBroken: string | null = null;
let _bashEverRan = false;
export function browserBashAvailable(): boolean {
    return !_bashBroken && typeof BigInt === 'function' && typeof WebAssembly === 'object' && typeof Worker === 'function'
        && typeof DataView.prototype.getBigUint64 === 'function' && typeof DataView.prototype.setBigUint64 === 'function';
}

// ── Geo / IP cache ────────────────────────────────────────────────────────
// Fetches https://ipinfo.io/json once at startup and caches the result in
// localStorage keyed by IP.  Re-fetches when the stored IP differs from the
// current one (detected on the next startup after an IP change) or after 7 days.
const GEO_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

// On unless the user turns it off (Settings → Privacy): the lookup sends the user's IP to ipinfo.io
// and the result (city, region, ISP) goes into prompts. Without it the location skill uses timezone + locale.
// Never at the Provider-only and Local privacy levels.
export function geoLookupEnabled(): boolean {
    try { return getPrivacyLevel() === 'routed' && localStorage.getItem('fg_geo_lookup') !== '0'; } catch { return false; }
}

export function getGeoCache(): { ip?:string; city?:string; region?:string; country?:string; timezone?:string; org?:string } | null {
    try {
        if (!geoLookupEnabled()) return null;
        const raw = localStorage.getItem(KEYS.GEO_CACHE);
        if (!raw) return null;
        const d = JSON.parse(raw);
        if (!d || typeof d !== 'object') return null;
        // Expire after TTL
        if (typeof d.ts === 'number' && Date.now() - d.ts > GEO_TTL_MS) return null;
        return d;
    } catch { return null; }
}

export async function prefetchGeoCache(): Promise<void> {
    try {
        if (!geoLookupEnabled()) return;
        const cached = getGeoCache();
        if (cached?.ip) return; // still fresh
        const res  = await fetch('https://ipinfo.io/json');
        if (!res.ok) return;
        const data = await res.json();
        const entry = {
            ip:       data.ip       ?? '',
            city:     data.city     ?? '',
            region:   data.region   ?? '',
            country:  data.country  ?? '',
            timezone: data.timezone ?? '',
            org:      data.org      ?? '',
            ts:       Date.now(),
        };
        localStorage.setItem(KEYS.GEO_CACHE, JSON.stringify(entry));
    } catch { /* network unavailable — silently skip */ }
}

// ── Agent loop settings ────────────────────────────────────────────────────
function getAgentToolTruncation()   { return ls('fg_agent_tool_result_truncation', 'true') !== 'false'; }
// A whole-number setting. A stored value that is not a number (a hand-edited or imported profile:
// "80k", "") gives the default, never NaN: with NaN every `> limit` test is false, so results
// were never truncated and compaction never started.
export function intSetting(key: string, def: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
    const n = parseInt(ls(key, String(def)), 10);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
}
function getAgentMaxToolResult()    { return intSetting('fg_agent_max_tool_result', 100000, 1); }
function getDirectorMaxToolResult() { return intSetting('fg_director_max_tool_result', 100000); } // 0 = disabled
export function getAgentProactiveCompact() { return ls('fg_agent_proactive_compact', 'true') !== 'false'; }
export function getAgentCompactAt()        { const v = parseFloat(ls('fg_agent_compact_at', '0.75')); return Number.isFinite(v) && v > 0 && v <= 1 ? v : 0.75; }
export function getAgentCompactTokens()    { return intSetting('fg_agent_compact_tokens', 80000); } // 0 = disabled

// Steps per turn: default 100, settable 1–MAX_STEPS. A cleared or invalid field falls back to
// the default rather than NaN (which ended every turn after its first step).
export function getAgentMaxSteps() {
    const n = parseInt(ls('fg_agent_max_rounds', '100'), 10);
    return Number.isFinite(n) && n >= 1 ? Math.min(n, MAX_STEPS) : 100;
}
export function getAgentLeanWorkers()        { return ls('fg_agent_lean_workers', 'true') !== 'false'; }
export function getAgentWorkerHistory()      { return ls('fg_agent_worker_history', 'true') !== 'false'; }
function getAgentPromptTemplate()     { return ls('fg_agent_prompt_template', ''); }
export function getAgentConcisePrompts()     { return ls('fg_agent_concise_prompts', 'true') !== 'false'; }
export function getAgentWorkerReduce()       { return ls('fg_agent_worker_reduce', 'true') !== 'false'; }
function getAgentRoleModelRouting()   { return ls('fg_agent_role_model_routing', 'true') !== 'false'; }
export function getEndpointRotation()        { return ls('fg_endpoint_rotation', 'false') !== 'false'; }
export function getSingleRequestPerEndpoint() { return ls('fg_single_request_per_endpoint', 'true') !== 'false'; }
function getRotationStepN()           { return intSetting('fg_rotation_step_n', 5, 1); }
function getAgentMaxDelegationDepth() { return intSetting('fg_agent_max_delegation_depth', 1); }
function getAgentLedger()             { return ls('fg_agent_ledger', 'true') !== 'false'; }
function getAgentReviewLogs()         { return ls('fg_agent_review_logs', 'false') !== 'false'; }
// (entity memory removed)
function getIntentValidation() { return ls(KEYS.INTENT_VALIDATION, 'heuristic'); } // 'off' | 'heuristic'
// 'off' | 'high' | 'all'. Unset, it follows the sandbox: code that runs on the host unisolated
// (the 'local' provider → /api/execute without bubblewrap, as the user) asks first; browser
// sandboxes and an isolated /api/execute don't. __FG_SERVER_INFO comes from the dev server.
export function getToolApproval() {
    const hostUnisolated = getSandboxProvider() === 'local'
        && !(typeof window !== 'undefined' && (window as any).__FG_SERVER_INFO?.execIsolated);
    const stored = ls('fg_tool_approval', hostUnisolated ? 'high' : 'off');
    // An imported or hand-edited value outside the three means nothing to the approval gate, which only asks for 'high' and 'all': it would read as 'off' (codex R403).
    return stored === 'off' || stored === 'high' || stored === 'all' ? stored : (hostUnisolated ? 'high' : 'off');
}


function getRunnerMaxConsecutiveFails() { return intSetting('fg_agent_loop_max_consecutive_failures', 5, 1); }
// Autopilot: how many fresh step budgets a task may have after the first (a turn that hits its step limit gets a plain "Continue"); 0 = pause at the first step limit.
function getRunnerMaxContinues()        { return intSetting('fg_runner_max_continues', 25, 0, 25); }
function getRateLimitCooldownMs()             { return intSetting('fg_rate_limit_cooldown_min', 2) * 60_000; }
function getRunnerQa()        { return ls('fg_agent_loop_qa',        'true')  !== 'false'; }
function getQaEnabled()          { return ls('fg_qa_enabled',          'true')  !== 'false'; }
function getQaTestRunner()       { return ls('fg_qa_test_runner',       'true')  !== 'false'; }
function getQaAcceptanceReview() { return ls('fg_qa_acceptance_review', 'true')  !== 'false'; }
function getQaPageCheck()        { return ls('fg_qa_page_check',        'true')  !== 'false'; }
function getQaRegressionGuard()  { return ls('fg_qa_regression_guard',  'false') !== 'false'; }
function getQaReworkLimit()      { return intSetting('fg_qa_rework_limit', 3); }
function getShowNudges()     { return ls('fg_show_nudges', 'false') !== 'false'; }
function getEditReviewEnabled()  { return ls('fg_edit_review_enabled', 'false') !== 'false'; }
// Worker thinking budget: token count, or -1 to inherit from main model setting. Default: 24576 (high).
export function getWorkerThinkingBudget()  {
    const v = parseInt(ls('fg_worker_thinking_budget', '24576'), 10);
    return v === -1 ? thinkingLevelBudget('google') : Number.isFinite(v) ? v : 24576;
}
// preserve_thinking: pass reasoning_content back to vLLM so the chat template re-inserts
// <think> blocks in subsequent turns (multi-turn reasoning continuity). Default on.
// Only has effect for provider:vllm; sent with thinking on and also with thinking off (budget 0), where it keeps the prefix cache of the earlier turns.
export function getPreserveThinking() { return ls('fg_preserve_thinking', 'true') !== 'false'; }

// ── Model catalog ──────────────────────────────────────────────────────────

// Built-in models — never mutated at runtime.
// rpm/rpd: known free-tier limits (requests per minute / per day). Absent = unlimited/unknown.
// These are conservative minimums — actual paid-tier limits are higher.
const MODEL_CATALOG = [
    // ── Google (free tier via AI Studio) ──────────────────────────────────────
    // https://ai.google.dev/gemini-api/docs/models
    { provider:'google',     model:'gemini-3.5-flash-lite',                               label:'Gemini 3.5 Flash Lite',         released:'2026-07', contextK:1048, params:null, media:['text','image'],                tools:true,  thinking:true,  rpm:30,  rpd:1500, note:'Efficient Gemini; thinking mode' },
    { provider:'google',     model:'gemini-2.5-flash-lite',                               label:'Gemini 2.5 Flash Lite',         released:'2025-07', contextK:1048, params:null, media:['text','image'],                tools:true,  thinking:true,  rpm:30,  rpd:1500, note:'Prior generation; fastest Gemini; supports thinking mode' },
    { provider:'google',     model:'gemma-4-31b-it',                                      label:'Gemma 4 31B',                   released:'2026-04', contextK:256,  params:31,   media:['text','image'],                tools:true,  thinking:false, rpm:30,  rpd:1500, note:'Strong open model; 256K context; native tool use; runs locally at 24GB VRAM. Reasons inline (<thought>), cannot be turned off via the API. Unreliable on Google\'s API: HTTP 500 on many requests (2026-09-27; still 500 on 2026-10-06) — Gemma 4 26B is the steadier utility model and the default one' },
    { provider:'google',     model:'gemma-4-26b-a4b-it',                                  label:'Gemma 4 MoE 27B',               released:'2026-04', contextK:256,  params:25.2,   media:['text','image'],                tools:true,  thinking:false, rpm:30,  rpd:1500, note:'MoE open model; fast inference (3.8B active params); 256K context' },
    // ── Groq (free tier) ──────────────────────────────────────────────────────
    // https://console.groq.com/docs/models
    { provider:'groq',       model:'openai/gpt-oss-120b',                                 label:'GPT-OSS 120B (Groq)',           released:'2025-08', contextK:128,  params:117,  media:['text'],                        tools:true,  thinking:false, rpm:30,  rpd:1000, note:'OpenAI open-weight model served on Groq infrastructure. Free-tier limits read from Groq response headers 2026-10-06: 1000 requests/day and only 8000 tokens/minute, so long agent contexts can be refused' },
    { provider:'groq',       model:'openai/gpt-oss-20b',                                  label:'GPT-OSS 20B (Groq)',            released:'2025-08', contextK:128,  params:21,   media:['text'],                        tools:true,  thinking:false, rpm:30,  rpd:1000, note:'Ultra-fast ~1000 T/s; OpenAI open-weight 20B on Groq infrastructure. Free tier: 1000 requests/day, 8000 tokens/minute (response headers, 2026-10-06)' },
    { provider:'groq',       model:'qwen/qwen3.8-27b',                                    label:'Qwen3.8 27B (Groq)',            released:'2026-08', contextK:131,  params:27,   media:['text','image'],                tools:true,  thinking:true,  rpm:30,  rpd:1000, note:'Qwen3.8 27B dense VLM on Groq; tool calls verified 2026-10-06; 131K context, 16K max output. Free tier: 1000 requests/day, 8000 tokens/minute (response headers); paid per token beyond that' },
    // ── NVIDIA NIM ────────────────────────────────────────────────────────────
    // https://build.nvidia.com/models
    { provider:'nvidia',     model:'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning',       label:'Nemotron Nano Omni 30B',        released:'2026-04', contextK:128,  params:30,   media:['text','image'],                tools:false, thinking:true,  note:'Multimodal (text, image); cloud endpoint silently drops data: audio URLs — use OpenRouter or Voxtral for audio' },
    { provider:'nvidia',     model:'nvidia/nemotron-3-ultra-550b-a55b',                   label:'Nemotron Ultra 550B',           released:'2026-06', contextK:1000, params:550,  media:['text'],                        tools:true,  thinking:true,  note:'550B MoE (55B active); 1M context; highest-capability Nemotron reasoning model; fn-tag tool calls' },
    { provider:'nvidia',     model:'z-ai/glm-5.3-flash',                                  label:'GLM 5.3 Flash (NVIDIA)',        released:'2026-10', contextK:200,  params:null, media:['text'],                        tools:true,  thinking:true,  note:'Tool call verified 2026-10-17; NIM free credits' },
    { provider:'nvidia',     model:'stepfun-ai/step-5-preview',                           label:'Step 5 Preview (NVIDIA)',       released:'2026-10', contextK:1000, params:600,  media:['text','image'],               tools:true,  thinking:true,  note:'StepFun flagship; tool call verified 2026-10-17; NIM free credits' },
    { provider:'nvidia',     model:'nvidia/nemotron-3.5-super-vl-120b-a12b',              label:'Nemotron 3.5 Super VL 120B',    released:'2026-10', contextK:1000, params:120,  media:['text','image'],               tools:true,  thinking:true,  note:'Tool call verified 2026-10-17; NIM free credits' },
    { provider:'nvidia',     model:'minimaxai/minimax-m3.1-flash',                        label:'MiniMax M3.1 Flash (NVIDIA)',  released:'2026-10', contextK:1000, params:null, media:['text'], tools:true, thinking:true, note:'MiniMax M3.1 Flash on NVIDIA NIM; tool call verified 2026-11-05; long-chat test 2026-11-05: 79.2% of microtasks, the free tier refused prompts above about 235K, 24 tok/s' },
    { provider:'nvidia',     model:'poolside/laguna-xs-2.1',                              label:'Laguna XS 2.1 (NVIDIA)',        released:'2026-07', contextK:262,  params:33,   media:['text'],                        tools:true,  thinking:false, note:'Poolside Laguna XS; 33B MoE (3B active); 262K ctx; tool call verified 2026-12-05; NIM free credits; long-chat test 2026-12-05: 53.5% of microtasks (53 of 99: coding 29/35, knowledge 16/32, reasoning 8/32), 250K in all three conversations, 40 tok/s; its OpenRouter, Nous, Kilo and Vercel routes are gone' },
    { provider:'nvidia',     model:'mistralai/mistral-large-4-1t-a52b',                  label:'Mistral Large 4 (NVIDIA)',      released:'2026-10', contextK:1048, params:1000, media:['text'],                        tools:true,  thinking:false, note:'Mistral Large 4; 1T MoE (52B active with embeddings); 1M ctx; weights released 2026-10-29; tool call verified 2026-12-05; NIM free credits; long-chat test 2026-12-05: 87.9% of microtasks (29 of 33: coding 11/11, knowledge 11/11, reasoning 7/11), one conversation to 206K, then a 300 s read timeout three times ended it (20K and 50K starts not run); SLOW: median request 32 s, 21 of 71 over 100 s, longest 268 s, 11 tok/s, so a 90 s stream stall limit would drop about a third of its requests; three earlier runs of the same test: read timeouts, a harness bug, a timeout at 40K' },
    { provider:'nvidia',     model:'thinkingmachines/inkling-2-small',                   label:'Inkling 2 Small (NVIDIA)',      released:'2026-11', contextK:1048, params:594,  media:['text'],                        tools:true,  thinking:true,  note:'Thinking Machines Inkling 2 Small; 594B MoE (17B active), reasoning; 1M ctx; tool call verified 2026-12-05; NIM free credits; long-chat test 2026-12-05: 88.9% of microtasks (24 of 27: coding 9/9, knowledge 9/9, reasoning 6/9), one conversation to 193K, then a 300 s read timeout ended it (20K and 50K starts not run; the first run had no round graded, same timeout); SLOW: median request 37 s, 25 of 80 over 100 s, longest 299 s, 15 tok/s, so a 90 s stream stall limit would drop about a third of its requests; its OpenRouter route is 403 "agentic harnesses only"' },
    { provider:'nvidia',     model:'thinkingmachines/inkling-2-mini',                    label:'Inkling 2 Mini (NVIDIA)',       released:'2026-12', contextK:1048, params:null, media:['text'],                        tools:true,  thinking:true,  note:'Thinking Machines Inkling 2 Mini; NIM free credits; tool call verified 2026-12-15; not yet measured in the long-chat test' },
    // ── OpenRouter (free tier only) ───────────────────────────────────────────
    // https://openrouter.ai/models
    { provider:'openrouter', model:'nvidia/nemotron-3-ultra-550b-a55b:free',             label:'Nemotron Ultra 550B (free)',    released:'2026-06', contextK:1000, params:550,  media:['text'],                        tools:true,  thinking:true,  rpm:20,  rpd:50,   note:'550B MoE (55B active); 1M context; highest-capability Nemotron reasoning; fn-tag tool calls; free via OpenRouter' },
    { provider:'openrouter', model:'nvidia/nemotron-3.5-lightning:free',                 label:'Nemotron 3.5 Lightning (free)', released:'2026-08', contextK:1000, params:30,   media:['text'],                        tools:true,  thinking:true, rpm:20,  rpd:50,   note:'30B MoE (3B active); 1M context; fast tool-capable model; free via OpenRouter' },
    { provider:'openrouter', model:'nvidia/nemotron-3.5-super-vl:free',                  label:'Nemotron 3.5 Super VL (free)', released:'2026-10', contextK:1000, params:120,  media:['text','image'],                tools:true,  thinking:true, rpm:20, rpd:50,  note:'Tool call verified 2026-10-17' },
    { provider:'openrouter', model:'meta/muse-ember-1.1:free', label:'Muse Ember 1.1 (free)', released:'2026-12', contextK:1048, params:null, media:['text'], tools:true, thinking:true, rpm:20, rpd:50, note:'Meta Muse Ember 1.1; 1M ctx; tool call verified 2026-12-12; free via OpenRouter (about 50 requests a day); the Kilo route of the same model scored 93.3% in the long-chat test (2026-12-12); Meta\'s data terms not checked' },
    { provider:'openrouter', model:'liquid/lfm-3-1.7b:free', label:'LFM3 1.7B (free)', released:'2026-11', contextK:262, params:1.7, media:['text'], tools:true, thinking:true, rpm:20, rpd:50, note:'LiquidAI LFM3 1.7B, a very small model; free via OpenRouter; tool call verified 2026-12-15' },
    { provider:'openrouter', model:'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label:'Nemotron Nano Omni 30B (free)',released:'2026-04', contextK:256,  params:30,   media:['text','image'],                tools:true, thinking:true,  rpm:20,  rpd:50,   note:'Multimodal reasoning; 256K context; free via OpenRouter' },
    { provider:'openrouter', model:'google/gemma-4-31b-it:free',                         label:'Gemma 4 31B (free)',           released:'2026-04', contextK:262,  params:31,   media:['text','image'],                tools:true,  thinking:true, rpm:20,  rpd:50,   note:'Google Gemma 4 31B; 262K context; free via OpenRouter' },
    { provider:'openrouter', model:'google/gemma-4-26b-a4b-it:free',                     label:'Gemma 4 MoE 27B (free)',       released:'2026-04', contextK:262,  params:25.2,   media:['text','image'],                tools:true,  thinking:true, rpm:20,  rpd:50,   note:'Google Gemma 4 MoE (3.8B active); 262K context; free via OpenRouter' },
    { provider:'openrouter', model:'recursive/flint-v1.1:free',                         label:'Flint v1.1 (free)',             released:'2026-12', contextK:262,  params:40,   media:['text'],                        tools:true,  thinking:true,  rpm:20,  rpd:50,   note:'39.8B MoE (2.5B active); 262K ctx; built for coding agents; tool call verified 2026-12-05; not run through the long-chat test on this route: the Vercel route of the same model scored 44.1% (2026-12-05); free via OpenRouter' },
    // ── Nous Portal ───────────────────────────────────────────────────────────
    // https://portal.nousresearch.com/models — 300+ models; rotating free tier (50 RPM / 500K TPM).
    // Free-model catalog rotates monthly; check portal for current availability.
    { provider:'nous', model:'upstage/solar-mini-4-5:free',  label:'Solar Mini 4.5 (free)',        released:'2026-11', contextK:524, params:34,  media:['text'],                 tools:true, thinking:true,  note:'34B MoE (3B active); 524K ctx; free via Nous Portal; tool call verified 2026-12-05; long-chat test 2026-12-05: 55.6% of microtasks (10 of 18: coding 6/6, knowledge 2/6, reasoning 2/6), Nous stopped it at 117K (429 rate limit on the key), 111 tok/s; replaces Solar Mini 4, which Nous no longer lists' },
    // ── TokenHarbor ───────────────────────────────────────────────────────────
    // https://tokenharbor.ai/models — unified multi-provider gateway; API key prefix: thk_live_
    // cooldownMs: 7-day flat cooldown on rate-limit/quota errors for free-tier weekly limits.
    { provider:'tokenharbor', model:'deepseek-v4.1-flash:free', label:'DeepSeek V4.1 Flash (free)', released:'2026-09', contextK:1000, params:null, media:['text'], tools:true, thinking:true,  cooldownMs: 604800000, note:'KiloBench (Terminal Bench 2.0) 75.3%, S tier, the highest-scoring open-weight model on the Kilo leaderboard; free tier via TokenHarbor; weekly quota' },
    { provider:'tokenharbor', model:'mimo-v2.5:free',         label:'MiMo V2.5 (free)',         released:'2026-04', contextK:1048, params:310,  media:['text'], tools:true, thinking:true,  cooldownMs: 604800000, note:'310B MoE (15B active); XiaomiAI MiMo V2.5 reasoning model; free tier via TokenHarbor; weekly quota' },
    { provider:'tokenharbor', model:'mimo-v2.6-flash:free',   label:'MiMo V2.6 Flash (free)',   released:'2026-09', contextK:1050, params:null, media:['text'], tools:true, thinking:true,  cooldownMs: 604800000, note:'XiaomiAI MiMo V2.6 Flash; 1M context; tool calls verified 2026-10-06; free tier via TokenHarbor; weekly quota' },
    { provider:'tokenharbor', model:'muse-ember-1.1:free', label:'Muse Ember 1.1 (Limited Free)', released:'2026-12', contextK:1048, params:null, media:['text'], tools:true, thinking:true, cooldownMs: 604800000, note:'Meta Muse Ember 1.1; 1M ctx; free tier via TokenHarbor, weekly quota (429 on 2026-12-12, back 15 Dec 04:23 UTC, so not probed for tool calls); the Kilo route of the same model scored 93.3% in the long-chat test (2026-12-12)' },
    // ── Kilo ─────────────────────────────────────────────────────────────────
    // https://kilo.ai — OpenAI-compatible inference gateway; :free models need a Kilo key (keyless requests stopped working in 2026-10)
    // (anonymous, 200 req/hour/IP). API key unlocks higher-tier models and rate limits.
    { provider:'kilo', model:'nvidia/nemotron-3-ultra-550b-a55b:free',        label:'Nemotron 3 Ultra 550B (free)',     released:'2026-06', contextK:1000, params:550, media:['text'],        tools:true, thinking:true,  note:'550B MoE (45B active); 1M ctx; deep reasoning; free via Kilo' },
    { provider:'kilo', model:'nvidia/nemotron-3.5-lightning:free',              label:'Nemotron 3.5 Lightning (free)',    released:'2026-08', contextK:1000, params:30,  media:['text'],        tools:true, thinking:true, note:'30B MoE (3B active); 1M ctx; fast; free via Kilo' },
    { provider:'kilo', model:'nvidia/nemotron-3.5-super-vl:free',               label:'Nemotron 3.5 Super VL (free)',     released:'2026-10', contextK:1000, params:120, media:['text','image'], tools:true, thinking:true, note:'120B MoE; 1M ctx; tool call verified 2026-10-17; free via Kilo' },
    { provider:'kilo', model:'stealth/glyph-cluster',                           label:'Glyph Cluster (stealth, free)',    released:'2026-10', contextK:256,  params:null, media:['text'],        tools:true, thinking:true, note:'Anonymous early-access model; tool call verified 2026-10-17; the provider may retain prompts and outputs' },
    { provider:'kilo', model:'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free', label:'Nemotron 3 Nano Omni 30B (free)', released:'2026-04', contextK:256, params:30, media:['text','image'], tools:true, thinking:true,  note:'30B MoE (3B active); 256K ctx; omni reasoning; free via Kilo' },
    { provider:'kilo', model:'reflection/beam-contributor', label:'Beam 1.0 Contributor (free)', released:'2026-12', contextK:1048, params:501, media:['text'], tools:true, thinking:true, note:'Reflection Beam 1.0; 501B MoE (23B active); 1M ctx; free via Kilo under contributor terms: Reflection may use prompts and outputs to improve its models; HTTP 402 on 2026-12-03, free and tool call verified 2026-12-05; long-chat test 2026-12-05: 87.5% of microtasks (56 of 64), 246K ceiling in the 10K conversation, Kilo\'s free-model limit (429) stopped the 20K one at 186K, 92 tok/s; the Vercel route of the same model scored 92.2% in two runs' },
    { provider:'kilo', model:'meta/muse-ember-1.1:free', label:'Muse Ember 1.1 (free)', released:'2026-12', contextK:1048, params:null, media:['text'], tools:true, thinking:true, note:'Meta Muse Ember 1.1; 1M ctx; free via Kilo; Meta\'s data terms not checked; long-chat test 2026-12-12: 93.3% of microtasks (98 of 105), 240-245K ceiling in all three conversations, 55 tok/s, no quota stop in 35M tokens; the Vercel route scored 68.4% (78 of 114) and is not in the catalog' },
    { provider:'kilo', model:'recursive/flint-v1.1:free', label:'Flint v1.1 (free)', released:'2026-12', contextK:262, params:40, media:['text'], tools:true, thinking:true, note:'39.8B MoE (2.5B active); 262K ctx; built for coding agents; tool call verified 2026-12-05; not run through the long-chat test on this route: the Vercel route of the same model scored 44.1% (2026-12-05); free via Kilo' },

    // ── Vercel AI Gateway ──────────────────────────────────────────────────────
    // https://vercel.com/ai-gateway — OAI-compatible gateway; API key required for inference.
    // Free ($0/token) models; the public /models list tags them "free" (the updater probes known ids if it omits them).
    // Every request, $0 models included, needs a positive credit balance on the account (402 otherwise, 2026-10-29).
    // Beam 1.0 (beam-free, beam) needed the reasoning of every earlier reply sent back (payload-builder modelNeedsReasoningEcho); beam-contributor did not ask for it in two ladder runs (2026-12-03), but two user sessions got the 400 on Vercel on 2026-12-07/08, so it is listed too.
    // Model IDs use provider/model format (e.g. reflection/beam-contributor).
    { provider:'vercel', model:'reflection/beam-contributor',          label:'Beam 1.0 Contributor ($0)',    released:'2026-12', contextK:1048, params:501,  media:['text'],        tools:true,  thinking:true,  note:'Reflection Beam 1.0; 501B MoE (23B active); 1M ctx; $0/token on Vercel under contributor terms: Reflection may use prompts and outputs to improve its models; tool call verified 2026-12-03; long-chat test 2026-12-03: 86.0% of microtasks (80 of 93; one conversation lost its coding, 0 of 8, on a slow route) and 98.0% (97 of 99) on the rerun, 250K in all six conversations, 149-153 tok/s' },
    { provider:'vercel', model:'recursive/flint-v1.1',                    label:'Flint v1.1 ($0)',              released:'2026-12', contextK:262,  params:40,   media:['text'],        tools:true,  thinking:true,  note:'39.8B MoE (2.5B active); 262K ctx; $0/token on Vercel; tool call verified 2026-12-05; long-chat test 2026-12-05: 44.1% of microtasks (45 of 102: coding 33/36, knowledge 1/33 because it names the city where the country is asked, reasoning 11/33), 250K in all three conversations, 21 tok/s; weaker and slower than v1.0 (72.8%, 67 tok/s), which is gone' },
    { provider:'vercel', model:'nvidia/nemotron-3.5-lightning-free',   label:'Nemotron 3.5 Lightning (free)', released:'2026-08', contextK:1000, params:30,   media:['text'],        tools:true,  thinking:true,  note:'30B MoE (3B active); $0/token; tool call verified 2026-10-17' },

    // MoonMath Free plan: daily allowance on these two Flash models; API key required.
    // https://zro.moonmath.ai/pricing (2026-11-01). Paid accounts meter usage; quotas are not published.
    { provider:'moonmath', model:'deepseek-v4.1-flash', label:'DeepSeek V4.1 Flash (MoonMath)', released:'2026-09', contextK:1000, params:null, media:['text','image'], tools:true, thinking:true, note:'MoonMath Free plan daily allowance; API key required. Paid plans meter usage. API docs list 1M context and 64K output. Completion and streamed tool round trip verified 2026-11-01; daily allowance size not measured.' },
    { provider:'moonmath', model:'glm-5.3', label:'GLM 5.3 (MoonMath)', released:'2026-10', contextK:1000, params:null, media:['text','image'], tools:true, thinking:true, note:'MoonMath Free plan daily allowance; API key required. Replaces glm-5.3-flash, which MoonMath no longer serves (HTTP 403, 2026-11-23). Listed by its /models and accepted (HTTP 402 at the daily limit); not yet probed with a tool call or run through the long-chat test.' },
    // Requesty: $0 routes among its 800+ priced models; free calls work on a $0 balance. In-flight requests per organization are
    // capped at (balance rounded up) x tier multiplier, about 2 at $0 (checked 2026-11-01). Tool calls (streamed) checked 2026-11-01;
    // images checked with a random code (Gemma 4 rejects images here, HTTP 400).
    { provider:'requesty', model:'nvidia/nemotron-3-ultra-550b-a55b', label:'Nemotron Ultra 550B (Requesty)', released:'2026-06', contextK:1000, params:550, media:['text'], tools:true, thinking:true, note:'550B MoE (55B active); 1M context. Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). Requesty lists the route as possibly used for training, with 30-day retention.' },
    { provider:'requesty', model:'nvidia/nemotron-3.5-lightning-30b-a3b', label:'Nemotron 3.5 Lightning (Requesty)', released:'2026-08', contextK:1000, params:30, media:['text'], tools:true, thinking:true, note:'30B MoE (3B active); 1M context. Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). Requesty lists the route as possibly used for training, with 30-day retention.' },
    { provider:'requesty', model:'nvidia/nemotron-3-nano-omni-30b-a3b-reasoning', label:'Nemotron 3 Nano Omni (Requesty)', released:'2026-06', contextK:131, params:30, media:['text','image'], tools:true, thinking:true, note:'30B MoE (3B active); 131K context; image reading verified 2026-11-01. Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). Requesty lists the route as possibly used for training, with 30-day retention.' },
    { provider:'requesty', model:'google/gemma-4-31b-it', label:'Gemma 4 31B (Requesty)', released:'2026-04', contextK:262, params:31, media:['text'], tools:true, thinking:false, note:'256K context, 8K output; images rejected on this route (HTTP 400, 2026-11-01). Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5).' },
    // ── Numes ─────────────────────────────────────────────────────────────────
    // https://numes.ai/docs/quickstart — OpenAI-compatible gateway (api.numes.ai/api/v1); :free models need a key. Browsers on other origins are refused, so calls go through the proxy.
    // Streaming and tool calls checked 2026-12-06. amazon/ergo-1.0:free is listed too but answered 429 "provider capacity is exhausted", so it is not added.
    { provider:'numes', model:'deepseek/deepseek-v4.1-flash:free', label:'DeepSeek V4.1 Flash (Numes, free)', released:'2026-09', contextK:1048, params:null, media:['text'], tools:true, thinking:true, note:'Free route via Numes; API key required; 1M context; streamed tool call verified 2026-12-06; shared provider capacity, so 429 "capacity is exhausted" happens' },
    // ── Vultr ─────────────────────────────────────────────────────────────────
    // https://api.vultrinference.com/docs/models — OpenAI-compatible (api.vultrinference.com/v1); Authorization: Bearer. CORS echoes the page origin, so browsers call it directly.
    // Limits (docs/concepts/limits, 2026-12-08): the two :free chat models allow 30 requests/min and 4 at once each, counted per model and subscription; a 429 carries Retry-After to the minute boundary. No token quota is published. Thinking comes back as message.reasoning / delta.reasoning (not reasoning_content).
    { provider:'vultr', model:'deepseek-v4.1-flash-1017:free', label:'DeepSeek V4.1 Flash 1017 (Vultr, free)', released:'2026-11', contextK:1048, params:null, media:['text'], tools:true, thinking:true, note:'Free route; API key required; 1M context; 30 requests/min and 4 at once' },
    { provider:'vultr', model:'qwen3.8-flash-next:free', label:'Qwen 3.8 Flash Next (Vultr, free)', released:'2026-11', contextK:262, params:null, media:['text'], tools:true, thinking:true, note:'Free route; API key required; 262K context; streamed tool call verified 2026-12-08; 30 requests/min and 4 at once' },
];


// ── Custom user-defined models ─────────────────────────────────────────────
function getCustomModels() {
    try { return JSON.parse(ls(KEYS.CUSTOM_MODELS, '[]')); } catch { return []; }
}
// localStorage fills up with cached chat histories; on a quota error, evict old chats' caches
// and retry. Throws if it still does not fit, so callers can tell the user.
function saveCustomModels(arr: any) {
    (globalThis as any).clearLearnedToolFormats?.();   // and a learned "no tools" (codex R546)
    (globalThis as any).clearLearnedRefusals?.();   // a changed model list may mean a different server: ask it again (images, thinking controls, reasoning echo)
    const val = JSON.stringify(arr);
    const set = () => { try { return setPref(KEYS.CUSTOM_MODELS, val); } catch { return false; } };
    if (set()) return;
    if (typeof evictOldChatCaches === 'function' && evictOldChatCaches(set)) return;
    throw new Error('Browser storage is full — could not save the model list. Delete some old chats and try again.');
}

// ── Release dates for custom models ────────────────────────────────────────
// Built-in entries carry a hand-checked `released`. Custom ones (added by the model update or by
// hand) may not, so fillMissingReleased() gives each a date, in this order:
//   1. the provider-reported timestamp remembered from the last model update (a real date);
//   2. a newer version of the same family that has a real date, minus 3 months;
//   3. the month the model was first seen.
// 2 and 3 set `releasedEstimated`, which the catalog table shows in gray.
const _CREATED_CACHE_KEY = 'fg_model_created';
function _readCreatedCache(): Record<string, number> {
    try { return JSON.parse(localStorage.getItem(_CREATED_CACHE_KEY) || '{}') || {}; } catch { return {}; }
}
// map: "provider|model" → Unix seconds, only for dates a provider really reported.
function rememberModelCreated(map: Record<string, number>) {
    try { localStorage.setItem(_CREATED_CACHE_KEY, JSON.stringify({ ..._readCreatedCache(), ...map })); } catch { /* best effort */ }
}
const _monthOf = (secs: number) => { const d = new Date(secs * 1000); return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 7); };   // a malformed date is no month (toISOString threw a RangeError)
function _monthMinus(ym: string, n: number): string {
    const [y, m] = ym.split('-').map(Number);
    const d = new Date(Date.UTC(y, m - 1 - n, 1));
    return Number.isNaN(d.getTime()) ? ym : d.toISOString().slice(0, 7);
}
// "google/gemini-3.5-flash-lite:free" → { family: "gemini flash lite", ver: [3, 5] }
function _modelFamily(model: string): { family: string; ver: number[] } {
    const id = model.split('/').pop()!.toLowerCase()
        .replace(/:free$|-free$|-instruct$|-it$|-preview$|-latest$|-\d{4}-\d{2}-\d{2}$/g, '');
    const ver: number[] = [];
    const words: string[] = [];
    for (const t of id.split(/[-_ ]/)) {
        const m = t.match(/^v?(\d+(?:\.\d+)*)$/);
        if (m) ver.push(...m[1].split('.').map(Number)); else if (!/^\d+[bk]$|^a\d+b$/.test(t)) words.push(t);
    }
    return { family: words.join(' '), ver };
}
const _verNewer = (a: number[], b: number[]) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) { const d = (a[i] ?? 0) - (b[i] ?? 0); if (d) return d > 0; }
    return false;
};
// Fills `released` on custom models that lack one (or have only an estimate) and saves the list.
// Returns true when anything changed.
function fillMissingReleased(): boolean {
    const custom = getCustomModels();
    if (!custom.some((m: any) => !m.released || m.releasedEstimated)) return false;
    const cache = _readCreatedCache();
    const known: { family: string; ver: number[]; released: string }[] = [];
    for (const m of getAllModels() as any[]) {
        if (!m.released || m.releasedEstimated) continue;
        const f = _modelFamily(m.model);
        if (f.ver.length) known.push({ ...f, released: m.released });
    }
    let changed = false;
    for (const m of custom as any[]) {
        if (m.released && !m.releasedEstimated) continue;
        const real = cache[`${m.provider}|${m.model}`];
        let released: string, estimated: boolean;
        if (real) { released = _monthOf(real); estimated = false; }
        else {
            const f = _modelFamily(m.model);
            const newer = f.ver.length && f.family
                ? known.filter(k => k.family === f.family && _verNewer(k.ver, f.ver)).map(k => k.released).sort()[0]
                : undefined;
            if (newer) { released = _monthMinus(newer, 3); estimated = true; }
            else if (m.released) continue;                       // keep the earlier first-seen month
            else { released = _monthOf(Date.now() / 1000); estimated = true; }
        }
        if (m.released === released && !!m.releasedEstimated === estimated) continue;
        m.released = released;
        if (estimated) m.releasedEstimated = true; else delete m.releasedEstimated;
        changed = true;
    }
    if (changed) { try { saveCustomModels(custom); } catch { /* storage full: dates stay unsaved */ } }
    return changed;
}

// ── Hidden built-in models (user-removed) ─────────────────────────────────
function getHiddenModels(): Set<string> {
    try { return new Set(JSON.parse(ls(KEYS.HIDDEN_MODELS, '[]'))); } catch { return new Set(); }
}
function saveHiddenModels(set: Set<string>) {
    try { localStorage.setItem(KEYS.HIDDEN_MODELS, JSON.stringify([...set])); } catch {}
}
function hideBuiltinModel(key: string) {
    const s = getHiddenModels(); s.add(key); saveHiddenModels(s);
}
function unhideBuiltinModel(key: string) {
    const s = getHiddenModels(); s.delete(key); saveHiddenModels(s);
}

// ── Canonical model ids ───────────────────────────────────────────────────
// The same model is served by several providers under different ids:
//   nvidia/nemotron-3-ultra-550b-a55b (nvidia), nvidia/nemotron-3-ultra-550b-a55b:free (openrouter, kilo).
// canonicalModelId() maps them to one id — lowercase, last path segment, no ":free"/":batch"-style
// suffix, no trailing "-free" — plus explicit aliases for names that differ beyond that. Used to
// group providers of one model (Settings → Model Priority ranking).
const _MODEL_ID_ALIASES: Record<string, string> = {
};
export function canonicalModelId(model: string): string {
    let id = String(model ?? '').toLowerCase().trim();
    id = id.slice(id.lastIndexOf('/') + 1);          // drop org / route prefix
    id = id.replace(/:[a-z0-9-]+$/, '');              // :free, :batch, :beta …
    id = id.replace(/-free$/, '');                    // Vercel "-free" ids
    return _MODEL_ID_ALIASES[id] ?? id;
}

// ── Per-model success counts ──────────────────────────────────────────────
// Successful main-agent requests per canonical model id (all providers of a model together),
// kept in localStorage. Used as a reliability signal by the Model Priority ranking.
export function getModelSuccessCounts(): Record<string, number> {
    try { const o = JSON.parse(localStorage.getItem(KEYS.MODEL_SUCCESS_COUNTS) || '{}'); return o && typeof o === 'object' ? o : {}; }
    catch { return {}; }
}
export function recordModelSuccess(model: string): void {
    if (!model) return;
    try {
        const counts = getModelSuccessCounts();
        const id = canonicalModelId(model);
        counts[id] = (counts[id] ?? 0) + 1;
        localStorage.setItem(KEYS.MODEL_SUCCESS_COUNTS, JSON.stringify(counts));
    } catch {}
}

// ── Free-model blacklist ──────────────────────────────────────────────────
// "provider|model" specs that a provider's /models endpoint lists as free and tool-capable,
// but every request to them fails. Model metadata cannot reveal these — they are found by
// calling the model — so the list is maintained by hand. Enforced everywhere:
//   • getAllModels() drops them, even from the user's custom models, and getMainModelList()
//     then prunes them from saved priority lists (its specs must exist in getAllModels());
//   • the model update check (model-update.ts) never proposes adding them.
// Record the error and date for each entry; re-check occasionally and delete entries that
// start working again.
export const FREE_MODEL_BLACKLIST: ReadonlySet<string> = new Set([
    'openrouter|stealth/tinsel-alpha',           // HTTP 404 "no longer available on OpenRouter: no provider serves this model anymore" (2026-12-12)
    'kilo|stealth/tinsel-alpha',                 // HTTP 404 "does not exist" (2026-12-12)
    'vercel|stealth/tinsel-alpha',               // HTTP 404 "model not found" (2026-12-12)
    'nous|stealth/tinsel-alpha',                 // HTTP 404 "does not exist" (2026-12-12)
    'openrouter|particle-ai/particle-1:free',    // HTTP 404 "unavailable for free; the paid version is particle-ai/particle-1" (2026-12-12)
    'kilo|particle-ai/particle-1:free',          // HTTP 404 "does not exist" (2026-12-12)
    'kilo|liquid/lfm-3-1.7b:free',               // HTTP 404 "currently unavailable" (2026-12-12)
    'nous|upstage/solar-mini4:free',             // dropped from the Nous catalog in the 2026-12-05 model update: a saved choice of it is retired
    'openrouter|thinkingmachines/inkling:free',  // HTTP 403 "only available on agentic harnesses" (2026-09-27)
    'kilo|thinkingmachines/inkling:free',        // HTTP 404 "currently unavailable"; dropped from Kilo's list (2026-09-27)
    'nous|meituan/longcat-2.0:free',             // HTTP 404 "no longer free" (2026-09-27)
    'kilo|baidu/ernie-5.5-flash-preview:free',   // HTTP 404 "model does not exist" (2026-12-07; was 89.8% in the long-chat test)
    'openrouter|baidu/ernie-5.5-flash-preview:free', // no longer listed by OpenRouter (2026-12-07)
    'nous|stepfun/step-3.7-flash:free',          // HTTP 404 "no longer free" (2026-12-07; the paid id is stepfun/step-3.7-flash)
    'nvidia|stepfun-ai/step-3.7-flash',          // HTTP 410 Gone: end of life 2026-08-28 on NVIDIA (the Nous paid id was still served then; its :free route was blacklisted 2026-12-07)
    'kilo|stepfun/step-3.7-flash:free',          // HTTP 404 "model does not exist" (2026-10-10)
    'nvidia|moonshotai/kimi-k2.6',               // HTTP 404 "Function ... Not found for account" (2026-10-17)
    'vercel|stealth/glyph-cluster',              // HTTP 403 "requires an active Pro plan with purchased AI Gateway credits" despite $0 price (2026-10-18)
    'nous|stepfun/step-5-preview:free',          // HTTP 404 "This model's free period has ended" (2026-10-20)
    'openrouter|minimax/minimax-m3.1-flash:free', // HTTP 404 "free launch period ended Oct 22" (2026-10-23)
    'kilo|minimax/minimax-m3.1-flash:free',      // HTTP 404 "model does not exist" (2026-10-23)
    'nous|meituan/longcat-2.5-preview:free',     // HTTP 404 "This model is no longer free" (2026-10-29)
    'nvidia|nvidia/nemotron-3-super-120b-a12b',  // HTTP 404 "Function ... Not found for account" (2026-11-01)
    'openrouter|poolside/laguna-s-2.1:free',     // HTTP 404 "no longer available on OpenRouter: no provider serves this model" (2026-11-01)
    'openrouter|poolside/laguna-xs-2.1:free',    // HTTP 404 "no longer available on OpenRouter: no provider serves this model" (2026-11-01)
    'openrouter|thinkingmachines/inkling-small:free', // HTTP 403 "only available on agentic harnesses" (2026-11-01)
    'nous|poolside/laguna-s-2.1:free',           // HTTP 404 "Couldn't find that" (2026-11-01)
    'nous|poolside/laguna-xs-2.1:free',          // HTTP 404 "Couldn't find that" (2026-11-01)
    'kilo|poolside/laguna-s-2.1:free',           // HTTP 404 "model does not exist" (2026-11-01)
    'kilo|poolside/laguna-xs-2.1:free',          // HTTP 404 "model does not exist" (2026-11-01)
    'vercel|poolside/laguna-s-2.1-free',         // HTTP 404 "free tier has ended" (2026-11-01)
    'requesty|novita/inclusionai/ling-3.0-tiny', // HTTP 404 provider "Not Found", though listed at $0 (2026-11-01)
    'requesty|nvidia/nemotron-3-super-120b-a12b', // HTTP 404 provider "Not Found", though listed at $0 (2026-11-01)
    'requesty|nvidia/nemotron-3-nano-30b-a3b',   // HTTP 410 provider "Gone", though listed at $0 (2026-11-01)
    'openrouter|thinkingmachines/inkling-2-small:free', // HTTP 403 "only available on agentic harnesses" (2026-11-15)
    'openrouter|xingchen-agi/xing4.0-29b-a4b:free', // HTTP 404 "no longer available on OpenRouter: no provider serves this model" (2026-11-15)
    'kilo|xingchen-agi/xing4.0-29b-a4b:free',    // HTTP 404 "currently unavailable" (2026-11-15)
    'kilo|recursive/flint-v1.0:free',            // HTTP 404 "currently unavailable" (2026-11-15)
    'kilo|stealth/cat-jam',                      // HTTP 404 "does not exist" (2026-11-15)
    'vercel|stealth/cat-jam',                    // HTTP 404 "not found" (2026-11-15)
    'openrouter|cohere/north-mini-code:free',    // HTTP 404 "no longer available on OpenRouter: no provider serves this model", not in the provider's list (2026-11-20)
    'kilo|cohere/north-mini-code:free',          // HTTP 404 "model does not exist", not in Kilo's list (2026-11-20)
    'vercel|inclusionai/ling-3.1-flash-1019',    // priced on Vercel since 2026-11-05: a saved selection or an edited copy would send billable requests to a route chosen as free
    'kilo|stealth/crouton-alpha',                // HTTP 404 "model does not exist"; stealth model withdrawn (2026-11-18)
    'nous|stealth/crouton-alpha',                // HTTP 404 "not found"; stealth model withdrawn (2026-11-18)
    'openrouter|stealth/crouton-alpha',          // no longer listed by OpenRouter; stealth model withdrawn (2026-11-18)
    'nous|reflection/beam-1.0-501b-a23b:free',   // HTTP 404 "This model's free period has ended" (2026-11-18)
    'openrouter|liquid/lfm-2.5-2.6b:free',       // no longer listed by OpenRouter (2026-11-18)
    'nvidia|deepseek-ai/deepseek-v4.1-flash',    // no longer in NVIDIA's /models list (2026-11-18)
    'tokenharbor|deepseek-v4-flash:free',        // no longer in TokenHarbor's /models list (2026-11-18)
    'moonmath|glm-5.3-flash',                    // HTTP 403 "not available for this API key"; MoonMath's /models lists glm-5.3, not glm-5.3-flash (2026-11-23)
    'requesty|mistral/leanstral-1-5',            // HTTP 404 "no longer available"; not listed as free by Requesty (2026-11-23)
    'openrouter|dots-studio/dots-3-note-preview:free', // HTTP 404 "no provider serves this model anymore" (2026-11-27)
    'kilo|dots-studio/dots-3-note-preview:free', // not listed as free by Kilo (2026-11-27; Kilo key invalid, not probed)
    'nvidia|google/gemma-4-31b-it',              // HTTP 410 Gone: end of life 2026-11-24 (2026-11-27)
    'nvidia|perplexity-ai/pplx-decider-v1.3',    // HTTP 404 on chat completions, though NVIDIA's /models lists it (2026-12-07, 2026-12-15)
    'requesty|novita/ling-3.1-flash',            // HTTP 404 "no longer available" (2026-11-27)
    'nous|meituan/longcat-2.5:free',             // HTTP 404 "no longer available" (2026-11-27)
    'nous|qwen/qwen4-max:free',                  // HTTP 404 "free period has ended" (2026-11-27)
    'vercel|reflection/beam-free',               // HTTP 404 "free tier has ended" (2026-12-03)
    'vercel|reflection/beam',                    // priced on Vercel since 2026-12-03 ($0.125 in / $0.40 out per M tokens): a saved selection would send billable requests to a route chosen as free
    'kilo|reflection/beam-free',                 // HTTP 404 "model does not exist"; Kilo lists only beam-contributor (HTTP 402 "paid model") now (2026-12-03)
    'openrouter|inclusionai/ling-3.2-flash:free', // HTTP 404 "no longer available on OpenRouter: no provider serves this model" (2026-12-03)
    'nous|tencent/hy4-flash:free',               // HTTP 404 "free period has ended"; tencent/hy4-flash is priced now (2026-12-03)
    'requesty|nvidia/muse-glimmer-30b',          // HTTP 404 "no longer available" (2026-12-03)
    'openrouter|scaledown/toolcall:free',        // not a chat model: it only returns one tool call and never text (2026-12-03)
    'kilo|scaledown/toolcall:free',              // not a chat model, as on OpenRouter (2026-12-03)
    'vercel|scaledown/toolcall',                 // not a chat model, as on OpenRouter (2026-12-03)
    'openrouter|recursive/flint-v1.0:free',      // HTTP 404 "no longer available on OpenRouter: no provider serves this model anymore"; Flint v1.1 replaces it (2026-12-05)
    'vercel|recursive/flint-v1.0',               // HTTP 404 "Model 'recursive/flint-v1.0' not found"; Flint v1.1 replaces it (2026-12-05)
]);
// A model of a removed provider is retired like a withdrawn one: a list that holds only those is empty by retirement, not a list to repair with the default endpoint (4a71646#2).
function isBlacklistedModel(spec: string): boolean { return FREE_MODEL_BLACKLIST.has(spec) || _REMOVED_PROVIDERS.has(String(spec).split('|')[0]); }
// Providers FreeGent no longer supports. Their entries are dropped even from saved custom models
// (e.g. ones an earlier model-update check added), so saved priority lists prune them too.
//   opencode — OpenCode Zen's free tier works only from the official OpenCode client since
//              2026-09-16 (HTTP 403 FreeTierError for every other client); removed 2026-09-27.
//   mistral  — the free "Experiment" API tier was replaced (noticed 2026-09-03); free keys now get
//              x-ratelimit-limit-req-minute: 0 on every model; removed 2026-09-27.
//   cerebras — API returns 402 "Payment required" on every model without a payment method on
//              the account (free trial credit now needs a card); removed 2026-09-27.
//   apinex   — free routes need a CAPTCHA-gated daily check-in on its site, and the 20M weighted tokens a day ran out within one
//              150K-token conversation (GPT-6 Luna scored 57% on the model ladder); removed 2026-11-01.
const _REMOVED_PROVIDERS = new Set(['opencode', 'mistral', 'cerebras', 'apinex']);

// All models = visible built-in catalog entries + user custom rows, minus the blacklist.
function getAllModels() {
    const hidden = getHiddenModels();
    const _keep = (m: any) => !_REMOVED_PROVIDERS.has(m.provider) && !hidden.has(`${m.provider}|${m.model}`) && !isBlacklistedModel(`${m.provider}|${m.model}`);
    const builtins = MODEL_CATALOG.filter(_keep);
    // "Hidden" is the removal of a built-in entry. A custom entry under the same key (the edited copy of a built-in) is the
    // replacement, not a second removal: it stays visible (codex 350).
    const _keepCustom = (m: any) => !_REMOVED_PROVIDERS.has(m.provider) && !isBlacklistedModel(`${m.provider}|${m.model}`);
    // Exclude custom models whose key duplicates a built-in (avoids duplicates after a
    // built-in is added then the same model is later promoted to the built-in catalog).
    const builtinKeys = new Set(builtins.map(m => `${m.provider}|${m.model}`));
    const customs = getCustomModels().filter((m: any) => _keepCustom(m) && !builtinKeys.has(`${m.provider}|${m.model}`));
    return [...builtins, ...customs];
}

// ── Priority model lists ───────────────────────────────────────────────────
// Each is an ordered array of "provider|model" strings.
// The first non-cooling entry is used; if all cool, wait for the shortest.

// Default priority list for new users, and for Settings → Model Priority → Defaults.
// Entries for providers without a key are skipped, so listing them costs nothing. (Kilo's free models
// needed no key until 2026-10; every one of them now answers only with a valid Kilo key.)
// Order: quality tiers, best first. Within a tier, one model's providers sit together so a
// rate limit on one moves to another provider's quota.
// OpenRouter appears only a few times: its free tier is ~50 requests/day per account.
// Inkling is not here: inkling:free is 404 on Kilo and 403 "agentic harnesses only" on
// OpenRouter (rechecked 2026-10-06); inkling-small:free is 403 "agentic harnesses only" too (2026-11-01).
// Space Bunny Alpha (stealth) was withdrawn on 2026-10-05 and is gone from every provider. Crouton Alpha (stealth, added 2026-11-05) was
// withdrawn on 2026-11-17 or 18 (404 on Kilo and Nous, not listed on OpenRouter): no stealth model is in the list now.
// Gemma 4 is not here: it is the utility model, and would share its quota.
const _DEFAULT_MAIN_MODELS = [
    // Ordered by the long-chat test (model ladder, bench/results/modelladder/convo-latest.md): share of microtasks solved, context held before a
    // quota stopped it, speed; one model's providers sit together, so a quota stop moves to the same model elsewhere.
    // 2026-12-03: Beam's free routes ended (Vercel and Kilo beam-free: 404; Vercel beam: priced, $0.125/$0.40 per M tokens). Vercel's beam-contributor is the
    // same Beam at $0, free under contributor terms (Reflection may use prompts and outputs to improve its models): 86.0% and 98.0% in two runs (the 86% run lost
    // the coding of its 50K-start conversation, 0 of 8, on a slow route; the rerun solved 10 of 10), 250K in all six conversations, 149-153 tok/s, no limit seen in 146M tokens.
    // It is third, behind DeepSeek: pooled 92.2% is level with DeepSeek's 92.3%, the routes that keep prompts private go first, and when TokenHarbor (429) and MoonMath (402)
    // are refused the request reaches it at once.
    // DeepSeek V4.1 Flash 92% on TokenHarbor and MoonMath (MoonMath's daily allowance held about 2M tokens); GLM 5.3 Flash 97% on NVIDIA (250K three times, 36 tok/s);
    // Step 5 90%; ERNIE 5.5 Flash Preview 89.8% on Kilo; Nemotron 3.5 Super VL 88% / 87% / 79% on NVIDIA / OpenRouter / Kilo; MiMo V2.6 Flash 82%.
    // Left the list: Crouton Alpha (withdrawn 2026-11-18), Ling 3.1 Flash (priced, 2026-11-05), MoonMath's GLM 5.3 Flash (403, 2026-11-23; glm-5.3 is accepted, not yet probed).
    // On 2026-12-03 and again on 12-05 TokenHarbor answered 429 (weekly allowance, back 8 Dec 04:23 UTC), MoonMath 402 (credits used up) and Nous Step 3.7 Flash 429 (at capacity): all three stay.
    // 2026-12-05: Flint 1.0 is gone (404 on OpenRouter, Vercel and Kilo). Catalog only, not here: Flint 1.1 (44.1%: it names the city where the country is asked; 21 tok/s), Solar Mini 4.5 (55.6%, Nous stops it
    // at 117K), Laguna XS 2.1 (53.5%; NVIDIA is its only route). Beam Contributor became free on Kilo (87.5%), so it follows ERNIE, the other Kilo route that holds long chats. Particle-1 (back on OpenRouter and
    // Kilo) is catalog only too: 83.3% on 30 tasks, one conversation per run, ended twice by an upstream 429 (110K, 196K), 44 tok/s. Mistral Large 4 on NVIDIA is catalog only: 87.9% on 33 tasks (one conversation, to 206K, ended by a 300 s read timeout) but
    // a median request of 32 s and a third of them over 100 s. Inkling 2 Small on NVIDIA is catalog only for the same reason: 88.9% on 27 tasks (one conversation, to 193K, ended by a 300 s read timeout), median request 37 s, 15 tok/s.
    // 2026-12-06: Tinsel Alpha (stealth, released 12-04; OpenRouter, Kilo, Vercel, Nous) is catalog only: 70.5% on Vercel (coding 19/46, knowledge 42/43), 250K in all three conversations, 30 tok/s; stealth models have gone without notice before.
    // 2026-12-12: Muse Ember 1.1 on Kilo (93.3%, 55 tok/s) joined after Step 5. Left out, measured: Vercel's Muse Ember route (68.4%), Ergo 1.0 (100% on 58 tasks but 10.5 tok/s, stopped at 164K), SubQ Savant 1.4 (25 tasks, a provider limit at 171K),
    // Kimi K3.1 Pro on NVIDIA (25 tasks, 7 tok/s, limit at 173K) and Nemotron 3.5 Bolt E4B (28%).
    // 2026-12-15: order unchanged (no new long-chat results). TokenHarbor (429 weekly allowance) and MoonMath (402) stay; every other entry answered a tool call. GLM 5.3 went free on Kilo and OpenRouter but answers 429 upstream, so it is not catalogued yet.
    // 2026-12-09: Vultr's two free models joined after the long-chat test (convo-20261208-225513 and convo-20261209-012108): Qwen 3.8 Flash Next 95.7% goes after GLM 5.3 Flash (97.1%) and ahead of Step 5 (90.1%); the Vultr DeepSeek
    // route (90.8%) sits with the other DeepSeek routes. Neither hit a quota in 100M tokens, so the window is unmeasured; Vultr's data terms were not found, so both stay below the routes known to keep prompts private.
    // 2026-12-07: ERNIE 5.5 Flash Preview is gone (Kilo 404, OpenRouter unlisted) and Nous Step 3.7 Flash is no longer free (404): both blacklisted and out of the list; Kilo's Beam Contributor is now its first route.
    // 2026-12-06: Nous Step 3.7 Flash moved from 8th to the end of the measured models (503 "currently unavailable" in four probes on 12-05 and 12-06; a quota stop at 107K on 15 tasks, where the three Nemotron
    // routes held 250K). The list now ends with one route for each remaining provider, for when everything above is refused or out of quota (a provider without a key is skipped): Google Gemini 3.5 Flash Lite,
    // Groq GPT-OSS 120B (8000 tokens a minute on the free tier, so short chats only) and Requesty Nemotron 3 Ultra (78.9% on 19 tasks, quota stop at 141K). All three probe OK 2026-12-06.
    // Not here: Nemotron 3 Ultra on Kilo and NVIDIA (69% and 81% at 28 tok/s), Requesty's other routes (Ling 74.5%, withdrawn), Dots 3 Note (garbled <dots_function_call> tool calls), stealth models
    // (withdrawn without notice), Ornith 1.5 (no longer free on Nous, 2026-11-05).
    'tokenharbor|deepseek-v4.1-flash:free',            // weekly quota
    'moonmath|deepseek-v4.1-flash',                    // daily Free-plan allowance (about 2M tokens)
    'vultr|deepseek-v4.1-flash-1017:free',             // same model; 90.8% (89 of 98), 250K in all three conversations, 51 tok/s, no quota stop in 57M tokens; free limit 30 requests a minute, 4 at once; data terms not found
    'vercel|reflection/beam-contributor',              // 501B MoE, 1M ctx; $0 but Reflection may train on prompts; Vercel needs a credit balance on the account (92% in two runs, 150 tok/s)
    'nvidia|z-ai/glm-5.3-flash',                      // NIM free credits; slow (36 tok/s)
    'vultr|qwen3.8-flash-next:free',                   // 95.7% (89 of 93), 250K in all three conversations, 106 tok/s, no quota stop in 46M tokens; same limits as the DeepSeek route; data terms not found
    'nvidia|stepfun-ai/step-5-preview',                // NIM free credits; slow (22 tok/s)
    'kilo|meta/muse-ember-1.1:free',                   // 93.3% (98 of 105), 250K in all three conversations, 55 tok/s, no quota stop in 35M tokens; Kilo free limit 200 requests an hour; data terms not checked
    'kilo|reflection/beam-contributor',                // same model as the Vercel route (Reflection may train on prompts); 87.5% (56 of 64), Kilo's free-model limit stopped one conversation at 186K, 92 tok/s
    'nvidia|nvidia/nemotron-3.5-super-vl-120b-a12b',   // 120B MoE, 1M ctx, images
    'openrouter|nvidia/nemotron-3.5-super-vl:free',    // same model; OpenRouter free: about 50 requests a day
    'kilo|nvidia/nemotron-3.5-super-vl:free',
    'tokenharbor|mimo-v2.6-flash:free',                // 1M ctx; same weekly quota as DeepSeek
    'google|gemini-3.5-flash-lite',                    // one entry per provider closes the list; free tier 30 requests a minute, 1500 a day; not measured at length
    'groq|openai/gpt-oss-120b',                        // free tier 8000 tokens a minute: short chats only; not measured at length
    'requesty|nvidia/nemotron-3-ultra-550b-a55b',      // $0 balance, about 2 requests in flight; 78.9% on 19 tasks, quota stop at 141K
];

export function getDefaultMainModelList(): string[] {
    return [..._DEFAULT_MAIN_MODELS];
}

/** True when the saved priority list is empty by the person's choice or by the retirement of everything in it (an empty array, or only withdrawn models): then there is
 *  no default to fall back to. A list whose entries are merely unknown to the catalog is not this case (codex R88). */
export function mainModelListIsEmptyByChoice(): boolean {
    const raw = ls(KEYS.MAIN_MODELS, '');
    if (!raw) return false;
    try { const a = JSON.parse(raw); return Array.isArray(a) && a.every((x: any) => typeof x === 'string' && isBlacklistedModel(x)); }
    catch { return false; }
}

export function getMainModelList() {
    const _validSpec = (spec: any) => {
        if (typeof spec !== 'string' || !spec.length) return false;
        if (spec.indexOf('|') < 0) return false;
        // Keep only specs that exist in the current catalog or user-defined custom models.
        // Custom models added via the catalog UI are in fg_custom_models → getAllModels().
        // A model the provider withdrew (FREE_MODEL_BLACKLIST) goes too, even where the catalog still lists it.
        if (isBlacklistedModel(spec)) return false;
        return getAllModels().some(m => `${m.provider}|${m.model}` === spec);
    };

    const raw = ls(KEYS.MAIN_MODELS, '');
    if (raw) {
        try {
            const a = JSON.parse(raw);
            if (Array.isArray(a)) {
                const valid = [...new Set(a.filter(_validSpec))];
                if (valid.length !== a.length && (valid.length > 0 || a.every((x: any) => typeof x === 'string' && isBlacklistedModel(x)))) {
                    // Prune stale entries (removed catalog models) and persist the clean list. A list that nothing valid is left of because its entries are
                    // merely unknown to the catalog is not rewritten to `[]`: that would read as a list the person emptied (mainModelListIsEmptyByChoice).
                    try { localStorage.setItem(KEYS.MAIN_MODELS, JSON.stringify(valid)); } catch {}
                }
                // Return even if empty — an empty list means the user cleared it intentionally.
                // Only fall through to defaults when the key was never stored at all (raw is falsy).
                return valid;
            }
        } catch {}
    }
    return getDefaultMainModelList();
}
function saveMainModelList(arr: any) {
    const deduped = [...new Set((arr || []).filter((x: any) => typeof x === 'string' && x.length > 0))];
    try { setPref(KEYS.MAIN_MODELS, JSON.stringify(deduped)); }
    catch (e) {
        // Quota exceeded — clear and retry
        localStorage.removeItem(KEYS.MAIN_MODELS);
        try { setPref(KEYS.MAIN_MODELS, JSON.stringify(deduped)); } catch {}
    }
}

// Settings → Model Priority → Defaults. Saved explicitly rather than removing the key: with no
// saved list, getMainModelList() migrates a legacy fg_provider setting instead.
function resetMainModelList() {
    saveMainModelList(getDefaultMainModelList());
    savePausedMainModels([]);
}

// Paused model lists — models kept in the table but excluded from active routing
export function getPausedMainModels(): string[] {
    try { const a = JSON.parse(ls(KEYS.PAUSED_MAIN, '[]')); return Array.isArray(a) ? a : []; } catch { return []; }
}
function savePausedMainModels(arr: any) {
    try { setPref(KEYS.PAUSED_MAIN, JSON.stringify(arr || [])); } catch {}
}

export function setMainModelPaused(spec: string, paused: boolean): void {
    const list = getPausedMainModels().filter(item => item !== spec);
    savePausedMainModels(paused ? [...list, spec] : list);
}

export function moveMainModels(specs: ReadonlySet<string>, direction: -1 | 1): void {
    const list: string[] = getMainModelList();
    const moving = list.filter(spec => specs.has(spec));
    const rest = list.filter(spec => !specs.has(spec));
    saveMainModelList(direction < 0 ? [...moving, ...rest] : [...rest, ...moving]);
}

export function removeMainModel(spec: string): void {
    saveMainModelList(getMainModelList().filter(item => item !== spec));
    setMainModelPaused(spec, false);
}

export function addMainModel(spec: string): void {
    saveMainModelList([...getMainModelList(), spec]);
    setMainModelPaused(spec, false);
}

export function addableMainModelSpecs(ranking: string[]): string[] {
    return getAllModels().map(model => `${model.provider}|${model.model}`)
        .filter(spec => !ranking.includes(spec) && modelChoiceUsable(spec))
        .sort((a, b) => a.localeCompare(b));
}

export function resetModelSelections(): void {
    resetMainModelList();
    saveWorkerModel('');
    saveUtilityModel('');
}

// ── CF Worker key cache ───────────────────────────────────────────────────────
// Maps env var name → true if the CF Worker will use its key (a "Worker key") for this client: all configured ones
// for a session with the Developer key, the guest providers' while its guest quota is on. `guestQuota` says the latter.
// Populated by loadCfWorkerKeys() on startup. Empty until then (safe default).
let _cfWorkerKeys: Record<string, boolean | number> = {};

// Maps provider → CF Worker env var name (matching PROVIDER_KEY_MAP / SEARCH_HEADER_MAP in worker.js)
const _CF_PROVIDER_ENV: Record<string, string> = {
    google:      'GEMINI_API_KEY',
    groq:        'GROQ_API_KEY',
    openrouter:  'OPENROUTER_API_KEY',
    nous:        'NOUS_API_KEY',
    tokenharbor: 'TOKENHARBOR_API_KEY',
    nvidia:      'NVIDIA_API_KEY',
    vercel:      'VERCEL_API_KEY',
    moonmath:    'MOONMATH_API_KEY',
    requesty:    'REQUESTY_API_KEY',
    numes:       'NUMES_API_KEY',
    vultr:       'VULTR_API_KEY',
    kilo:        'KILO_API_KEY',
    tavily:      'TAVILY_API_KEY',
    brave:       'BRAVE_API_KEY',
};

// Query the CF Worker /keys endpoint and cache which provider keys it has.
// Called once on startup when a CF Worker URL is configured.
let _cfKeysDiag: Record<string, any> = { loaded: false };
// What the last /keys lookup saw, for exported chat logs (never includes the Developer key itself).
export function getCfKeysDiagnostics(): Record<string, any> { return { ..._cfKeysDiag }; }

// The guest quota's models count as having a key whenever the Worker offers it (at Routed), except while this network
// has used up the day's guest quota.
export function guestQuotaPausedUntil(): number {
    try { const t = Number(localStorage.getItem(KEYS.GUEST_PAUSED_UNTIL) || 0); return t > Date.now() ? t : 0; } catch { return 0; }
}
export function pauseGuestQuota(until: number): void { try { localStorage.setItem(KEYS.GUEST_PAUSED_UNTIL, String(until)); } catch {} }
let _cfKeysLoadedAt = 0;
let _cfKeysAttemptedAt = 0;
// Whose answer _cfWorkerKeys holds (the Worker and the Developer key it was asked with), and the newest lookup: a reply is installed only
// while it is still the current question, and another Worker's or a local proxy's settings never keep one's access (codex DR-12).
let _cfKeysFor = '', _cfKeysGen = 0;
function _cfKeysRerender(): void {
    const w = window as any;
    w.renderMainModelList?.(); w.renderModelCatalogTable?.(); w.renderWorkerModelSelector?.(); w.renderUtilityModelSelector?.();
    w.renderMediaModelSelectors?.(); w.renderGuestAccess?.();
}
/** When the last /keys lookup finished (ms), for refreshing it now and then: the guest quota can be switched at any time. */
export function cfWorkerKeysLoadedAt(): number { return _cfKeysLoadedAt; }
/** When the last lookup ended, whether it worked or not: the throttle of the guest-quota refresh reads this. */
export function cfWorkerKeysAttemptedAt(): number { return Math.max(_cfKeysAttemptedAt, _cfKeysLoadedAt); }

let _cfKeysLatest: Promise<void> = Promise.resolve();
/** The newest /keys lookup, however many started meanwhile: an older one that was superseded returns early with nothing known (review of 9431df2). */
export async function cfWorkerKeysSettled(): Promise<void> { let p: Promise<void>; do { p = _cfKeysLatest; await p.catch(() => {}); } while (p !== _cfKeysLatest); }
export function loadCfWorkerKeys(): Promise<void> { const p = _loadCfWorkerKeys(); _cfKeysLatest = p; return p; }
async function _loadCfWorkerKeys(): Promise<void> {
    const proxy = typeof getLocalApiProxy === 'function' ? getLocalApiProxy() : '';
    let passSet = false;
    try { passSet = !!getDevKey(); } catch {}
    _cfKeysDiag = { loaded: false, proxy, passSet, at: new Date().toISOString() };
    const gen = ++_cfKeysGen;
    let worker = !!proxy;
    // Skip for same-origin proxy (local dev server — keys come from .env, not CF Worker)
    try { if (proxy && new URL(proxy).hostname === window.location.hostname) { _cfKeysDiag.skipped = 'same-origin proxy'; worker = false; } } catch { worker = false; }
    let who = '';
    try { who = `${proxy}\u0000${getDevKey() || ''}`; } catch { who = proxy; }
    // No Worker at this privacy level, or another one: the keys held are not usable. The same Worker keeps its last answer through a failed lookup.
    if (!worker || who !== _cfKeysFor) {
        const had = Object.keys(_cfWorkerKeys).length > 0;
        _cfWorkerKeys = {}; _cfKeysFor = worker ? who : '';
        if (had || !proxy) _cfKeysRerender();
    }
    if (!worker) { _cfKeysRerender(); return; }
    try {
        const resp = await fetch(`${proxy}/keys`, { signal: AbortSignal.timeout(5_000) });
        if (gen !== _cfKeysGen) return;   // a newer lookup has been started: this answer is not the current one
        _cfKeysDiag.status = resp.status;
        if (resp.ok) {
            const data = await resp.json();
            if (gen !== _cfKeysGen) return;
            if (data && typeof data === 'object') {
                // Guest-quota keys (the reply has guestQuota: true, so every true key in it is one) are withheld while paused for the day.
                if (data.guestQuota && guestQuotaPausedUntil())
                    for (const k of Object.keys(data)) if (k !== 'guestQuota' && k !== 'guestMode' && typeof data[k] === 'boolean') data[k] = false;
                _cfWorkerKeys = data;
                _cfKeysLoadedAt = Date.now();
                _cfKeysDiag.loaded = true;
                _cfKeysDiag.guestKnown = typeof data.guestMode === 'boolean';   // a proxy that answers without the field says nothing about guest access (review of 9431df2)
                _cfKeysDiag.keys = Object.keys(data).filter(k => data[k]);
            }
        }
    } catch (e: any) { if (gen === _cfKeysGen) _cfKeysDiag.error = String(e?.message || e); }
    finally { if (gen === _cfKeysGen) { _cfKeysAttemptedAt = Date.now(); _cfKeysRerender(); } }   // update the status even when the lookup failed; the attempt is stamped too, so a failing Worker is not asked again at every refusal
}

// True while the Worker's guest quota is on for this visitor (cf-worker/worker.js "Guest quota"); the guest-provider
// models then count as having a key.
export function guestQuotaOn(): boolean { return !!_cfWorkerKeys['guestQuota']; }
/** The Worker's guest-quota setting (FG_GUEST_QUOTA), as its last /keys reply said; false when no Worker was asked. */
export function guestModeOn(): boolean { return !!_cfWorkerKeys['guestMode']; }
/** Guest model calls a network may make per UTC day, as the Worker reported it (0 when unknown). */
export function guestQuotaDaily(): number { return Number((_cfWorkerKeys as any)['guestDaily']) || 0; }

// Returns true if the CF Worker has a Tavily API key this session may use.
export function hasCfTavilyKey(): boolean { return !!_cfWorkerKeys['TAVILY_API_KEY']; }
// Returns true if the CF Worker has a Brave Search API key this session may use.
export function hasCfBraveKey():  boolean { return !!_cfWorkerKeys['BRAVE_API_KEY'];  }

// True for a catalog or custom entry that works without any key. Kilo entries are never such: Kilo stopped serving
// keyless requests in 2026-10, but custom Kilo entries saved by an earlier model-update check still carry noKey:true.
export function entryNeedsNoKey(m: any): boolean {
    return !!m?.noKey && m.provider !== 'kilo';
}

// Returns true when the user has a key configured for the given provider|model spec
// (or when the model works without a key). Mirrors _modelHasKey() in settings-ui.ts.
export function specHasKey(spec: string): boolean {
    const bar   = spec.indexOf('|');
    if (bar < 0) return true;
    const provider = spec.slice(0, bar);
    const model    = spec.slice(bar + 1);
    const entry    = getAllModels().find(m => m.provider === provider && m.model === model) as any;
    if (entryNeedsNoKey(entry)) return true;
    if (entry?.key)   return true;
    if (provider === 'custom' || provider === 'vllm') return true;
    const _k = (fn: any) => typeof fn === 'function' && !!fn();
    if (provider === 'google')      return _k(getGeminiKey)    || !!_cfWorkerKeys[_CF_PROVIDER_ENV.google];
    if (provider === 'groq')        return _k(getGroqKey)      || !!_cfWorkerKeys[_CF_PROVIDER_ENV.groq];
    // As a guest the Worker answers an OpenRouter model whose name does not end in :free (or openrouter/free) with 403, so the shared key is no key for it (guest-access review of f50e93c).
    if (provider === 'openrouter')  return _k(getOpenRouterKey)|| (!!_cfWorkerKeys[_CF_PROVIDER_ENV.openrouter] && (!guestQuotaOn() || model.endsWith(':free') || model === 'openrouter/free'));
    if (provider === 'nvidia')      return _k(getNvidiaKey)    || !!_cfWorkerKeys[_CF_PROVIDER_ENV.nvidia];
    if (provider === 'nous')        return _k(getNousKey)      || !!_cfWorkerKeys[_CF_PROVIDER_ENV.nous];
    if (provider === 'tokenharbor') return _k(getTokenHarborKey) || !!_cfWorkerKeys[_CF_PROVIDER_ENV.tokenharbor];
    if (provider === 'kilo')        return _k(getKiloKey)      || !!_cfWorkerKeys[_CF_PROVIDER_ENV.kilo];
    if (provider === 'vercel')      return _k(getVercelKey)    || !!_cfWorkerKeys[_CF_PROVIDER_ENV.vercel];
    if (provider === 'moonmath')    return _k(getMoonmathKey)  || !!_cfWorkerKeys[_CF_PROVIDER_ENV.moonmath];
    if (provider === 'requesty')    return _k(getRequestyKey)  || !!_cfWorkerKeys[_CF_PROVIDER_ENV.requesty];
    if (provider === 'numes')       return _k(getNumesKey)     || !!_cfWorkerKeys[_CF_PROVIDER_ENV.numes];
    if (provider === 'vultr')       return _k(getVultrKey)     || !!_cfWorkerKeys[_CF_PROVIDER_ENV.vultr];
    if (provider === 'openai')      return _k(getOAIKey);
    return true; // unknown provider — don't filter
}

// Active lists — full list minus paused models and models with no configured key
export function getActiveMainModelList() {
    const paused = new Set(getPausedMainModels());
    return getMainModelList().filter(k => !paused.has(k) && specHasKey(k) && !specBlockedByPrivacy(k));
}

// True when Settings → Privacy rules the model out: every cloud model at the Local level, and at the
// Provider-only level the providers that a browser cannot call without the Worker (NVIDIA, Kilo) on a static host.
export function specBlockedByPrivacy(spec: string): boolean {
    const level = getPrivacyLevel();
    if (level === 'routed') return false;
    const bar = spec.indexOf('|');
    if (bar < 0) return false;
    const provider = spec.slice(0, bar);
    const entry = getAllModels().find(m => m.provider === provider && m.model === spec.slice(bar + 1)) as any;
    let staticHost = false;
    try { staticHost = !(window as any)._fgHeadless && isStaticHost(window.location.hostname); } catch {}
    return providerBlockedByPrivacy(provider, level, { staticHost, url: entry?.url });
}

// Returns the first active model spec that supports every required media type.
// requiredMedia: array of strings e.g. ['image'], ['audio'], ['image','audio']
// Returns 'provider|model' string or null.
// Providers whose request can carry audio and video: Google natively, and the OpenAI-style `input_audio` / `video_url` parts for these. A catalog entry that lists
// audio or video for another provider (NVIDIA NIM, Groq, Nous) would be chosen for a turn and then receive a text note instead of the file (opencode §22).
export const AV_CAPABLE_PROVIDERS: ReadonlySet<string> = new Set(['google', 'openrouter', 'custom', 'vllm', 'openai']);
const _coversMedia = (entry: any, required: string[]): boolean => required.every(t =>
    (entry.media || ['text']).includes(t) && ((t !== 'audio' && t !== 'video') || AV_CAPABLE_PROVIDERS.has(entry.provider)));

function getMediaCapableSpec(requiredMedia: any) {
    if (!requiredMedia.length) return null;
    // Prefer explicitly configured media model if it covers all required types
    // Each media type has its own override. The one for the media being sent comes first: they used to be tried in a fixed order, image first, so an
    // image model that also takes audio and video shadowed the audio and video models chosen for those (codex R44-001).
    const _byType: Array<[string, string]> = [['image', ls('fg_image_model', '')], ['audio', ls('fg_audio_model', '')], ['video', ls('fg_video_model', '')]];
    const _configured = [
        ..._byType.filter(([t]) => requiredMedia.includes(t)),
        ..._byType.filter(([t]) => !requiredMedia.includes(t)),
    ].map(([, spec]) => spec).filter(Boolean);
    const all = getAllModels();
    for (const spec of _configured) {
        const bar   = spec.indexOf('|');
        if (bar < 0) continue;
        // A saved override the privacy level rules out is skipped, as the main list skips it: it was chosen, routed, then refused by the
        // fetch guard when sent (codex R245; the guard did stop it, so nothing left the machine).
        if (specBlockedByPrivacy(spec)) continue;
        // Nor does one without a key now (guest access switched off, a key removed): a keyed model that covers the media is used instead of opening the key prompt.
        if (!specHasKey(spec)) continue;
        const entry = all.find(m => m.provider === spec.slice(0, bar) && m.model === spec.slice(bar + 1));
        if (!entry) continue;
        if (_coversMedia(entry, requiredMedia)) return spec;
    }
    // Fall back to active main models that cover all required types.
    // Prefer free-tier models (have rpm/rpd limits or :free suffix) over paid ones.
    const _isFree = (spec: any, entry: any) => entry.rpm != null || entry.rpd != null || spec.includes(':free');
    const _capable = getActiveMainModelList().filter(spec => {
        const bar = spec.indexOf('|');
        if (bar < 0) return false;
        const entry = all.find(m => m.provider === spec.slice(0, bar) && m.model === spec.slice(bar + 1));
        return entry && _coversMedia(entry, requiredMedia);
    });
    const _free = _capable.find(spec => {
        const bar = spec.indexOf('|');
        const entry = all.find(m => m.provider === spec.slice(0, bar) && m.model === spec.slice(bar + 1));
        return _isFree(spec, entry);
    });
    if (_free ?? _capable[0]) return _free ?? _capable[0];
    // No active model covers the needed media — fall back to the first catalog model that does.
    // Gemini 3.5 Flash is the only confirmed free audio model; this ensures audio routing works
    // even when it is not in the user's active rotation.
    // Not for someone running their own server: their attachment would go to a hosted provider they never
    // set up (found with a local vLLM profile: an image went to Gemini, hung for 30 s, and left the user's
    // own model out of the turn). They get the "no image model" chip and a text-only turn instead.
    if (getProvider() === 'custom' || getProvider() === 'vllm') return null;   // both are "their own server" (the second fell through to a hosted model: codex R45-001)
    // One the person can call goes first (a key, and a privacy level that allows it): the first of the catalog was a Google model with no key
    // while a keyed OpenRouter one covered the media, and the Send opened the key prompt instead (codex A14). With none to call, the first still is
    // the answer, so the prompt can say which key is missing.
    const _covering = all.filter(m => _coversMedia(m, requiredMedia)).map(m => `${m.provider}|${m.model}`);
    return _covering.find(spec => specHasKey(spec) && !specBlockedByPrivacy(spec)) ?? _covering[0] ?? null;
}

// Configured media-specific model overrides (single model per media type, empty = auto)
function getImageModel() { return ls(KEYS.IMAGE_MODEL, ''); }
function getAudioModel() { return ls(KEYS.AUDIO_MODEL, ''); }
function getVideoModel() { return ls(KEYS.VIDEO_MODEL, ''); }
function saveImageModel(v: any) { localStorage.setItem(KEYS.IMAGE_MODEL, v || ''); }
function saveAudioModel(v: any) { localStorage.setItem(KEYS.AUDIO_MODEL, v || ''); }
function saveVideoModel(v: any) { localStorage.setItem(KEYS.VIDEO_MODEL, v || ''); }
// Utility model — single model used for title generation, prompt suggestions, and tool classification.
// '' (empty / default) = fall through to priority list.
// Worker model — used for all worker subagent (runWorkerTurn) calls.
// ''                  = next in model priority (default rotation, same as main chat)
// 'priority'          = always force the #1 model in the priority list
// 'provider|model'    = always use that specific model
function getWorkerModel() { return ls(KEYS.WORKER_MODEL, ''); }
function saveWorkerModel(v: any) { localStorage.setItem(KEYS.WORKER_MODEL, v ?? ''); }

// 'none'              = all utility LLM calls are disabled (no title gen, no suggestions).
// 'provider|model'    = use that specific model.
function getUtilityModel() {
    const saved = ls(KEYS.UTILITY_MODEL, '');
    // A saved choice the provider has since withdrawn is no choice (the catalog and the main list drop it too): fall through to the default.
    if (saved && (saved === 'none' || !isBlacklistedModel(saved))) return saved;
    // Not chosen by the user. When the main model is a custom endpoint (a local vLLM / Ollama), keep
    // utility calls on it: the hosted default would send file names and prompts to a provider the user
    // chose not to use, and fail without a key for it.
    // Below the Routed privacy level the same holds for any provider: Provider-only means the providers the
    // user chose, so the chat title and prompt suggestions use the first usable main model, not Google.
    try {
        const first = getActiveMainModelList()[0];
        // A local endpoint is `custom|` or `vllm|` (the request path treats both alike): utility calls stay on it.
        if (typeof first === 'string' && (first.startsWith('custom|') || first.startsWith('vllm|') || getPrivacyLevel() !== 'routed')) return first;
    } catch {}
    return 'google|gemma-4-26b-a4b-it';
}
function saveUtilityModel(v: any) { localStorage.setItem(KEYS.UTILITY_MODEL, v ?? ''); }
function isUtilityDisabled() { return getUtilityModel() === 'none'; }

/** The text models the Worker and Utility Model selections list, in their order (by provider|model). */
export function textModelChoices(): string[] {
    return getAllModels().filter(m => !m.media || m.media.includes('text'))
        .map(m => `${m.provider}|${m.model}`).sort((a, b) => a.localeCompare(b));
}
/** True when a selected model can be called now: a key of the user's own, a Worker key (Developer key or guest quota)
 *  or none needed, and not ruled out by Settings → Privacy. */
export function modelChoiceUsable(spec: string): boolean {
    return specHasKey(spec) && !specBlockedByPrivacy(spec);
}
/** A Worker or Utility Model choice as it applies now: a selected model that cannot be called (no key) gives way to the
 *  next one in the selection's list that can, wrapping around, or to "Default" when none can. The saved choice is kept,
 *  so it comes back once its key is there (Worker keys arrive after startup). Fixed choices ('', 'priority', 'none')
 *  pass through. */
export function usableModelChoice(saved: string): string {
    if (!saved || !saved.includes('|') || modelChoiceUsable(saved)) return saved;
    const list = textModelChoices();
    const from = list.indexOf(saved);
    for (let i = 1; i <= list.length; i++) {
        const spec = list[(Math.max(from, -1) + i) % list.length];
        if (spec !== saved && modelChoiceUsable(spec) && !isBlacklistedModel(spec)) return spec;
    }
    return '';
}
function getEffectiveWorkerModel() { return usableModelChoice(getWorkerModel()); }
// Only a model the user picked gives way here; the built-in default (Gemma at Routed) without a key already falls back to
// the priority list in utilityEndpoint.
function getEffectiveUtilityModel() {
    const chosen = getUtilityModel();
    return chosen === ls(KEYS.UTILITY_MODEL, '') ? usableModelChoice(chosen) : chosen;
}

// Returns all catalog models supporting a given media type
function getAllModelsForMedia(mediaType: any) {
    return getAllModels().filter(m => (m.media || ['text']).includes(mediaType));
}

function getActiveModel() {
    const list = getActiveMainModelList();
    if (list.length) { const i = list[0].indexOf('|'); return i >= 0 ? list[0].slice(i + 1) : list[0]; }
    return ls('fg_openai_model', 'gpt-4o-mini');
}

// (A WeakMap cache keyed by the array was removed: every caller passes a fresh array, it hit 5 times in 1,392 lookups, exploration F05.)
// An image carried as a data: URI is counted as about 1,000 tokens, what a provider charges for one, not by its base64 length (a 1 MB picture was ~333,000 tokens and
// started a compaction at once; harness review 3.3).
const _IMAGE_TOKENS_CHARS = 4000;
export function estimateTokens(obj: any) {
    const json = JSON.stringify(obj, function (this: any, k, v) {
        if (typeof v !== 'string' || v.length <= _IMAGE_TOKENS_CHARS) return v;
        // a data: URI, or an audio part's raw base64 (`input_audio: { data, format }`)
        return /^data:(?:image|video|audio)\/[\w.+-]+;base64,/i.test(v) || (k === 'data' && typeof this?.format === 'string' && /^[A-Za-z0-9+/]{64}/.test(v)) ? 'x'.repeat(_IMAGE_TOKENS_CHARS) : v;
    });
    // About 4 characters a token for Latin text; CJK, other scripts and emoji are about one token per UTF-16 unit (measured with tiktoken in the R41c wave: 4x and 5x under with a flat chars / 4,
    // so compaction came that much late and the output clamp overshot the window).
    const text = json ?? '';   // undefined has no JSON text
    let wide = 0;
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x24f) wide++;
    return Math.ceil((text.length - wide) / 4) + wide;
}

export function getContextThreshold() {
    const m = getActiveModel();
    const p = getProvider();
    const entry = getAllModels().find(x => x.provider === p && x.model === m);
    // A custom model saved without a context size has no contextK: fall through to the endpoint's setting.
    if (entry && entry.contextK > 0) return entry.contextK * 1000;
    // For custom provider, use configured max input tokens
    if (p === 'custom') return getOAIContextTokens();
    // Fallback by provider
    if (p === 'google')      return 800_000;
    if (p === 'openrouter')  return 100_000;
    if (p === 'nvidia')      return 100_000;
    if (/gpt-4|o1|o3|o4/.test(m)) return 100_000;
    return 128_000; // local/custom models: assume 128K
}

// Honor discovered models and edited capabilities as well as built-in catalog entries.
export function modelSupportsThinking(provider: string, model: string): boolean {
    return getAllModels().some(m => m.provider === provider && m.model === model && m.thinking);
}

// Returns true only when the active model has an entry in MODEL_CATALOG with a known context size.
export function isContextSizeKnown() {
    const m = getActiveModel();
    const p = getProvider();
    return getAllModels().some(x => x.provider === p && x.model === m);
}

function updateModelLabel() {
    if (typeof updateActiveModelDisplay === 'function') updateActiveModelDisplay();
}
function _kFmt(n: number): string {
    if (n >= 10000) return `${Math.round(n / 1000)}k`;
    if (n >= 1000)  return `${(n / 1000).toFixed(1)}k`;
    return String(n);
}
// No-arg accessor for TUI status bar — returns live estimate of current history
// token usage and the configured context limit without exposing the chat history directly.
// Tool schemas are sent as a separate `tools` param in callOAI and are not part of
// the chat history, so we add their estimate explicitly via the window-bridged buildOAITools.
export function getContextUsage(): { used: number; limit: number } {
    const histTokens  = estimateTokens(getChatHistory());
    const toolSchemas = typeof buildOAITools === 'function'
        ? buildOAITools() : [];
    const toolTokens  = toolSchemas.length ? estimateTokens(toolSchemas) : 0;
    return { used: histTokens + toolTokens, limit: getContextThreshold() };
}
function updateTokenLabel() {
    const toolSchemas = typeof buildOAITools === 'function'
        ? buildOAITools() : [];
    const toolTokens  = toolSchemas.length ? estimateTokens(toolSchemas) : 0;
    const t         = estimateTokens(getChatHistory()) + toolTokens;
    const threshold = getContextThreshold();
    const pct       = threshold > 0 ? t / threshold : 0;
    // Show "4.2k / 128k"; hide below 100 tokens (empty chat)
    const text      = t > 100 ? `${_kFmt(t)} / ${_kFmt(threshold)}` : '';
    // token-warn at ≥70 %; token-danger at ≥90 %
    const cls = pct >= 0.9 ? 'token-danger' : pct >= 0.7 ? 'token-warn' : '';
    for (const id of ['agent-token-label', 'runner-token-label']) {
        const el = document.getElementById(id);
        if (!el) continue;
        el.textContent = text;
        el.className   = cls;
    }
}

// ── Pyodide ────────────────────────────────────────────────────────────────
function updatePyodideStatusEl(text: any) {
    const el = document.getElementById('pyodide-status');
    if (el) el.textContent = text;
}
// Loading Pyodide from the CDN takes seconds to a minute; a worker that says neither "ready" nor "error" by then is not going to (codex R196).
const PYODIDE_START_MS = 180_000;
// Ends the worker and settles every run still waiting on it. A crash after "ready" left those runs pending for ever (codex R195): the
// startup promise they had awaited was long fulfilled, and nothing else answered them.
function _endPyodideWorker(status: string, label: string, message: string) {
    pyodideStatus = status;
    updatePyodideStatusEl(label);
    const w = pyodideWorker; pyodideWorker = null;
    try { w?.terminate(); } catch {}
    for (const id of Object.keys(pyodideCallbacks)) {
        const cb = pyodideCallbacks[id]; delete pyodideCallbacks[id];
        try { cb({ stdout: '', stderr: message, exit_code: 1 }); } catch {}
    }
}
function startPyodide() {
    if (pyodideWorker) return pyodideReadyPromise;
    pyodideStatus = 'loading';
    updatePyodideStatusEl('Loading…');
    localStorage.setItem(KEYS.PYODIDE_AUTOLOAD, '1');
    let resolve: any, reject: any;
    pyodideReadyPromise = new Promise((res, rej) => { resolve = res; reject = rej; });
    pyodideReadyPromise.catch(() => {});   // a failed start is reported to the runs that wait on it, and in the status
    // The worker runs inside the exec sandbox frame (opaque origin), not in the page's origin:
    // Python code can't reach the app's storage or the dev server. See exec-sandbox-host.ts.
    const worker = pyodideWorker = createSandboxedPyodideWorker();
    const startTimer = setTimeout(() => {
        if (pyodideWorker !== worker || pyodideStatus !== 'loading') return;
        reject(new Error(`Pyodide did not start within ${PYODIDE_START_MS / 1000} s`));
        _endPyodideWorker('error', 'Failed to load (timed out)', `Pyodide did not start within ${PYODIDE_START_MS / 1000} s`);
    }, PYODIDE_START_MS);
    worker.onmessage = ({ data }) => {
        if (pyodideWorker !== worker) return;   // a worker that was ended
        if (data.type === 'ready') {
            clearTimeout(startTimer);
            pyodideStatus = 'ready';
            updatePyodideStatusEl('Ready ✓');
            resolve();
        } else if (data.type === 'error') {
            clearTimeout(startTimer);
            reject(new Error(data.message));
            _endPyodideWorker('error', 'Failed to load', `Pyodide failed: ${data.message}`);
        } else if (data.type === 'result') {
            const cb = pyodideCallbacks[data.id];
            if (cb) { cb(data); delete pyodideCallbacks[data.id]; }
        }
    };
    worker.onerror = (e) => {
        if (pyodideWorker !== worker) return;
        clearTimeout(startTimer);
        if (e?.reset) {   // the sandbox frame was restarted (a JS run timed out, the privacy level changed): Python starts again in the new one
            reject(new Error('Pyodide worker was reset'));
            _endPyodideWorker('idle', 'Restarting…', `The Python worker was restarted because ${e.message || 'the code sandbox was reset'}`);
            try { startPyodide(); } catch {}
            return;
        }
        reject(new Error('Pyodide worker failed'));
        _endPyodideWorker('error', 'Worker error', `Pyodide worker failed${e?.message ? `: ${e.message}` : ''}`);
    };
    return pyodideReadyPromise;
}
// Starts Pyodide when "Auto-load on startup" is on (the default), it is not loaded yet, and this is
// a WebUI session.
function autoloadPyodideIfEnabled() {
    if (pyodideStatus !== 'idle' || (window as any)._fgHeadless) return;
    if (localStorage.getItem(KEYS.PYODIDE_AUTOLOAD) === '0') return;
    try { startPyodide(); } catch (e) { console.warn('[pyodide] failed to start:', e); }
}
async function runWithPyodide(code: any, { filepath, signal, timeoutMs = PYODIDE_RUN_TIMEOUT_MS }: { filepath?: string; signal?: AbortSignal; timeoutMs?: number } = {}) {
    if (pyodideStatus === 'error') await startPyodide().catch(() => {});   // one more try after a failed start (the worker was torn down)
    if (pyodideStatus === 'loading') await pyodideReadyPromise.catch(() => {});
    if (pyodideStatus !== 'ready') throw new Error('Pyodide not loaded: use another language, or check the Pyodide status in Settings and retry');
    const wsFiles = await listWorkspaceFiles();
    const sentSnap = snapshotWorkspace(wsFiles);
    // Too large to copy into the run: the run cannot see them, so it may not replace them.
    const omitted = new Set<string>(wsFiles.filter((f: any) => typeof f.content === 'string' && f.content.length > EXEC_FILE_MAX_CHARS).map((f: any) => f.name));
    const files   = Object.fromEntries(
        wsFiles
            .filter((f: any) => typeof f.content === 'string' && f.content.length <= EXEC_FILE_MAX_CHARS)
            // Binary IDB files (encoding='base64') are tagged so the worker writes binary bytes,
            // not the raw base64 string, into Pyodide's IDBFS.
            .map((f: any) => [f.name, encodeInputFile(f)])
    );
    // Include FSA local-folder files so Python can read and write them at local/ paths, and so the stale-write guard knows what the run saw.
    // Skip large dirs (logs) to keep startup time reasonable.
    try { await addLiveFolderInput({ list: agentListFiles, read: agentReadFile, maxChars: EXEC_FILE_MAX_CHARS, put: (n, c) => { files[n] = c; }, snap: sentSnap, omitted, skip: /^local\/logs\// }); } catch {}
    noteCredentialInputs(files);   // what the run reads from a credential file it cannot send out unnamed (review of 0c7051f)
    const id = ++pyodideMsgId;
    return new Promise(resolve => {
        pyodideCallbacks[id] = async (data: any) => {
            const imageNames = [];
            const writeErrors: string[] = [];
            if (data.changedFiles && Object.keys(data.changedFiles).length) {
                const changedMeanwhile = await staleGuard(sentSnap, omitted, withLiveFiles(listWorkspaceFiles, agentReadFile, Object.keys(data.changedFiles)));
                for (const [name, content] of Object.entries(data.changedFiles as Record<string, string | null>)) {
                    if (changedMeanwhile(name)) { writeErrors.push(`${name}: ${content === null ? 'not deleted' : 'not written'}, the file changed while the code ran; kept the newer version`); continue; }
                    if (content === null) {
                        await agentDeleteFile(name, { epoch: snapshotEpoch(sentSnap) }).catch((e: any) => writeErrors.push(`delete ${name}: ${(e as any).message ?? e}`));
                        continue;
                    }
                    if (omitted.has(name)) { writeErrors.push(omittedFileWriteMessage(name)); continue; }
                    // Text as is; binary (xlsx, pdf, zip, Latin-1 text …) and images as base64.
                    const { data: fileData, encoding, imageMime } = decodeOutputFile(content);
                    try {
                        // agentWriteFile routes local/ paths to FSA, bare names to IDB
                        await agentWriteFile(name, fileData, encoding, { epoch: snapshotEpoch(sentSnap) });
                    } catch (e) {
                        writeErrors.push(`write ${name}: ${(e as any).message ?? e}`);
                        continue;
                    }
                    if (imageMime) {
                        // Shown inline in the chat
                        rememberImage(name, `data:${imageMime};base64,${fileData}`);
                        imageNames.push(name);
                    } else if (/\.svg$/i.test(name) && !encoding && fileData.includes('<svg')) {
                        // SVG files are text but need special inline rendering in the chat
                        rememberImage(name, { type: 'svg', content: fileData });
                        imageNames.push(name);
                    }
                }
                renderFileList?.();
            }
            let { stdout, stderr, exit_code } = data;
            if (imageNames.length)
                stdout = (stdout && !stdout.endsWith('\n') ? stdout + '\n' : stdout) + imageNames.map(n => `[IMAGE:${n}]`).join('\n');
            if (writeErrors.length)
                stderr = (stderr ? stderr + '\n' : '') + writeErrors.map(e => `[workspace-write-error] ${e}`).join('\n');
            resolve({
                stdout, stderr, exit_code,
                // Only present when Python produced image output — tells the agent to embed it.
                ...(imageNames.length ? { image_note: 'Copy the [IMAGE:…] lines from stdout into your reply to display each image inline.' } : {}),
            });
        };
        // Stop Now, or the run's time limit: Python cannot be interrupted inside the worker, so the worker ends (with every run on it) and
        // a fresh one starts. Its callback is gone first, so the ended code's file changes are never applied when it finishes late
        // (codex R194). Without the limit, an endless loop waited until someone pressed Stop: an unattended Autopilot run, forever.
        if (signal?.aborted) { delete pyodideCallbacks[id]; resolve({ stdout: '', stderr: 'Stopped before the Python run started', exit_code: 130 }); return; }
        const end = (why: string, stderr: string, exit_code: number) => {
            if (!pyodideCallbacks[id]) return;
            delete pyodideCallbacks[id];
            _endPyodideWorker('idle', 'Restarting…', `The Python worker was restarted because ${why}`);
            resolve({ stdout: '', stderr, exit_code });
            try { startPyodide(); } catch {}
        };
        const onAbort = () => end('another run was stopped', 'Stopped: the Python run was ended and its file changes were not applied', 130);
        const timer = setTimeout(() => end('another run reached its time limit',
            `Timed out: the Python run was still going after ${Math.round(timeoutMs / 1000)} s, so it was ended and its file changes were not applied. Look for a loop that never ends or a step that waits forever; split long work into shorter runs.`, 124), timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        const settle = pyodideCallbacks[id];
        pyodideCallbacks[id] = (data: any) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); return settle(data); };
        // The worker can be gone since the awaits above (a privacy change reset the sandbox): say so, not "Cannot read properties of null".
        if (!pyodideWorker) { delete pyodideCallbacks[id]; clearTimeout(timer); signal?.removeEventListener('abort', onAbort); resolve({ stdout: '', stderr: 'The Python worker was restarted before this run started: run it again', exit_code: 1 }); return; }
        pyodideWorker.postMessage({ type: 'run', id, code, files, filepath });
    });
}
// ── WASM browser bash ─────────────────────────────────────────────────────
// The shell runs inside the exec sandbox frame (exec-sandbox-host.ts): its node / js-eval / python
// commands execute agent code, which must not run with the page's privileges. /workspace writes
// reach the FreeGent workspace as they happen, through the frame's workspace channel.
const WASM_TIMEOUT_MS = EXEC_TIMEOUT_MS;   // the 120 s the tool description promises; a longer step asks for it with timeout_s (a 10 min default held a Firefox Autopilot run twice, kanbanflow 2026-11-08)
const PYODIDE_RUN_TIMEOUT_MS = WASM_TIMEOUT_MS;   // the browser's Python runs are limited like its shell
async function runWithWasm(code: string, onProgress?: (message: string) => void, timeoutMs: number = WASM_TIMEOUT_MS, scope?: string): Promise<{ stdout: string; stderr: string; exit_code: number }> {
    if (!browserBashAvailable()) throw new Error('Browser bash is unavailable: use JavaScript or configure a local execution server');
    try {
        const r = await sandboxCall('bash', { code, ...(scope ? { scope } : {}) }, timeoutMs, onProgress, typeof activeAbortController !== 'undefined' ? activeAbortController?.signal : undefined);
        _bashEverRan = true;
        return r;
    } catch (e: any) {
        // A command's own failure comes back as an exit code; a throw here means the runtime itself failed.
        // Only latch when bash has never worked and the cause is not a cancel or timeout.
        if (!_bashEverRan && e?.name !== 'AbortError' && !/timed out/i.test(String(e?.message))) {
            _bashBroken = String(e?.message ?? e);
            throw new Error(`Browser bash cannot run on this browser (${_bashBroken}). It is switched off for this session — do not retry it; use language "javascript" instead (Node-style fs/path over the same /workspace files).`);
        }
        throw e;
    }
}

// ── Shared utilities ──────────────────────────────────────────────────────
// Front matter parsing lives in frontmatter.ts (imported above; still on window for the classic scripts).

// ── Window bridge ─────────────────────────────────────────────────────────
// Mutable primitives: defineProperty so bare assignments in classic scripts trigger the setter.
// lastUserMessageText and _currentUserIntent moved to state.ts — their accessors are
// installed by state.js's bridge. Re-defining them here would shadow state's accessors
// with self-referential getters (infinite recursion once their local decls were removed).
for (const [name, getter, setter] of [
    ['agentsContext',       () => agentsContext,       v => { agentsContext = v; }],
    ['chatsDropdownOpen',   () => chatsDropdownOpen,   v => { chatsDropdownOpen = v; }],
    ['pyodideStatus',       () => pyodideStatus,       v => { pyodideStatus = v; }],
] as Array<[string, () => any, (v: any) => void]>) {
    Object.defineProperty(window, name, { get: getter, set: setter, enumerable: true, configurable: true });
}

// Constants, reference types, and all public functions:
Object.assign(window, {
    MAX_STEPS, samplingRangeError, ALL_TOOL_NAMES, OPT_IN_TOOLS, runWithPyodide, runWithWasm, skillsRegistry, activeSkills, disabledRoles, enabledTools, coworkEnabledTools, ls,
    getMode, setMode, isToolActive,
    isRoleEnabled, getRoleBody, setRoleBody, getRoleBodyFn, setRoleBodyFn, getProvider,
    getGeminiKey, getGeminiModel,
    getOAIUrl, getOAIKey, getOAIModel, getOAIContextTokens, getEndpointContextTokens,
    getGroqKey,
    getNvidiaKey, getOpenRouterKey, getTokenHarborKey, getKiloKey, getVercelKey, getMoonmathKey, getRequestyKey, getNumesKey, getVultrKey, getNousKey,
    getSearchProvider, getThinkingLevel, thinkingLevelBudget, getTemperature,
    getTopP, getTopK, getMinP, getPresencePenalty, getRepetitionPenalty, getSamplingParams,
    getTavilyKey, getHFKey, getSearchProxy, getEffectiveProxy, getLocalApiProxy,
    getBraveKey, getGithubToken, getStackExchangeKey,
    getSandboxProvider, browserBashAvailable, getGeoCache, prefetchGeoCache, geoLookupEnabled,
    getAgentToolTruncation, getAgentMaxToolResult, getDirectorMaxToolResult,
    getAgentProactiveCompact, getAgentCompactAt, getAgentCompactTokens,
    getAgentMaxSteps, getAgentLeanWorkers,
    getAgentWorkerHistory, getAgentPromptTemplate, getAgentConcisePrompts,
    getAgentWorkerReduce, getAgentRoleModelRouting,
    getEndpointRotation, getSingleRequestPerEndpoint, getRotationStepN, getAgentMaxDelegationDepth,
    getAgentLedger, getAgentReviewLogs,
    getIntentValidation, getToolApproval,
    getRunnerMaxConsecutiveFails, getRunnerMaxContinues, getRateLimitCooldownMs,
    getRunnerQa,
    getQaEnabled, getQaTestRunner, getQaPageCheck, getQaAcceptanceReview, getQaRegressionGuard, getQaReworkLimit,
    getShowNudges,
    getEditReviewEnabled, getWorkerThinkingBudget, getPreserveThinking,
    getCustomModels, saveCustomModels, fillMissingReleased, rememberModelCreated,
    getHiddenModels, saveHiddenModels, hideBuiltinModel, unhideBuiltinModel,
    getAllModels, canonicalModelId, getModelSuccessCounts, recordModelSuccess, isBlacklistedModel, FREE_MODEL_BLACKLIST, getMainModelList, mainModelListIsEmptyByChoice, saveMainModelList, resetMainModelList,
    getPausedMainModels, savePausedMainModels,
    getActiveMainModelList, specHasKey, entryNeedsNoKey, specBlockedByPrivacy, loadCfWorkerKeys, getCfKeysDiagnostics, hasCfTavilyKey, hasCfBraveKey, guestQuotaOn, guestModeOn, cfWorkerKeysSettled,
    getMediaCapableSpec, getImageModel, getAudioModel, getVideoModel,
    saveImageModel, saveAudioModel, saveVideoModel, getAllModelsForMedia,
    getWorkerModel, saveWorkerModel, getEffectiveWorkerModel,
    getUtilityModel, saveUtilityModel, isUtilityDisabled, getEffectiveUtilityModel, usableModelChoice, modelChoiceUsable, textModelChoices,
    getActiveModel, estimateTokens,
    getContextThreshold, isContextSizeKnown, getContextUsage, updateModelLabel, updateTokenLabel,
    updatePyodideStatusEl, startPyodide, autoloadPyodideIfEnabled, parseFrontmatter,
    loadServerKeys, isServerKeyPlaceholder,
    modelSupportsThinking,
    _pyodideImageStore, rememberImage,
    setDisabledTools,
});

function setDisabledTools(disabledList: any) {
    enabledTools.clear();
    // OPT_IN_TOOLS are disabled by default and must be explicitly enabled through a
    // dedicated Settings toggle — they are never re-enabled by omission from disabledList.
    // This mirrors the fresh-install initialisation so headless/benchmark runs also
    // respect the default-off semantics without having to enumerate OPT_IN tools in
    // --disable-tools.
    ALL_TOOL_NAMES
        .filter(t => !disabledList.includes(t) && !OPT_IN_TOOLS.has(t))
        .forEach(t => enabledTools.add(t));
    localStorage.setItem(KEYS.DISABLED_TOOLS, JSON.stringify(disabledList));
}
