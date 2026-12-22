// chat-state.js — FreeGent: chat list, history persistence, chat management UI
// Depends on: config.js, chat-render.js
import { deleteCheckpointData } from './workspace.js';
import { importChat, exportChat, exportChatMarkdown, sendChatLog, getChatStats, loadChatLog } from './convo-log.js';
import { updateTokenLabel } from './config.js';
import { getMessagesEl, userBubbleHtml, cleanResponse, appendModelTurn } from './chat-render.js';
import { clearImageAttachments } from './chat-attachments.js';
import { clearMainAgentRole, restoreRoleForChat } from './workers.js';
import { stripInjected, extractAttachmentNames } from './history-util.js';
import { sessionSyncChatList, sessionSaveHistory, sessionDeleteChat, sessionLoadHistoryStrict } from './session-store.js';
import { emitNudge } from './nudge-emitter.js';
import { KEYS, chatKey } from './storage-keys.js';
import { getChatHistory, setChatHistory } from './chat-history.js';
import { computeStorageUsage, fmtStorageSize, refreshStorageUsage } from './storage-usage.js';
import { trimSavedPanes } from './request-trim.js';
import { NULL_TASK_HANDLE } from './render-adapter.js';
import { escapeHtml } from './html-escape.js';
import { lease } from './lease.js';
import { _stripTerminal } from './turn-protocol.js';

// ── Chat list helpers ──────────────────────────────────────────────────────

export function getChatList() {
    try { return JSON.parse(localStorage.getItem(KEYS.CHAT_LIST) || '[]'); } catch { return []; }
}

export function saveChatList(list: any) {
    localStorage.setItem(KEYS.CHAT_LIST, JSON.stringify(list));
    // Additive: also mirror to the session-store adapter (SQLite in daemon/headless mode).
    // No-op when no adapter is injected — behavior for plain browser mode is unchanged.
    sessionSyncChatList?.(list);
}

function fmtTime(ts: any) {
    if (!ts) return '';
    const d   = new Date(ts);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const time = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    if (sameDay) return time;
    return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + time;
}

function updateChatMetaLastAt(id: any) {
    const list  = getChatList();
    const entry = list.find((c: any) => c.id === id);
    // The time is for the list's order only: a full localStorage must not throw out of the end of a turn (R23c-13: it stalled the post-turn queue).
    if (entry) { entry.lastAt = Date.now(); try { saveChatList(list); } catch (e: any) { console.warn('[chats] chat list not saved:', e?.message ?? e); } }
}

// ── Chat HTML persistence — IndexedDB > localStorage ─────────────
// Chat HTML snapshots are stored browser-side only: localStorage (synchronous, always current)
// and IndexedDB (durable, survives localStorage clear, no hard size limit).
// No data is sent to the local dev server.

const _IDB_NAME  = 'fg_msgs_store';
const _IDB_STORE = 'html';
let   _idb: IDBDatabase | null = null;
let   _idbOpening: Promise<any> | null = null;   // one open in flight: parallel callers shared none, and a blocked upgrade left each of them waiting

function _openIDB() {
    if (_idb) {
        try { _idb.transaction(_IDB_STORE, 'readonly').abort(); return Promise.resolve(_idb); }
        catch { _idb = null; }   // closed by the browser (iOS backgrounding): reopen
    }
    if (_idbOpening) return _idbOpening;
    return _idbOpening = new Promise((resolve, reject) => {
        const req = indexedDB.open(_IDB_NAME, 1);
        req.onupgradeneeded = () => req.result.createObjectStore(_IDB_STORE);
        req.onsuccess  = () => {
            const d = req.result; _idb = d;
            d.onclose = () => { if (_idb === d) _idb = null; };
            d.onversionchange = () => { try { d.close(); } catch {} if (_idb === d) _idb = null; };
            resolve(d);
        };
        req.onerror    = () => reject(req.error);
        req.onblocked  = () => reject(new Error('IndexedDB is blocked by another tab holding an older version open'));   // else the open waited for ever and chat switching with it (U4)
    }).finally(() => { _idbOpening = null; });
}

async function _idbPut(chatId: any, html: any) {
    try {
        const db = await _openIDB();
        await new Promise((resolve, reject) => {
            const tx  = db.transaction(_IDB_STORE, 'readwrite');
            tx.objectStore(_IDB_STORE).put(html, chatId);
            tx.oncomplete = resolve;
            tx.onerror    = () => reject(tx.error);
            tx.onabort    = () => reject(tx.error ?? new Error('IndexedDB write aborted (storage full?)'));   // else the await never settled
        });
        return true;
    } catch (e) { console.warn('[idb] put failed:', e); return false; }
}

async function _idbGet(chatId: any) {
    try {
        const db = await _openIDB();
        return await new Promise(resolve => {
            const tx  = db.transaction(_IDB_STORE, 'readonly');
            const req = tx.objectStore(_IDB_STORE).get(chatId);
            req.onsuccess = () => resolve(req.result ?? null);
            req.onerror   = () => resolve(null);
            tx.onabort    = () => resolve(null);   // a transaction the browser aborts fires neither of the above: the switch waited for ever and the chat stayed "loading" (U4)
        });
    } catch (e) { console.warn('[idb] get failed:', e); return null; }
}

async function _idbDelete(chatId: any) {
    try {
        const db = await _openIDB();
        await new Promise(resolve => {
            const tx = db.transaction(_IDB_STORE, 'readwrite');
            tx.objectStore(_IDB_STORE).delete(chatId);
            tx.oncomplete = resolve;
            tx.onerror    = resolve;
            tx.onabort    = resolve;
        });
    } catch {}
}

// Put in the localStorage slot of a chat's message snapshot when no current copy could be stored (the snapshot is too large for localStorage and the IndexedDB
// write failed, e.g. Chrome's "An internal error was encountered in the Indexed Database server"). Without it _loadHtml found the OLDER IndexedDB copy and the chat
// opened without its last turns: the answer of a turn had "disappeared" although the history held it. restoreChatMessages treats it as "no snapshot", so the
// view is rebuilt from the history.
const _STALE_SNAPSHOT = '<!--fg-stale-snapshot-->';

async function _saveHtml(chatId: any, html: any): Promise<boolean> {
    // Persist to IDB — durable local store with no hard size limit.
    // localStorage is written synchronously by saveHistory() before this is called.
    const ok = await _idbPut(chatId, html);
    // A save that was still in flight when the chat was deleted lands after the delete and brings the snapshot back: take it out again.
    if (ok && !getChatList().some((c: any) => c.id === chatId)) { try { await _deleteHtml(chatId); } catch { /* the next delete or prune takes it */ } }
    return ok;
}

async function _loadHtml(chatId: any) {
    // localStorage first: written synchronously by saveHistory() so it always reflects the most
    // recent turn, even when the async IDB save was interrupted by a screen lock or browser suspension.
    const fromLs = localStorage.getItem(chatKey.msgs(chatId));
    if (fromLs) return fromLs;
    // IDB: durable fallback (survives localStorage clear, holds large snapshots).
    return await _idbGet(chatId) ?? null;
}

async function _deleteHtml(chatId: any) {
    await _idbDelete(chatId);
    localStorage.removeItem(chatKey.msgs(chatId));
}

// ── History persistence ────────────────────────────────────────────────────

// Chat whose history switchToChat is still loading. Until the load lands, the chat history is empty
// and the messages view is blank, so a save in that window (e.g. a turn finishing after
// stopNow released agentStreaming) would overwrite the chat's stored history with nothing.
// A chat is either ready or loading: while its history, log, messages and draft are being restored, the id is active but its
// content is not there yet. Everything that would act on "the open chat" (Send, New Chat, saving history, reload from another
// tab) asks first. Several loads can overlap (rapid navigation); the chat is ready when the last one has finished.
// A turn started in between ran without that history and the restore then removed the new message (codex report 8, cases
// 276-285, 277/285 in particular).
let _loadingChatId: string | null = null;
const _loads: Array<{ id: string }> = [];
let _readyWaiters: Array<() => void> = [];
/** Marks `id` as loading; call the returned function when its restore has finished (always, e.g. in a finally block). */
let _loadSeq = 0;
/** Counts chat loads begun (every switch, restore and import). Work that waited across one of them has been overtaken by navigation,
 *  even when the reader is back in the chat it started in (codex 322). */
export function chatLoadSeq(): number { return _loadSeq; }
export function beginChatLoad(id: string): () => void {
    _loadSeq++;
    const token = { id };
    _loads.push(token);
    _loadingChatId = id;
    let ended = false;
    return () => {
        if (ended) return;
        ended = true;
        const i = _loads.indexOf(token);
        if (i >= 0) _loads.splice(i, 1);
        _loadingChatId = _loads.length ? _loads[_loads.length - 1].id : null;
        if (!_loads.length) { const w = _readyWaiters; _readyWaiters = []; for (const f of w) f(); }
    };
}
export function isChatLoading(): boolean { return _loads.length > 0; }
/** Resolves when no chat is loading (at once when none is). */
export function whenChatReady(): Promise<void> {
    return _loads.length ? new Promise<void>(r => { _readyWaiters.push(r); }) : Promise.resolve();
}

// localStorage copies of a chat's history (_oh) and message HTML (_msgs) are a cache: a
// synchronous write that survives the tab dying before the async IndexedDB save lands, and a
// fast reload. Only the most recently used chats keep one, and each copy is size-capped, so the
// cache fits in localStorage's ~5M-character quota next to settings. Older chats load from
// IndexedDB (loadChatHistory, _loadHtml).
const _CACHED_CHATS  = 3;
const _OH_CACHE_MAX  = 1_500_000;
const _HTML_CACHE_MAX = 1_000_000;
// Older versions' per-chat logs (convo-log / session-store); dropped along with a chat's cache.
const _chatCacheKeys = (id: string) => [chatKey.oh(id), chatKey.rev(id), chatKey.msgs(id), chatKey.log(id), chatKey.raw(id)];

// Chats whose full history is known to be in the session store (a save resolved, or a prune
// found the stored copy at least as long as the cache). A chat's localStorage copy is only ever
// dropped once it is in here: without a durable copy the cache may be the only one, and a missing
// or failing adapter (init.ts continues without one) must not turn eviction into data loss.
const _durableHistory = new Set<string>();
let _revSeq = 0;
const _newRev = () => `${Date.now().toString(36)}-${(++_revSeq).toString(36)}`;
// The stamp beside a chat's cache (chatKey.rev): `rev` names the save that wrote the cache,
// `acked` the save the session store last confirmed. convo-log's chooseHistory reads it.
function _readStamp(id: string): { rev: string; trimmed: boolean; acked?: string } | null {
    try { return JSON.parse(localStorage.getItem(chatKey.rev(id)) || 'null'); } catch { return null; }
}
// The rev this tab last wrote or loaded for a chat. When the stamp in storage differs, another tab
// has saved the chat since, and this tab's in-memory history is stale (a save from it would
// overwrite the other tab's messages).
const _seenRev = new Map<string, string>();
function _noteSeenRev(id: string) { const st = _readStamp(id); if (st?.rev) _seenRev.set(id, st.rev); }
export function chatChangedElsewhere(id: string | null = activeChatId): boolean {
    if (!id) return false;
    const st = _readStamp(id);
    return !!(st?.rev && _seenRev.get(id) !== st.rev);
}
// Re-open the active chat from storage when another tab saved it. Never while a turn is running
// (its own end-of-turn save is the newer write) and never saves this tab's stale copy first.
export async function reloadChatIfChangedElsewhere(): Promise<boolean> {
    if (!activeChatId || agentStreaming || _loadingChatId || !chatChangedElsewhere()) return false;
    const inp = document.getElementById('agent-input');
    const draft = inp?.innerHTML ?? '';
    const reloaded = activeChatId;
    await switchToChat(activeChatId, true);
    // The composer as it was, empty or not: the saved draft is older than what is in it (code review CR-03).
    // Only if the open chat is still the one that was reloaded: the draft is that chat's, not the next one's (codex R599).
    if (inp && activeChatId === reloaded) inp.innerHTML = draft;
    return true;
}
let _xTabTimer: any = null;
if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e: StorageEvent) => {
        if (!activeChatId || e.key !== chatKey.rev(activeChatId)) return;
        clearTimeout(_xTabTimer);
        _xTabTimer = setTimeout(() => { reloadChatIfChangedElsewhere().catch(() => {}); }, 200);
    });
}

// A chat renamed, added or deleted in another tab: this tab's list and name bar were stale until a reload (hermes report F7).
let _xListTimer: any = null;
if (typeof window !== 'undefined') {
    window.addEventListener('storage', (e: StorageEvent) => {
        if (e.key !== 'fg_chat_list') return;
        clearTimeout(_xListTimer);
        _xListTimer = setTimeout(() => {
            try { updateChatNameBar?.(); } catch {}
            try { renderChatsDropdown?.(); } catch {}
            try { updateRailRecentChats?.(); } catch {}
        }, 100);
    });
}

function _noteDurable(id: string, saved: Promise<boolean> | undefined, rev?: string) {
    saved?.then?.(ok => {
        if (ok) _durableHistory.add(id); else _durableHistory.delete(id);
        if (ok && rev) {
            const st = _readStamp(id);
            // Only the save that wrote the cache can be acknowledged for it; a later cache write
            // has its own stamp, and an older ack must not be pinned onto it.
            if (st && st.rev === rev) { try { localStorage.setItem(chatKey.rev(id), JSON.stringify({ ...st, acked: rev })); } catch {} }
        }
    });
}

// Drop the cache of every chat except the active one and the _CACHED_CHATS - 1 most recent others,
// provided the session store holds that chat's history.
async function _pruneChatCaches() {
    const others = getChatList().filter((c: any) => c.id !== activeChatId)
        .sort((a: any, b: any) => (b.lastAt || 0) - (a.lastAt || 0));
    for (const old of others.slice(_CACHED_CHATS - 1)) {
        if (!(await _hasDurableHistory(old.id))) continue;
        for (const k of [chatKey.oh(old.id), chatKey.rev(old.id), chatKey.msgs(old.id)]) localStorage.removeItem(k);
    }
}
async function _hasDurableHistory(id: string): Promise<boolean> {
    if (_durableHistory.has(id)) return true;
    if (typeof sessionLoadHistory !== 'function') return false;
    let cached = 0;
    try { cached = JSON.parse(localStorage.getItem(chatKey.oh(id)) || '[]').length; } catch { return false; }
    const st = _readStamp(id);
    // A stamped cache is durable once the store acknowledged that very save; length proves nothing
    // (a rewound cache is shorter than the store's older copy).
    if (st) return st.acked === st.rev;
    try {
        const stored = await sessionLoadHistory(id);
        if (stored && stored.length >= cached) { _durableHistory.add(id); return true; }
    } catch {}
    return false;
}

// Free localStorage when a write hit the quota: drop the cached history/HTML of other chats,
// oldest first, calling `retry` after each until it returns true. Only chats with a durable copy
// are touched (see _durableHistory); they load from the session store (loadChatHistory).
// Returns retry's last result.
export function evictOldChatCaches(retry: () => boolean): boolean {
    const others = getChatList().filter((c: any) => c.id !== activeChatId && _durableHistory.has(c.id))
        .sort((a: any, b: any) => (a.lastAt || 0) - (b.lastAt || 0));
    for (const old of others) {
        const keys = _chatCacheKeys(old.id).filter(k => localStorage.getItem(k) !== null);
        if (!keys.length) continue;
        keys.forEach(k => localStorage.removeItem(k));
        if (retry()) return true;
    }
    return false;
}

function saveHistory() {
    if (!activeChatId) return;
    if (activeChatId === _loadingChatId) return;
    if ((window as any).chatLeaseHeld?.(activeChatId) === false) return;   // another tab took this chat over: a save from here would overwrite its history
    const _wfMode = typeof workflowMode !== 'undefined' && workflowMode;
    // A8 (updated): in headless/bench mode, SQLite is authoritative; the localStorage
    // history write is kept so browser-runner chats (workflowMode=true in a real
    // browser) are readable when the user opens the chat tab. Only the DOM HTML snapshot
    // is skipped in workflowMode — rendering goes to runner-process, not the messages div.
    const _hist: any[] = getChatHistory();
    const _rev = _newRev();
    let _trimmed = false;
    if (_wfMode) {
        try { _noteDurable(activeChatId, sessionSaveHistory?.(activeChatId, _hist), _rev); } catch {}
        // fall through to save the history to localStorage
    }
    // Browser UI path: write localStorage for fast reload access.
    try {
        let oh: string = JSON.stringify(_hist);
        if (oh.length >= _OH_CACHE_MAX) {
            // Too large to persist whole. Persist a trimmed snapshot (first message +
            // recent tail starting on a user turn) instead of silently skipping the
            // save — skipping left a STALE history that restored as mysterious context
            // loss after reload. In-memory history is untouched.
            let tail: any[] = _hist.slice(-Math.max(20, Math.floor(_hist.length / 2)));
            while (tail.length && tail[0].role !== 'user') tail = tail.slice(1);
            const head = tail[0] === _hist[0] ? [] : [_hist[0]];
            oh = JSON.stringify([...head, ...tail]);
            _trimmed = true;
            console.warn(`[saveHistory] history exceeds the localStorage cache cap — cached a trimmed snapshot (${head.length + tail.length}/${_hist.length} msgs); the full history goes to IndexedDB`);
        }
        _pruneChatCaches().catch(() => {});
        // Try to write; if quota exceeded, evict the oldest OTHER chat's history and retry once.
        const _lsSet = (key: string, val: string) => {
            try { localStorage.setItem(key, val); return true; } catch { return false; }
        };
        let _written = _lsSet(chatKey.oh(activeChatId), oh);
        if (!_written) {
            _written = evictOldChatCaches(() => _lsSet(chatKey.oh(activeChatId), oh));
            // Last resort: save an even smaller snapshot (last 10 messages only)
            if (!_written && !localStorage.getItem(chatKey.oh(activeChatId))) {
                try {
                    let _last = _hist.slice(-10);
                    while (_last.length && _last[0].role !== 'user') _last = _last.slice(1);   // as the trimmed snapshot above: a tool message with no call before it is a 400 at the next turn (R107-F3)
                    // None of the ten is the person's: nothing to cache, and an empty list here would stop every later attempt.
                    if (_last.length) { localStorage.setItem(chatKey.oh(activeChatId), JSON.stringify(_last)); _written = true; _trimmed = true; }
                } catch {}
            }
        }
        // Stamp what the cache now holds. When no copy could be written, drop the stamp so a
        // leftover older copy is not taken for this save.
        try {
            if (_written) { localStorage.setItem(chatKey.rev(activeChatId), JSON.stringify({ rev: _rev, trimmed: _trimmed })); _seenRev.set(activeChatId, _rev); }
            else localStorage.removeItem(chatKey.rev(activeChatId));
        } catch {}
        // Additive: also persist the full (untrimmed) history to the session-store adapter
        // (skipped when _wfMode since it was already called above).
        if (!_wfMode) _noteDurable(activeChatId, sessionSaveHistory?.(activeChatId, _hist), _rev);
    } catch (e) { console.warn('[saveHistory] LLM history persist failed:', (e as any)?.message); }
    // Messages HTML — browser only (requires a real DOM element).
    // In workflowMode, save it only when something was rendered: headless runs use the NULL
    // render adapter (empty view, nothing to save), while the browser task runner renders
    // its turns into the chat view.
    try {
        const el = typeof getMessagesEl === 'function' ? getMessagesEl() : null;
        if (el && !(_wfMode && !el.childElementCount)) {
            const id   = activeChatId;
            const html = trimSavedPanes(el.innerHTML);   // AE-19: whole request panes are for the live page only
            // Write to localStorage synchronously — same pattern as the history above.
            // This ensures the snapshot survives a screen-lock/browser-suspension that kills
            // the async server/IDB saves before they complete.
            // Too large to cache: drop the older cached snapshot too, or _loadHtml would
            // prefer it over the current one in IDB.
            let cached = false;
            try {
                if (html.length < _HTML_CACHE_MAX) { localStorage.setItem(chatKey.msgs(id), html); cached = true; }
                else localStorage.removeItem(chatKey.msgs(id));
            } catch { try { localStorage.removeItem(chatKey.msgs(id)); } catch {} }
            // Fire-and-forget to server (no size limit) and IDB (durable, survives server restarts). When neither store holds this snapshot, an older one must not be
            // taken for it later.
            _saveHtml(id, html).then(ok => {
                // Not for a chat that was deleted meanwhile: the marker would bring a storage key back for it.
                if (!ok && !cached && getChatList().some((c: any) => c.id === id)) { try { localStorage.setItem(chatKey.msgs(id), _STALE_SNAPSHOT); } catch {} }
            }).catch((e: any) => console.warn('[saveHistory] html save failed:', e?.message));
        }
    } catch {}
    refreshStorageUsage();
}

// Is the localStorage copy of a chat's history newer than what the session store holds? The cache is written first and stamped; the stamp is marked
// acknowledged once the session store has taken that same save. A cache whose last save was never acknowledged (the store failed, or the page died
// before it answered) is newer. A trimmed cache is not usable as the history. (Length never says which is newer: a rewind shortens, an edit keeps it:
// codex R15, opencode §11.)
function chatCacheIsNewer(id: string): boolean {
    const st = _readStamp(id);
    return !!(st && st.rev && st.acked !== st.rev && !st.trimmed && localStorage.getItem(chatKey.oh(id)));
}
(window as any).chatCacheIsNewer = chatCacheIsNewer;
/** The cached history of this chat was put there by something (a project import) whose save to the session store did not work: the cache is then the newer copy. */
function markChatCacheUnacknowledged(id: string): void {
    try { localStorage.setItem(chatKey.rev(id), JSON.stringify({ rev: `imp-${Date.now().toString(36)}`, trimmed: false })); } catch {}
}
(window as any).markChatCacheUnacknowledged = markChatCacheUnacknowledged;

export async function loadChatHistory(id: string, seq?: number): Promise<boolean> {   // seq: the load that asked; a later one (A → B → A) has overtaken it even though the active chat is A again (U4)
    _noteSeenRev(id);
    try {
        // Try SQLite session store first (available when an adapter is injected).
        // A read that rejects (closed connection, aborted transaction) falls through to the cache instead of leaving the
        // model with an empty conversation that the next save would write over the recoverable copy (opencode §18).
        let sqliteHistory: any = null;
        try { sqliteHistory = await sessionLoadHistory?.(id); }
        catch (e) { console.warn('[loadChatHistory] session store read failed, using the cache:', (e as any)?.message); }
        // Another chat became active during the await (New Chat, runner episode): assigning
        // now would put this chat's history into that one.
        if (activeChatId !== id || (seq !== undefined && _loadSeq !== seq)) return false;
        if (sqliteHistory && sqliteHistory.length > 0 && !chatCacheIsNewer(id)) {
            setChatHistory(sqliteHistory);
            return true;
        }
        // Fall back to localStorage (always written alongside SQLite via saveHistory()).
        const oh = localStorage.getItem(chatKey.oh(id));
        if (oh) { const parsed = JSON.parse(oh); setChatHistory(parsed); return getChatHistory().length > 0; }
    } catch (e: any) { console.warn('[loadChatHistory] restore failed:', e?.message); }
    return false;
}

// Re-attach step-graph interactive handlers lost when HTML is serialised / deserialised.
// addEventListener listeners are never preserved in innerHTML; this restores them.
function _reattachStepGraphHandlers(msgs: HTMLElement) {
    msgs.querySelectorAll<HTMLButtonElement>('.seq-rerun-btn').forEach(b => (window as any).bindRerunButton?.(b));
    // Re-attach tab button click handlers within any container that has .step-tabs /
    // .step-tab-content siblings (covers both .seq-agg-entry and .seq-detail-col shapes).
    function _reattachTabs(root: Element) {
        root.querySelectorAll<HTMLElement>('.step-tabs').forEach(tabsEl => {
            // .step-tab-content is the next sibling of the tabs' parent element
            // (.seq-agg-entry-row or .seq-col-header → sibling is .step-tab-content).
            const contentEl = tabsEl.parentElement?.nextElementSibling as HTMLElement | null;
            if (!contentEl || !contentEl.classList.contains('step-tab-content')) return;
            // Infer currently active tab from inline display style (survives serialisation).
            let active: string | null = null;
            contentEl.querySelectorAll<HTMLElement>('.step-content-pre').forEach(pre => {
                if (pre.style.display !== 'none') active = pre.dataset.tabName || null;
            });
            tabsEl.querySelectorAll<HTMLButtonElement>('.step-tab-btn').forEach(btn => {
                const name = btn.textContent || '';
                btn.addEventListener('click', e => {
                    e.stopPropagation();
                    if (active === name) {
                        // Toggle off — clicking the active tab deactivates it.
                        btn.classList.remove('step-tab-active'); btn.setAttribute('aria-pressed', 'false');
                        contentEl.querySelectorAll<HTMLElement>('.step-content-pre').forEach(p => { p.style.display = 'none'; });
                        contentEl.style.display = 'none';
                        active = null;
                    } else {
                        tabsEl.querySelectorAll<HTMLElement>('.step-tab-btn').forEach(b => { b.classList.remove('step-tab-active'); b.setAttribute('aria-pressed', 'false'); });
                        contentEl.querySelectorAll<HTMLElement>('.step-content-pre').forEach(p => { p.style.display = 'none'; });
                        btn.classList.add('step-tab-active'); btn.setAttribute('aria-pressed', 'true');
                        const pre = contentEl.querySelector<HTMLElement>(`.step-content-pre[data-tab-name="${name}"]`);
                        if (pre) { pre.style.display = ''; contentEl.style.display = ''; }
                        active = name;
                    }
                });
            });
        });
    }

    msgs.querySelectorAll<HTMLElement>('.agent-msg-model .agent-bubble').forEach(bubble => {
        // With the new layout, graph/agg rows live inline in the turn-collapse row;
        // graphDetailEl and aggDetail are direct children of the bubble.
        const turnCollapseRow = bubble.querySelector<HTMLElement>('.agent-turn-collapse-row');
        const turnCollapseBtn = turnCollapseRow?.querySelector<HTMLButtonElement>(':scope > .step-toggle');
        const graphRowEl    = turnCollapseRow?.querySelector<HTMLElement>('.seq-graph-row') ?? null;
        const graphDetailEl = bubble.querySelector<HTMLElement>('.seq-graph-detail') ?? null;
        const graphToggle   = graphRowEl?.querySelector<HTMLButtonElement>('.step-toggle') ?? null;
        const aggRowEl      = turnCollapseRow?.querySelector<HTMLElement>('.seq-agg-row') ?? null;
        const aggDetail     = bubble.querySelector<HTMLElement>('.seq-agg-detail') ?? null;
        const aggToggle     = aggRowEl?.querySelector<HTMLButtonElement>('.step-toggle') ?? null;

        // ── Turn collapse row ──────────────────────────────────────────────
        if (turnCollapseRow && (graphDetailEl || aggDetail)) {
            // Initialize from DOM state, not a hardcoded false.
            // createResponsePlaceholder() hides all previous turns' details and sets
            // the turn-collapse button to '▶' before starting a new turn. On reload,
            // _reattachStepGraphHandlers runs after the HTML is deserialized, so
            // collapsed=false would be wrong — first click would be a no-op, requiring
            // two clicks to expand. Derive the actual state from the button text.
            let collapsed = turnCollapseBtn?.textContent?.trim() === '▶';
            turnCollapseRow.addEventListener('click', e => {
                e.stopPropagation();
                collapsed = !collapsed;
                const targets = [graphDetailEl, aggDetail].filter(Boolean) as HTMLElement[];
                if (collapsed) {
                    targets.forEach(el => { if (el.style.display !== 'none') { el.dataset.chidden = '1'; el.style.display = 'none'; } });
                    if (turnCollapseBtn) turnCollapseBtn.textContent = '▶';
                } else {
                    targets.forEach(el => { if (el.dataset.chidden) { delete el.dataset.chidden; el.style.display = ''; } });
                    if (turnCollapseBtn) turnCollapseBtn.textContent = '▼';
                }
            });
        }

        // ── Step graph section — mutual exclusion with event log ───────────
        if (graphRowEl && graphDetailEl && graphToggle) {
            graphRowEl.addEventListener('click', e => {
                e.stopPropagation();
                const open = graphDetailEl.style.display === 'none';
                graphDetailEl.style.display = open ? '' : 'none';
                graphToggle.textContent = open ? '▼' : '▶';
                if (open && aggDetail && aggDetail.style.display !== 'none') {
                    aggDetail.style.display = 'none';
                    if (aggToggle) aggToggle.textContent = '▶';
                }
            });

            const graphEl    = graphDetailEl.querySelector<HTMLElement>('.seq-graph');
            const selectedEl = graphDetailEl.querySelector<HTMLElement>('.seq-selected-detail');
            const aggContent = aggDetail?.querySelector<HTMLElement>('.seq-agg-content');

            if (graphEl && selectedEl) {
                // Build title → aggEntry queue so we can match badges to event-log entries.
                // Both are created in the same step order; the [N] prefix in stepTitle makes
                // titles unique within a turn, so the match is exact even with duplicate roles.
                const _aggQueues = new Map<string, HTMLElement[]>();
                aggContent?.querySelectorAll<HTMLElement>('.seq-agg-entry').forEach(entry => {
                    const hdr   = entry.querySelector('.seq-agg-step-header');
                    // hdr firstChild is the stepTitle text node (model/time spans follow it).
                    const title = hdr?.firstChild?.textContent?.trim() || '';
                    if (!_aggQueues.has(title)) _aggQueues.set(title, []);
                    _aggQueues.get(title)!.push(entry);
                });

                let selectedBadge: HTMLElement | null = null;
                graphEl.querySelectorAll<HTMLElement>('.seq-task').forEach(badge => {
                    const labelEl  = badge.querySelector<HTMLElement>('.seq-task-label');
                    const stepTitle = labelEl?.textContent?.trim() || '';
                    // Consume from the queue so duplicate-titled steps map in order.
                    const aggEntry = _aggQueues.get(stepTitle)?.shift() || null;

                    badge.addEventListener('click', () => {
                        if (selectedBadge === badge) {
                            badge.classList.remove('seq-selected');
                            selectedEl.innerHTML = '';
                            selectedBadge = null;
                        } else {
                            if (selectedBadge) selectedBadge.classList.remove('seq-selected');
                            selectedEl.innerHTML = '';
                            if (aggEntry) {
                                // Show a clone of the event-log entry (same tab structure, same content).
                                const clone = aggEntry.cloneNode(true) as HTMLElement;
                                _reattachTabs(clone);
                                selectedEl.appendChild(clone);
                                requestAnimationFrame(() => selectedEl.scrollIntoView({ block: 'nearest' }));
                            }
                            badge.classList.add('seq-selected');
                            selectedBadge = badge;
                        }
                    });
                });
            }
        }

        // ── Event log section — mutual exclusion with step graph ───────────
        if (aggRowEl && aggDetail && aggToggle) {
            aggRowEl.addEventListener('click', e => {
                e.stopPropagation();
                const open = aggDetail.style.display === 'none';
                aggDetail.style.display = open ? '' : 'none';
                aggToggle.textContent = open ? '▼' : '▶';
                if (open && graphDetailEl && graphDetailEl.style.display !== 'none') {
                    graphDetailEl.style.display = 'none';
                    if (graphToggle) graphToggle.textContent = '▶';
                }
            });
            // Re-attach tab buttons within the preserved event-log entries.
            aggDetail.querySelectorAll<HTMLElement>('.seq-agg-entry').forEach(entry => _reattachTabs(entry));
        }
    });
}

export async function restoreChatMessages(id: any, seq?: number) {
    try {
        const saved = await _loadHtml(id);
        if (!saved || saved === _STALE_SNAPSHOT) return false;
        // If the active chat changed while the HTML was loading (e.g. user clicked
        // "+ New Chat" during the async fetch), discard the stale result so we don't
        // overwrite the now-current chat's empty UI with the old chat's messages.
        if (activeChatId !== id || (seq !== undefined && _loadSeq !== seq)) return false;
        const msgs = getMessagesEl();
        if (!msgs) return false;
        msgs.innerHTML = saved as string;
        msgs.querySelectorAll('.seq-selected-detail').forEach((el: any) => { el.innerHTML = ''; });
        msgs.querySelectorAll('.seq-live-detail').forEach((el: any) => { el.innerHTML = ''; });
        msgs.querySelectorAll('.seq-task.seq-selected').forEach((el: any) => el.classList.remove('seq-selected'));
        msgs.querySelectorAll('.seq-task.seq-running').forEach((el: any) => { el.classList.remove('seq-running'); el.classList.add('seq-stopped'); (el as HTMLElement).title = 'Interrupted: the page closed, reloaded or crashed while this step ran'; });
        // Re-attach onclick handlers to checkpoint buttons — not preserved in serialized HTML.
        // Buttons may live in .agent-ckpt-row (workflowMode) or .agent-ckpt-group (normal flow,
        // where createResponsePlaceholder moves them into the model response div).
        msgs.querySelectorAll('.agent-ckpt-row, .agent-ckpt-group').forEach((row: Element) => {
            const ckptId = (row as HTMLElement).dataset.checkpointId;
            if (!ckptId) return;
            row.querySelectorAll('.agent-ckpt-btn').forEach((btn: Element) => {
                const b = btn as HTMLButtonElement;
                const action = b.dataset.action;
                if (action === 'rewind' || !action) {
                    b.onclick = (e) => { e.stopPropagation(); (window as any).rewindWithConfirm?.(ckptId, row); };
                } else if (action === 'rerun') {
                    b.onclick = (e) => { e.stopPropagation(); rerunCheckpoint?.(ckptId, row as HTMLElement); };
                }
            });
        });
        // Re-attach click-to-edit listener on restored user message divs.
        msgs.querySelectorAll('.agent-msg-user[data-checkpoint-id]').forEach((el: Element) => {
            const msgEl = el as HTMLElement;
            msgEl.style.cursor = 'text';
            // Use onclick assignment (not addEventListener) — same pattern as checkpoint buttons
            // above; signals explicitly that no accumulation is possible on these elements.
            msgEl.onclick = (e: MouseEvent) => {
                if ((e.target as Element | null)?.closest?.('button, a, [data-action]')) return;   // a control in the bubble (Copy) is not a request to edit
                _startEditUserMsg?.(msgEl);
            };
        });
        // Re-attach step-graph interactive handlers (addEventListener is not serialised).
        _reattachStepGraphHandlers(msgs);
        msgs.scrollTop = msgs.scrollHeight;
        return true;
    } catch (e) { console.warn('[restoreChatMessages] failed:', e); }
    return false;
}

export function clearChatStorage(id: any) {
    chatKey.all(id).forEach(k => localStorage.removeItem(k));
    _deleteHtml(id);
    sessionDeleteChat?.(id);
    // Do NOT call clearCheckpoints() here — it wipes ALL checkpoints across every chat,
    // breaking Rewind/Rerun in any chat that was loaded after a delete.
    // IDB checkpoint data is cleaned up per-chat via deleteCheckpointData.
    if (typeof deleteCheckpointData === 'function') deleteCheckpointData(id).catch(() => {});
    if (typeof deleteChatCheckpoints === 'function') deleteChatCheckpoints(id);
    refreshStorageUsage();
}

export function renderHistoryFallback() {
    // Rows redrawn from saved history are not new answers: auto-speak must not read the last one aloud (codex M26).
    const w = window as any;
    w._noAutoSpeak = true;
    try { _renderHistoryFallback(); } finally { w._noAutoSpeak = false; }
}
function _renderHistoryFallback() {
    const msgs = getMessagesEl();
    if (!msgs) return;
    const notice = document.createElement('div');
    notice.className = 'agent-history-notice';
    notice.textContent = '↩ Reconstructed from saved context.';
    msgs.appendChild(notice);
    const history = getChatHistory();
    for (const msg of history) {
        const role = msg.role === 'model' ? 'model' : msg.role;
        // A turn with an attached image is stored as [{image_url}, {text}] parts. Only string content used to be drawn, so
        // the whole turn was missing from a reconstructed chat (codex report 8, cases 307/308).
        const userParts: any[] | null = role === 'user' && Array.isArray(msg.content) ? msg.content : null;
        const userText: string | null = typeof msg.content === 'string' ? msg.content
            : userParts ? userParts.filter(p => p?.type === 'text' && typeof p.text === 'string').map(p => p.text).join('\n\n') : null;
        const userThumbs = userParts ? userParts.map(p => p?.image_url?.url).filter((u: any) => typeof u === 'string' && /^data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+$/.test(u))
            .map((u: string) => `<img src="${u}" class="chat-img-thumb" alt="image">`).join('') : '';
        if (role === 'user' && userText !== null) {
            // Strip injected blocks (skill guidance, handover context, memory, project instructions,
            // the first-turn workspace listing) so raw framework text isn't shown. stripInjected
            // (history-util.ts) owns the list of injected block types.
            const shown = userParts ? userText.replace(/^\[Attached image: .+?, \d+(?:\.\d+)? (?:B|KB|MB)(?:; original available at .*)?\]\s*$/gm, '') : userText;   // the thumbnail stands for the note
            const cleaned = typeof stripInjected === 'function' ? stripInjected(shown)
                : shown
                    .replace(/^<active_guidance>[\s\S]*?<\/active_guidance>\n*/, '')
                    .replace(/^<handover_context>[\s\S]*?<\/handover_context>\n*/, '')
                    .replace(/<relevant_memory>[\s\S]*?<\/relevant_memory>\n*/, '');
            const noteMatch = cleaned.match(/^<nudge>([\s\S]*)<\/nudge>$/);
            if (noteMatch) {
                if (typeof getShowNudges === 'function' && getShowNudges()) {
                    emitNudge?.('history:' + noteMatch[1], noteMatch[1], { suppressHistory: true, suppressLog: true });
                }
            } else if (cleaned.startsWith('<tool_response>')) {
                // Text-tag tool-calling path's synthetic result message — raw JSON tool output,
                // not user input. Skip (it renders as noise).
            } else if (cleaned.trim() || userThumbs) {
                // The live bubble shows an attached file as a chip; its stored form is a note line ("[Attached file: name, size; ...]").
                const ex = extractAttachmentNames?.(cleaned) ?? { text: cleaned, names: [] as string[] };
                const chips: string[] = ex.names.map(name => `<span class="chat-file-chip">${(window as any)._fileIcon?.('', name) ?? '📝'} ${escapeHtml(name)}</span>`);
                const text = ex.text;
                appendMessage('user', userBubbleHtml({ thumbsHtml: userThumbs, chipsHtml: chips.join(''), text }));
            }
        }
        else if (role === 'assistant') {
            // Show any text content in the assistant message.
            if (typeof msg.content === 'string' && msg.content) {
                const t = _stripTerminal(cleanResponse(msg.content));
                if (t.trim()) appendModelTurn(t);
            }
            // Show tool calls as a compact summary so the conversation thread is readable.
            if (msg.tool_calls?.length) {
                const summaries = msg.tool_calls.map((tc: any) => {
                    const name = tc.function?.name ?? tc.name ?? '?';
                    let args = '';
                    try {
                        const parsed = JSON.parse(tc.function?.arguments ?? '{}');
                        // Show 1-2 key args inline; truncate the rest
                        const entries = Object.entries(parsed).slice(0, 2);
                        args = entries.map(([k, v]) => `${k}: ${String(v).slice(0, 60)}`).join(', ');
                        if (Object.keys(parsed).length > 2) args += ', …';
                    } catch { args = (tc.function?.arguments ?? '').slice(0, 80); }
                    return `<span class="agent-history-tool-call">${escapeHtml(name)}(${escapeHtml(args)})</span>`;
                }).join(' ');
                const el = document.createElement('div');
                el.className = 'agent-msg agent-msg-model';
                el.innerHTML = `<div class="agent-msg-bubble agent-history-tool-row">${summaries}</div>`;
                msgs.appendChild(el);
            }
        } else if (role === 'model') {
            const parts = (msg.parts || []).filter((p: any) => p.text && !p.thought);
            if (parts.length) {
                const t = _stripTerminal(cleanResponse(parts.map((p: any) => p.text).join('')));
                if (t.trim()) appendModelTurn(t);
            }
        }
        // role='tool' / 'function' results are skipped — they're raw JSON and add noise.
    }
    msgs.scrollTop = msgs.scrollHeight;
}

// ── Chat management ────────────────────────────────────────────────────────

export function updateChatNameBar() {
    const el    = document.getElementById('chat-name-display');
    if (!el) return;
    const list  = getChatList();
    const entry = list.find((c: any) => c.id === activeChatId);
    const name  = entry ? entry.name : 'New Chat';
    el.textContent = name;
    el.title       = name;
}

function setChatName(id: any, name: any) {
    const list  = getChatList();
    const entry = list.find((c: any) => c.id === id);
    if (entry) { entry.name = name; saveChatList(list); }
    if (id === activeChatId) updateChatNameBar();
    renderChatsDropdown();
}

function promptRenameChat(id: any) {
    const list  = getChatList();
    const entry = list.find((c: any) => c.id === id);
    const cur   = entry?.name || '';
    const next  = prompt('Rename chat:', cur);
    if (next !== null && next.trim()) setChatName(id, next.trim());
}

export function startInlineRenameCurrentChat() {
    if (!activeChatId) return;
    const nameEl0 = document.getElementById('chat-name-display');
    if (!nameEl0 || nameEl0.tagName === 'INPUT') return;
    const nameEl: HTMLElement = nameEl0;   // a const of the narrowed type: the closures below keep it
    const entry = getChatList().find((c: any) => c.id === activeChatId);
    const currentName = entry?.name || nameEl.textContent;

    const input = document.createElement('input');
    input.type      = 'text';
    input.value     = currentName;
    input.className = 'chat-inline-rename';
    nameEl.parentNode?.insertBefore(input, nameEl);
    nameEl.style.display = 'none';
    input.focus();
    input.select();

    let done: boolean = false;
    function commit() {
        if (done) return; done = true;
        const newName = input.value.trim();
        nameEl.style.display = '';
        input.remove();
        if (newName && newName !== currentName) setChatName(activeChatId, newName);
    }
    function cancel() {
        if (done) return; done = true;
        nameEl.style.display = '';
        input.remove();
    }
    input.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); commit(); }
        if (e.key === 'Escape') { e.preventDefault(); cancel(); }
    });
    input.addEventListener('blur', commit);
}

export function deleteCurrentChat() {
    if (activeChatId) deleteChat(activeChatId);
}

const _fmtBytes = (n: number) => n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${(n / 1024).toFixed(1)} KB` : `${n} B`;

// The Chats tab: a full-screen list with one card per chat. Each card shows its turn count, the
// models used and its first/last workspace snapshots (filled in asynchronously), with buttons to
// set the workspace to either state.
function renderChatsDropdown() {
    const el = document.getElementById('chats-dropdown');
    if (!el) return;
    const list = getChatList().slice().reverse();
    // Another tab renaming a chat redraws this list: the filter being typed, and the focus in it, are the reader's and stay
    // (codex 327: the redraw emptied the filter and moved focus to BODY).
    const prevInput = el.querySelector('#chat-search-input') as HTMLInputElement | null;
    const prev = prevInput ? { value: prevInput.value, focused: document.activeElement === prevInput, start: prevInput.selectionStart, end: prevInput.selectionEnd } : null;
    el.innerHTML = '';

    const toolbar = document.createElement('div');
    toolbar.className = 'chats-toolbar';
    const title = document.createElement('span');
    title.className = 'chats-toolbar-title';
    title.textContent = `Chats (${list.length})`;
    const searchInput = document.createElement('input');
    searchInput.type = 'text'; searchInput.placeholder = 'Search chats…';
    searchInput.className = 'chats-search';
    searchInput.id = 'chat-search-input';
    searchInput.title = 'Filter the chats below by name';
    searchInput.oninput = () => _filterChatsDropdown(searchInput.value);
    const importBtn = document.createElement('button');
    importBtn.className = 'ws-action-btn'; importBtn.textContent = '↑ Import';
    importBtn.title = 'Import a chat from a JSON file exported earlier';
    importBtn.onclick = () => importChat();
    // Message-content search was reachable only by its shortcut (hermes report F9).
    const msgSearchBtn = document.createElement('button');
    msgSearchBtn.className = 'ws-action-btn'; msgSearchBtn.textContent = '🔍 Messages';
    msgSearchBtn.title = 'Search the text of every message in every chat (Ctrl/Cmd+Shift+F)';
    msgSearchBtn.onclick = () => (window as any).openMsgSearch?.();
    toolbar.append(title, searchInput, msgSearchBtn, importBtn);
    el.appendChild(toolbar);

    const body = document.createElement('div');
    body.className = 'chats-list';
    el.appendChild(body);

    const restoreFilter = () => {
        if (!prev) return;
        searchInput.value = prev.value;
        if (prev.value) _filterChatsDropdown(prev.value);
        if (prev.focused) { searchInput.focus(); try { searchInput.setSelectionRange(prev.start, prev.end); } catch {} }
    };
    if (!list.length) {
        body.innerHTML = '<div class="chats-empty">No saved chats</div>';
        restoreFilter();
        updateRailRecentChats();
        return;
    }
    const lsByChat = computeStorageUsage().chats;
    for (const chat of list) {
        const item = document.createElement('div');
        item.className = 'chat-list-item chat-card' + (chat.id === activeChatId ? ' current' : '');

        const info = document.createElement('div');
        info.className = 'chat-list-info';
        info.title = 'Open this chat';
        // The whole card opens the chat (on a phone ~70% of it was dead to taps); its buttons keep their own actions.
        item.style.cursor = 'pointer';
        item.onclick = e => { if ((e.target as HTMLElement).closest('button, a, input, textarea, select')) return; activateTab?.('chat'); switchToChat(chat.id); };

        const nameEl = document.createElement('div');
        nameEl.className   = 'chat-list-name';
        nameEl.textContent = chat.name || 'Untitled Chat';

        const metaEl = document.createElement('div');
        metaEl.className = 'chat-list-meta';
        const parts: string[] = [];
        if (chat.createdAt) parts.push('Started ' + fmtTime(chat.createdAt));
        if (chat.lastAt && chat.lastAt !== chat.createdAt) parts.push('Last ' + fmtTime(chat.lastAt));
        const ls = lsByChat.get(chat.id) || 0;
        if (ls) parts.push('LS ' + fmtStorageSize(ls));
        metaEl.textContent = parts.join('  ·  ');
        metaEl.title = 'localStorage: history cache, draft and checkpoints of this chat';

        const detail = document.createElement('div');
        detail.className = 'chat-card-detail';
        detail.textContent = 'Loading details…';
        const snaps = document.createElement('div');
        snaps.className = 'chat-card-snaps';
        info.append(nameEl, metaEl, detail, snaps);
        _fillChatCard(chat.id, detail, snaps);

        const actions = document.createElement('div');
        actions.className = 'chat-list-actions';
        const mk = (cls: string, text: string, tip: string, fn: () => void) => {
            const b = document.createElement('button');
            b.className = cls; b.textContent = text; b.title = tip;
            b.onclick = e => { e.stopPropagation(); fn(); };
            return b;
        };
        actions.append(
            mk('chat-act-btn', '✏', 'Rename this chat', () => promptRenameChat(chat.id)),
            mk('chat-act-btn', '↓', 'Download this chat as JSON (messages, tool calls and results)', () => exportChat(chat.id)),
            mk('chat-act-btn', '📄', 'Download this chat as a readable Markdown file', () => exportChatMarkdown(chat.id)),
            mk('chat-act-btn', '📤', 'Send this chat\'s log to the FreeGent developer for debugging (asks first; API keys are removed)', () => sendChatLog(chat.id)),
            mk('chat-act-btn chat-act-btn-del', '🗑', 'Delete this chat and its checkpoints permanently', () => deleteChat(chat.id)),
        );
        item.append(info, actions);
        body.appendChild(item);
    }
    restoreFilter();
    updateRailRecentChats();
}

// Turn/model counts and start/end snapshots of one chat, loaded after the list is drawn.
async function _fillChatCard(chatId: string, detail: HTMLElement, snaps: HTMLElement) {
    try {
        const stats = await getChatStats(chatId);
        const models = stats.models.length
            ? stats.models.map(m => `${m.model} (${m.steps})`).join(', ')
            : 'none logged';
        detail.textContent = `${stats.turns} turn${stats.turns === 1 ? '' : 's'}  ·  Models: ${models}`;
        detail.title = 'Turns = messages you sent. Models lists each model used with its number of LLM steps.';
    } catch { detail.textContent = 'Details unavailable'; }
    // The snapshot summary replays the first and last workspace copy of the chat (full deltas): for 320 chats that was 40 MB read on every redraw of the list. It is read when the
    // card comes into view, as the details are only worth reading for cards a person can see (codex N10).
    if (typeof IntersectionObserver === 'function' && snaps.isConnected !== false) {
        const io = new IntersectionObserver(entries => { if (entries.some(e => e.isIntersecting)) { io.disconnect(); void _fillChatSnapshots(chatId, snaps); } });
        io.observe(snaps);
        return;
    }
    await _fillChatSnapshots(chatId, snaps);
}

async function _fillChatSnapshots(chatId: string, snaps: HTMLElement) {
    try {
        const info = typeof getChatSnapshotInfo === 'function' ? await getChatSnapshotInfo(chatId) : null;
        if (!info) { snaps.textContent = 'No workspace snapshots for this chat.'; return; }
        const c = info.changes;
        const row = (label: string, snap: any, tip: string, which: string) => {
            const r = document.createElement('div');
            r.className = 'chat-snap-row';
            const t = document.createElement('span');
            t.textContent = `${label}: ${snap.files} file${snap.files === 1 ? '' : 's'}, ${_fmtBytes(snap.bytes)} · ${fmtTime(snap.ts)}`;
            const btn = document.createElement('button');
            btn.className = 'ws-action-btn';
            btn.textContent = `⟲ Reset workspace to ${which}`;
            btn.title = tip;
            btn.onclick = async e => {
                e.stopPropagation();
                if (!confirm(`Replace the current workspace files with the ${which} state of this chat (${snap.files} files)? Files created since will be removed.`)) return;
                if (await restoreChatWorkspace(chatId, snap.ckptId)) btn.textContent = '✓ Workspace reset';
            };
            r.append(t, btn);
            return r;
        };
        snaps.append(
            row('Start', info.start, 'Replace the workspace files with how they were when this chat\'s first message was sent (asks to confirm)', 'start'),
            row('End', info.end, 'Replace the workspace files with how they were after this chat\'s last turn (asks to confirm)', 'end'),
        );
        const ch = document.createElement('div');
        ch.className = 'chat-snap-changes';
        ch.textContent = `Start → end: ${c.added} added, ${c.modified} modified, ${c.deleted} deleted`;
        ch.title = 'File changes between the starting and ending snapshots';
        snaps.append(ch);
    } catch { snaps.textContent = 'Snapshots unavailable'; }
}

// Render the 2 most recent chat titles directly in the left rail, below the Chats button.
export function updateRailRecentChats() {
    const el = document.getElementById('rail-recent-chats');
    if (!el) return;
    const recent = getChatList().slice().reverse();
    el.innerHTML = '';
    for (const chat of recent) {
        const isActive    = chat.id === activeChatId;
        const isStreaming = isActive && agentStreaming;
        const btn = document.createElement('button');
        btn.className = 'rail-btn rail-recent-chat'
            + (isActive    ? ' active'    : '')
            + (isStreaming ? ' streaming' : '');
        btn.title = chat.name || 'Untitled Chat';
        btn.onclick = () => { activateTab?.('chat'); switchToChat(chat.id); };
        const span = document.createElement('span');
        span.className = 'rail-label';
        span.textContent = chat.name || 'Untitled Chat';
        btn.appendChild(span);
        el.appendChild(btn);
    }
}

// The Chats tab replaced the sliding sidebar; these names stay because the rail and shortcuts call them.
export function toggleChatsDropdown() {
    activateTab?.('chats');
}


// Tell the user why a chat click did nothing; the guards below used to return in silence, which on
// a tablet looked like the other chats were dead.
function _chatSwitchRefused(why: string) {
    console.info('[chats] switch refused:', why);
    _chatToast(why);
}
function _chatToast(why: string) {
    try {
        const el = document.getElementById('runner-status');
        if (el) el.textContent = why;
        // Non-blocking toast (alert() would stall a task run on a tablet).
        document.getElementById('fg-chat-toast')?.remove();
        const t = document.createElement('div');
        t.id = 'fg-chat-toast';
        t.textContent = why;
        t.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);max-width:90vw;padding:10px 14px;'
            + 'background:#222;color:#fff;border-radius:8px;font:14px/1.3 system-ui,sans-serif;z-index:2147483000;box-shadow:0 2px 12px rgba(0,0,0,.4)';
        document.body.appendChild(t);
        setTimeout(() => t.remove(), 4000);
    } catch {}
}

// A chat the session store could not save (session-store.ts): said once a minute, with what to do about it.
let _saveFailedAt = 0;
if (typeof window !== 'undefined') window.addEventListener('fg-save-failed', () => {
    if (Date.now() - _saveFailedAt < 60_000) return;
    _saveFailedAt = Date.now();
    _chatToast('This chat could not be saved in the browser (storage full or blocked). Export it (Chats → ↓) before you close the tab.');
});

// Read-only view of another chat while a turn runs. The running chat keeps the live history, the
// message list and the composer (all hidden meanwhile, still updating), so only that chat can start
// or steer a turn; this view renders the other chat's saved messages and sends nothing.
let _viewingChatId: string | null = null;

// A turn (or the task runner) is still running in the chat that owns the composer.
function _turnRunning(): boolean {
    return !!agentStreaming || (typeof isRunnerRunning === 'function' && !!isRunnerRunning());
}

// The viewer's Stop must only ever stop. It used to click the hidden main action button, which becomes
// Send once the run has ended, so a later click submitted the owner chat's unsent draft and files
// (codex report 8, cases 281/282/296). Called when a run ends: the bar stops claiming one is running.
export function refreshChatViewer() {
    const viewer = document.getElementById('fg-chat-viewer');
    if (!viewer || _turnRunning()) return;
    viewer.querySelector('#fg-chat-viewer-stop')?.remove();
    const label = viewer.querySelector('.fg-chat-viewer-bar span');
    if (label) label.textContent = `${(label.textContent || '').split(' — ')[0]} — the turn has finished. Go back to the chat to continue.`;
}

// A paused task's question, shown in the viewer: the composer is hidden while another chat is viewed, and the runner's reply box is on the
// Tasks tab, so a user on the Chat tab had nowhere to answer and nothing said where (autopilot exploration AE-22, 2026-10-28).
// `reason` null removes it (the run went on or stopped).
export function chatViewerShowQuestion(reason: string | null) {
    const viewer = document.getElementById('fg-chat-viewer');
    const old = viewer?.querySelector('.fg-chat-viewer-question') as HTMLElement | null;
    if (old && reason && old.dataset.reason === reason) return;   // the same question: keep what is being typed
    old?.remove();
    if (!viewer || !reason) return;
    const row = document.createElement('div');
    row.className = 'fg-chat-viewer-question';
    row.dataset.reason = reason;
    const text = document.createElement('span');
    text.textContent = `The running task is waiting for you: ${reason}`;
    const input = document.createElement('textarea');
    input.rows = 2;
    input.placeholder = 'Your answer to the task';
    input.setAttribute('aria-label', 'Answer to the running task');
    const send = document.createElement('button');
    send.className = 'ws-action-btn';
    send.textContent = 'Send answer';
    const submit = () => {
        const val = input.value.trim();
        if (!val) { input.focus(); return; }
        (window as any).runnerSendUnblockWith?.(val);
        closeChatViewer();
    };
    send.onclick = submit;
    input.addEventListener('keydown', (e: KeyboardEvent) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    row.append(text, input, send);
    viewer.querySelector('.fg-chat-viewer-bar')?.after(row);
    try { input.focus(); } catch {}
}

export function closeChatViewer() {
    _viewingChatId = null;
    document.body.classList.remove('fg-viewing-other');
    document.getElementById('fg-chat-viewer')?.remove();
}

async function viewChatReadOnly(id: string) {
    const chat = getChatList().find((c: any) => c.id === id);
    const active = getChatList().find((c: any) => c.id === activeChatId);
    const msgs = getMessagesEl();
    if (!msgs?.parentElement) { _chatSwitchRefused('Can\'t open this chat while a reply is running.'); return; }
    closeChatViewer();
    _viewingChatId = id;
    const viewer = document.createElement('div');
    viewer.id = 'fg-chat-viewer';
    const bar = document.createElement('div');
    bar.className = 'fg-chat-viewer-bar';
    const label = document.createElement('span');
    label.textContent = `Viewing "${chat?.name || 'Untitled Chat'}" (read-only) — a turn is running in "${active?.name || 'the current chat'}", so no new turn can start here.`;
    const back = document.createElement('button');
    back.className = 'ws-action-btn';
    back.textContent = 'Back to running chat';
    back.title = 'Close this read-only view and return to the chat that is running';
    back.onclick = closeChatViewer;
    // The composer (and its Stop button) is hidden while another chat is shown; the running turn must stay stoppable.
    const stop = document.createElement('button');
    stop.className = 'ws-action-btn';
    stop.id = 'fg-chat-viewer-stop';
    stop.textContent = 'Stop';
    stop.title = 'Stop the running turn';
    stop.onclick = () => { if (_turnRunning()) (window as any).stopNow?.(); else refreshChatViewer(); };
    bar.append(label, stop, back);
    const body = document.createElement('div');
    body.className = 'fg-chat-viewer-body';
    viewer.append(bar, body);
    msgs.parentElement.insertBefore(viewer, msgs.nextSibling);
    document.body.classList.add('fg-viewing-other');
    let saved: any = null;
    try { saved = await _loadHtml(id); } catch {}
    if (_viewingChatId !== id) return;   // closed or another chat opened meanwhile
    if (saved && saved !== _STALE_SNAPSHOT) {
        body.innerHTML = saved;
        // Saved markup is inert: drop live-state leftovers and the interactive hooks it can't carry.
        body.querySelectorAll('.seq-selected-detail, .seq-live-detail').forEach(el => { el.innerHTML = ''; });
        body.querySelectorAll('.agent-ckpt-row, .agent-ckpt-group').forEach(el => el.remove());
        body.querySelectorAll('[id]').forEach(el => el.removeAttribute('id'));
    } else {
        body.textContent = 'No saved messages in this chat.';
    }
    body.scrollTop = body.scrollHeight;
    chatViewerShowQuestion((window as any).getRunnerPauseReason?.() ?? null);   // opened while a task already waits for an answer
}

async function switchToChat(id: any, force = false) {
    if (id === activeChatId && !force) { closeChatViewer(); return; }
    const runnerOther = typeof isRunnerRunning === 'function' && isRunnerRunning()
        && id !== (typeof getRunnerChatId === 'function' ? getRunnerChatId() : null);
    if (agentStreaming || runnerOther) { await viewChatReadOnly(id); return; }
    closeChatViewer();
    // Not when another tab has saved this chat since: this tab's copy is the stale one (code review CR-04), as in newChat().
    if (!force && !chatChangedElsewhere()) saveHistory();   // a forced reload replaces a stale copy: saving it would overwrite the newer one
    if (!force) {
        (window as any)._flushDraft?.();            // the composer text belongs to the chat being left
        (window as any).parkPendingAttachments?.(activeChatId);                       // so do its pending attachments: parked per chat
        if (typeof clearImageAttachments === 'function') clearImageAttachments();
    }
    setActiveChatId(id);
    setSessionToolFilter?.(null);   // tools the keyword matcher added for the chat being left are not this chat's (codex R551)
    const endLoad       = beginChatLoad(id);
    const mySeq         = _loadSeq;   // beginChatLoad counted this switch
    localStorage.setItem(KEYS.ACTIVE_CHAT, id);
    setChatHistory([]);
    setLastProvider('');
    setLastUserMessageText('');
    if (typeof clearMainAgentRole === 'function') clearMainAgentRole(false);   // not persisted: activeChatId is the chat being opened now, whose saved role the next line reads (as at start-up, init.ts)
    if (typeof restoreRoleForChat === 'function') restoreRoleForChat(id);
    const msgs = getMessagesEl();
    if (msgs) msgs.innerHTML = '';
    // The composer shows this chat's draft from the start. Restored only after the load it replaced whatever was typed
    // meanwhile, and the old chat's text stayed in the box to be saved under this chat's ID (cases 276/278).
    window._restoreDraft?.(id);
    let loaded = false, restored = false;
    try {
        // The messages on screen are the saved markup (localStorage, else IndexedDB); they do not depend on the history or
        // the turn log, which come from the session store and can take a second. They are drawn first, and the two reads run
        // meanwhile, so opening a chat never shows an empty view while the store answers.
        const historyP = loadChatHistory(id, mySeq);
        // Restore the per-chat turn log alongside the LLM history so the log viewer and exports
        // reflect the exact session history, not just what survived in the ephemeral sessionStorage.
        // A storage failure here must not abandon the switch half-done (chat id changed, view blank,
        // composer left disabled): the chat opens with whatever loaded.
        const logP = Promise.resolve().then(() => loadChatLog?.(id)).catch(e => console.warn('[switchToChat] log restore failed:', (e as any)?.message));
        try { restored = await restoreChatMessages(id, mySeq); } catch (e) { console.warn('[switchToChat] message restore failed:', (e as any)?.message); }
        loaded = await historyP;
        await logP;
    } finally {
        endLoad();
    }
    // Guard: if another chat switch (or createNewChat) fired during the async restore,
    // this switchToChat is now stale — don't touch UI or state further.
    if (activeChatId !== id || _loadSeq !== mySeq) return;
    (window as any).refreshGoalStatus?.();   // a /goal left over from an earlier visit is shown (paused) in the chat that is now open
    setTimeout(() => (window as any)._processQueue?.(), 0);   // a message parked for this chat while another was open can run now (codex M11)
    if (!restored && loaded) renderHistoryFallback();
    updateChatNameBar();
    updateRailRecentChats();
    updateTokenLabel();
    setInputState(true);
    (window as any).restoreParkedAttachments?.(id);
    (window as any).resumePendingReads?.(id);   // the attachments chosen in this chat before leaving it
}

async function deleteChat(id: any) {
    // Deleting the chat a turn is running in: stop it first. Left running, the turn kept an ownerless history (activeChatId null)
    // and the next message was answered but never saved (codex PW-05).
    if (id === activeChatId && (await (window as any).stopTurnAndWait?.({ onlyOpenChat: true })) === false) return;
    const list = getChatList().filter((c: any) => c.id !== id);
    saveChatList(list);
    clearChatStorage(id);
    (window as any).msgQueue?.dropChat?.(id); setTimeout(() => (window as any)._processQueue?.(), 0);   // its queued messages would sit at the head and hold back the other chats'
    if (id === activeChatId) {
        setActiveChatId(null);
        if (list.length > 0) {
            await switchToChat(list[list.length - 1].id);   // awaited: the dropdown below and the next deletion see the chat that is open
        } else {
            createNewChat();
        }
    }
    renderChatsDropdown();
}

// Three-band check for autoNameChat: reject model outputs that echo the instruction
// or are too long to be a real title.  Used by validateOutput (step-validator.ts).
const _NAME_ECHO_RE = /^(the (user|context|assistant|conversation|exchange|following)|this (is|seems|looks|session)|based on|since (there|the)|it (looks|seems|appears)|i (see|notice|would|think|can)|looking at|given the|from the|here'?s?|next message|we (need|have|should|can)|you (need|want|should)|to (predict|generate|output|complete|determine))/i;
const _NAME_CHECKS = [{
    name: 'meta-echo',
    re_pass: (t: string) => t.split(/\s+/).length <= 8 && !_NAME_ECHO_RE.test(t),
    re_fail: (t: string) => t.split(/\s+/).length > 8  ||  _NAME_ECHO_RE.test(t),
    llmPrompt: 'Is this text a meta-commentary or rephrasing of a task instruction rather than a proper short chat title? Answer YES if it is not a valid title.',
}];

export async function autoNameChat(chatId: any, firstUserMessage: any) {
    if (!firstUserMessage || !chatId) return;
    // Immediately set a draft name from the first words — guarantees naming even if the API call fails.
    const draft = firstUserMessage.trim().replace(/\s+/g, ' ').split(' ').slice(0, 7).join(' ');
    const draftName = draft.length > 60 ? draft.slice(0, 60) + '…' : draft;
    setChatName(chatId, draftName);
    // The title arrives seconds later; a name the user typed in between is theirs (codex report 8, cases 288/297).
    // Only a chat still carrying the draft name this call set is given the generated one (deleted chats: not at all).

    if (typeof isUtilityDisabled === 'function' && isUtilityDisabled()) return;
    const msg = `Chat title (2-5 words, no punctuation): "${firstUserMessage.slice(0, 200)}"`;
    // Explicit utility endpoint: this is a lightweight UI call, not a worker/reasoning task.
    // Falls back to firstFreeEndpoint when no utility model is configured.
    const _uep = typeof utilityEndpoint === 'function' ? utilityEndpoint() : null;
    // Runs in parallel with the chat turn: pass a no-op handle so these calls don't attach
    // themselves as steps to the streaming response (callLLMComplete's default). Both the
    // title call and the validation judge use the utility endpoint, not the main model.
    const _llm = (p: string, o: any) => callLLMComplete(p, { endpoint: _uep, allowPartial: true, ...o }, NULL_TASK_HANDLE);
    const title = lease('title', { chat: chatId, check: () => getChatList().find((c: any) => c.id === chatId)?.name === draftName });
    try {
        let name: string | null = await _llm(msg, { temperature: 0.3, maxTokens: 16, maxAttempts: 3 });
        if (name) {
            name = name.replace(/^["'\s]+|["'\s]+$/g, '').trim();
            if (name.length > 60) return; // definitely not a title
            // Three-band validation: fast regex for clear cases, LLM for ambiguous middle.
            const fired = typeof validateOutput === 'function'
                ? await validateOutput(name, _NAME_CHECKS, { llm: typeof callLLMComplete === 'function' ? _llm : null })
                : (_NAME_ECHO_RE.test(name) || name.split(/\s+/).length > 8) || null;
            if (!fired && title.valid()) setChatName(chatId, name);
        }
    } catch (e: any) { console.warn('[autoNameChat]', e.message); }
    finally { title.finish(); }
}

// ── Chat search (Cmd+K) ───────────────────────────────────────────────────

export function _filterChatsDropdown(query: string) {
    const el = document.getElementById('chats-dropdown');
    if (!el) return;
    const q = query.trim().toLowerCase();
    const items = el.querySelectorAll('.chat-list-item');
    items.forEach((item: Element) => {
        const name = (item.querySelector('.chat-list-name') as HTMLElement | null)?.textContent ?? '';
        (item as HTMLElement).style.display = (!q || name.toLowerCase().includes(q)) ? '' : 'none';
    });
}

// Open the chats dropdown and focus the search box (Cmd/Ctrl+K).
export function focusChatSearch() {
    activateTab?.('chats');
    setTimeout(() => {
        const inp = document.getElementById('chat-search-input') as HTMLInputElement | null;
        inp?.focus();
        inp?.select();
    }, 30);
}

// ── Message content search ─────────────────────────────────────────────────

// A chat's history for search: in memory for the active chat, else the localStorage cache,
// else IndexedDB (only recent chats are cached — see _CACHED_CHATS).
// A read that fails throws (twice: a failed read is often a moment, not a state), so the caller can tell "no history" from "not read".
async function _historyForSearch(id: string): Promise<any[] | null> {
    if (id === activeChatId) { const live = getChatHistory(); if (live.length) return live; }
    const raw = localStorage.getItem(chatKey.oh(id));
    if (raw) { try { const cached = JSON.parse(raw); if (Array.isArray(cached)) return cached; } catch {} }   // a cache of another shape is no copy: the store is read (codex A22)
    if (typeof sessionLoadHistoryStrict !== 'function') return (await sessionLoadHistory?.(id)) ?? null;
    try { return await sessionLoadHistoryStrict(id); } catch { return await sessionLoadHistoryStrict(id); }
}

// Search all chat histories for messages containing `query`.
// Returns up to 30 results sorted newest-first with an HTML excerpt snippet. `opts.current` says the search is still wanted (a newer keystroke
// ends it between two chats); `opts.onUnreadable` gets the number of chats whose history could not be read, so "No results" is not claimed for them.
export async function searchMessages(query: string, opts: { current?: () => boolean; onUnreadable?: (n: number) => void } = {}): Promise<any[]> {
    const q = query.trim();
    if (!q) return [];
    // The match and the highlight both come from one case-insensitive expression run on the original text, so offsets always refer to
    // what is shown (lowercasing a copy changes lengths for some letters, e.g. Turkish İ, and shifted the excerpt away from the match).
    const safeQ = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    let re: RegExp;
    try { re = new RegExp(safeQ, 'iu'); } catch { re = new RegExp(safeQ, 'i'); }
    // Newest chats first, so the 30-result cap keeps the 30 most recent matches rather than the 30 first created.
    const list = [...getChatList()].sort((a: any, b: any) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
    const results: any[] = [];
    let unreadable = 0;
    for (const chat of list) {
        if (opts.current && !opts.current()) break;
        let history: any[] | null = null;
        try { history = await _historyForSearch(chat.id); } catch { unreadable++; }
        if (opts.current && !opts.current()) break;
        if (!history) continue;
        for (const msg of history) {
            const content = typeof msg?.content === 'string' ? msg.content
                : Array.isArray(msg?.content) ? msg.content.filter((c: any) => c?.type === 'text').map((c: any) => c.text).join(' ')
                : '';
            if (!content) continue;
            const m = re.exec(content);
            if (!m) continue;
            let start = Math.max(0, m.index - 60);
            let end   = Math.min(content.length, m.index + m[0].length + 80);
            // Do not cut a surrogate pair in half at either end of the excerpt.
            const isLow = (i: number) => { const c = content.charCodeAt(i); return c >= 0xdc00 && c <= 0xdfff; };
            if (start > 0 && isLow(start)) start--;
            if (end < content.length && isLow(end)) end++;
            const raw = (start > 0 ? '…' : '') + content.slice(start, end) + (end < content.length ? '…' : '');
            // Split the raw text on the query, then escape each piece: matching escaped text would
            // miss queries containing & < > " and could hit inside entities (e.g. "amp" in &amp;).
            const reAll = new RegExp(`(${safeQ})`, re.flags + 'g');
            const excerptHtml = raw.split(reAll)
                .map((part, i) => i % 2 ? `<mark>${escapeHtml(part)}</mark>` : escapeHtml(part)).join('');
            results.push({ chatId: chat.id, chatName: chat.name, role: msg.role, excerptHtml, lastAt: chat.lastAt ?? 0 });
            break; // one match per chat per search
        }
        if (results.length >= 30) break;
    }
    if (unreadable) opts.onUnreadable?.(unreadable);
    return results;
}

// ── Window bridge ─────────────────────────────────────────────────────────

// Window bridge for classic scripts and inline handlers (ESM migration).
Object.assign(window, { reloadChatIfChangedElsewhere, chatChangedElsewhere, getChatList, clearChatStorage, evictOldChatCaches, updateChatMetaLastAt, saveHistory, loadChatHistory, renderHistoryFallback, setChatName, deleteCurrentChat, renderChatsDropdown, switchToChat, closeChatViewer, refreshChatViewer, chatViewerShowQuestion, isChatLoading, beginChatLoad, whenChatReady, chatLoadSeq, autoNameChat, searchMessages, updateRailRecentChats });
Object.assign(window, { saveChatList });   // the TUI reads it through an alias (g.saveChatList?.())

// Attach the inline-rename click handler programmatically so it works even if
// the inline onclick fires before the window bridge is seen by the browser.
document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('chat-name-display')
        ?.addEventListener('click', startInlineRenameCurrentChat);
});
