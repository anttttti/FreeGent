// session-store.js — SessionStore adapter interface + injection point.
// Mirrors workspace.ts's `_wa`/setWorkspaceAdapter() pattern (see agentListFiles etc.)
// for chat/message/turn-log/worker-run persistence.
import { chatKey } from './storage-keys.js';
//
// Write calls are fire-and-forget: a broken adapter must never break the primary
// localStorage-backed behavior. Read calls (sessionLoadChatList, sessionLoadHistory) are
// async and return null/[] when no adapter is injected, letting callers fall back to
// localStorage. In the browser the IndexedDB adapter (idb-session-adapter.ts) is injected; in Node/headless,
// NodeSqliteAdapter is injected by the headless runner.
//
// With no adapter injected (setSessionStore never called), write functions are no-ops and
// read functions return empty results — behavior is unchanged from before this file existed.

export interface SessionStoreAdapter {
    syncChatList(list: Array<{id: string; name: string; createdAt: number; lastAt: number}>): Promise<void>;
    deleteChat(id: string): Promise<void>;
    setChatRole(id: string, role: string | null): Promise<void>;
    replaceMessages(chatId: string, history: any[]): Promise<void>;
    compactHistory(chatId: string, preHistory: any[], postHistory: any[]): Promise<void>;
    saveRawMessage(chatId: string, entry: any): Promise<void>;
    logTurn(record: any): Promise<void>;
    loadChatList(): Promise<Array<{id: string; name: string; createdAt: number; lastAt: number}>>;
    loadHistory(chatId: string): Promise<any[] | null>;
    // Optional (IDBSessionAdapter). An adapter that reads raw captures / turn logs back
    // takes over their storage: the localStorage copies are then skipped (see sessionHas).
    loadRawMessages?(chatId: string): Promise<any[]>;
    pruneRawFrom?(chatId: string, sinceMs: number): Promise<void>;
    loadTurnLog?(chatId: string, limit: number): Promise<any[]>;
    pruneTurnLogFrom?(chatId: string, sinceMs: number): Promise<void>;
    saveCheckpointAttachments?(id: string, data: { images: any[]; files: any[] }): Promise<void>;
    loadCheckpointAttachments?(id: string): Promise<{ images: any[]; files: any[] } | null>;
    deleteCheckpointAttachments?(ids: string[]): Promise<void>;
}

let _store: SessionStoreAdapter | null = null;

function setSessionStore(s: SessionStoreAdapter | null) { _store = s; }

// True when the injected adapter implements `method`. Callers use it to decide whether a
// localStorage copy is still needed (browser IDB adapter: no; no adapter / SQLite: yes).
function sessionHas(method: keyof SessionStoreAdapter): boolean {
    return !!_store && typeof _store[method] === 'function';
}

function _safeCall(method, ...args) {
    if (!_store) return;
    try {
        const p = _store[method]?.(...args);
        if (p?.catch) p.catch(e => console.warn(`[session-store] ${method} failed:`, e?.message));
    } catch (e) { console.warn(`[session-store] ${method} failed:`, e?.message); }
}

async function _asyncCall<T>(method: string, ...args: any[]): Promise<T | null> {
    if (!_store || typeof _store[method] !== 'function') return null;
    try { return await _store[method](...args) as T; }
    catch (e) { console.warn(`[session-store] ${method} failed:`, (e as any)?.message); return null; }
}

// ── Chats ───────────────────────────────────────────────────────────────────

// list: [{id, name, createdAt, lastAt}, ...] — same shape chat-state.js's getChatList() returns.
function sessionSyncChatList(list) { _safeCall('syncChatList', list); }
function sessionDeleteChat(id)     { _enqueueChatOp(id, { kind: 'delete' }); }
export function sessionSetChatRole(id, role) { _safeCall('setChatRole', id, role); }

// ── Messages ────────────────────────────────────────────────────────────────

// Whole-blob replace semantics, matching chat-state.js's saveHistory() (one JSON blob per chat).
// Resolves true once the store accepted the write, false if there is no adapter or it failed —
// chat-state only drops a chat's localStorage copy after a true.
// Everything that changes one chat's stored history goes through one queue, one operation at a time, in the order it was asked for: a save, a compaction
// (which seals the generation and opens the next) and a deletion. Run apart, the adapter's compaction and save both chose "the current generation" before
// either wrote, so one overwrote the other's sealed history (codex R107), and a save queued behind a deletion recreated the chat it had removed (R108).
// Saves queued behind another operation are merged: the newest history is the one that is written, and the older callers get its result (opencode §13).
type _ChatOp =
    | { kind: 'save'; history: any; waiters: Array<(ok: boolean) => void> }
    | { kind: 'compact'; pre: any; post: any }
    | { kind: 'delete' };
const _chatOps = new Map<string, { active: boolean; queue: _ChatOp[] }>();
// A save or compaction the store could not write: said to the person once (chat-state.ts listens), not only logged (R52a-1, R52a-2).
function _announceSaveFailed(chatId: string, e: any): void {
    try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('fg-save-failed', { detail: { chatId, error: String(e?.message ?? e).slice(0, 120) } })); } catch {}
}

function _enqueueChatOp(chatId: string, op: _ChatOp): void {
    if (!_store) return;
    let st = _chatOps.get(chatId);
    if (!st) { st = { active: false, queue: [] }; _chatOps.set(chatId, st); }
    // Nothing ahead of a compaction or a deletion for this chat: the adapter takes it at once. Its transactions are atomic and IndexedDB runs overlapping ones
    // in the order they were created, so only an operation that has to wait for an earlier save needs the queue.
    if (op.kind !== 'save' && !st.active && !st.queue.length) {
        _chatOps.delete(chatId);
        const method = op.kind === 'compact' ? 'compactHistory' : 'deleteChat';
        try {
            const p = op.kind === 'compact' ? (_store as any)?.compactHistory?.(chatId, op.pre, op.post) : (_store as any)?.deleteChat?.(chatId);
            if (p?.catch) p.catch((e: any) => { console.warn(`[session-store] ${method} failed:`, e?.message); if (op.kind === 'compact') _announceSaveFailed(chatId, e); });
        } catch (e: any) { console.warn(`[session-store] ${method} failed:`, e?.message); if (op.kind === 'compact') _announceSaveFailed(chatId, e); }
        return;
    }
    if (op.kind === 'save') {
        const last = st.queue[st.queue.length - 1];
        if (last?.kind === 'save') { last.history = op.history; last.waiters.push(...op.waiters); }
        else st.queue.push(op);
    } else {
        // A deletion makes the saves still waiting for the chat pointless: they end with false instead of bringing it back.
        if (op.kind === 'delete') for (const q of st.queue) if (q.kind === 'save') for (const w of q.waiters) w(false);
        if (op.kind === 'delete') st.queue = st.queue.filter(q => q.kind !== 'save');
        st.queue.push(op);
    }
    if (!st.active) void _pumpChatOps(chatId, st);
}
function sessionSaveHistory(chatId, history): Promise<boolean> {
    if (!_store || typeof _store.replaceMessages !== 'function') return Promise.resolve(false);
    return new Promise<boolean>(resolve => _enqueueChatOp(chatId, { kind: 'save', history, waiters: [resolve] }));
}
async function _pumpChatOps(chatId: string, st: { active: boolean; queue: _ChatOp[] }): Promise<void> {
    st.active = true;
    try {
        while (st.queue.length) {
            const op = st.queue.shift()!;
            if (op.kind === 'save') {
                let ok = false;
                try { await _store!.replaceMessages(chatId, op.history); ok = true; }
                catch (e: any) {
                    console.warn('[session-store] replaceMessages failed:', e?.message);
                    // The chat is not saved in the session store (a full IndexedDB, a blocked one): the person hears of it, once (R52a-1: it was a console line only).
                    _announceSaveFailed(chatId, e);
                }
                for (const w of op.waiters) w(ok);
            } else {
                const method = op.kind === 'compact' ? 'compactHistory' : 'deleteChat';
                try {
                    const fn = (_store as any)?.[method];
                    if (typeof fn === 'function') await (op.kind === 'compact' ? fn.call(_store, chatId, op.pre, op.post) : fn.call(_store, chatId));
                } catch (e: any) {
                    console.warn(`[session-store] ${method} failed:`, e?.message);
                    // A compaction whose seal could not be written is announced like a failed save (R52a-2); a failed delete is not the person's data at risk.
                    if (op.kind === 'compact') _announceSaveFailed(chatId, e);
                }
            }
        }
    } finally { st.active = false; if (!st.queue.length) _chatOps.delete(chatId); }
}

// Compaction lineage (net-new — no legacy behavior to preserve, adapter-only like worker runs).
// Seals the chat's current generation with the FULL pre-compaction history and opens a new
// generation with the post-compaction result — same chat_id, so the chat list/UI sees nothing
// different (Hermes Agent's session-lineage model, minus the visible child session). See
// NodeSqliteAdapter.compactHistory() for why sealing happens here rather than relying on a
// regular save having already captured the pre-compaction state.
export function sessionCompactHistory(chatId, preHistory, postHistory) { _enqueueChatOp(chatId, { kind: 'compact', pre: preHistory, post: postHistory }); }

// ── Turn log ────────────────────────────────────────────────────────────────

function sessionLogTurn(record) { _safeCall('logTurn', record); }
async function sessionLoadTurnLog(chatId: string, limit: number): Promise<any[]> {
    return (await _asyncCall<any[]>('loadTurnLog', chatId, limit)) ?? [];
}
function sessionPruneTurnLogFrom(chatId: string, sinceMs: number) { _safeCall('pruneTurnLogFrom', chatId, sinceMs); }

// ── Checkpoint attachments (adapter-only; agent-core.ts keeps them in localStorage otherwise) ──

async function sessionSaveCheckpointAttachments(id: string, data: { images: any[]; files: any[] }): Promise<boolean> {
    if (!sessionHas('saveCheckpointAttachments')) return false;
    try { await _store!.saveCheckpointAttachments!(id, data); return true; }
    catch (e) { console.warn('[session-store] saveCheckpointAttachments failed:', (e as any)?.message); return false; }
}
async function sessionLoadCheckpointAttachments(id: string): Promise<{ images: any[]; files: any[] } | null> {
    return _asyncCall('loadCheckpointAttachments', id);
}
function sessionDeleteCheckpointAttachments(ids: string[]) { if (ids.length) _safeCall('deleteCheckpointAttachments', ids); }

// ── Raw captures (net-new) ─────────────────────────────────────────────────────
// Audit log for content that would otherwise be silently lost — fn-tag tool-call text before
// parseFnTagCalls strips it (llm-loops.js), tool results before truncateResultForHistory
// shortens them (history.js). Unlike everything above, this gets a REAL localStorage fallback,
// not a no-op: there's no pre-existing legacy implementation to fall through to, and the whole
// point is that it stays explorable (export, future UI) even without a SessionStore adapter
// injected, per the design discussion — SQLite when available (queryable for benchmarking/
// debugging), a capped localStorage log otherwise. An adapter that can read captures back
// (IndexedDB in the browser) replaces the localStorage log: captures can be large blobs, and
// one log per chat filled localStorage.

const _RAW_CAP = 100; // smaller than convo-log's 200 — raw captures can be large blobs

export function sessionSaveRawMessage(chatId, entry) {
    if (!chatId) return;
    _safeCall('saveRawMessage', chatId, entry);
    if (sessionHas('loadRawMessages')) return;
    try {
        const key = chatKey.raw(chatId);
        let list: any[] = []; try { const v = JSON.parse(localStorage.getItem(key) || '[]'); if (Array.isArray(v)) list = v; } catch {}   // a damaged blob starts over: it blocked every later capture (R128c1-1)
        list.push({ ts: Date.now(), ...entry });
        if (list.length > _RAW_CAP) list.splice(0, list.length - _RAW_CAP);
        localStorage.setItem(key, JSON.stringify(list));
    } catch (e) {
        // Quota errors are expected in long sessions — don't spam the console. By name: under jsdom (the TUI and fg-run) the error is not an instance of Node's DOMException.
        if (e?.name !== 'QuotaExceededError')
            console.warn('[session-store] raw capture localStorage fallback failed:', e?.message);
    }
}

async function sessionLoadRawMessages(chatId): Promise<any[]> {
    const fromStore = await _asyncCall<any[]>('loadRawMessages', chatId);
    if (fromStore?.length) return fromStore;
    try { return JSON.parse(localStorage.getItem(chatKey.raw(chatId)) || '[]'); }
    catch { return []; }
}

// Drops raw captures for this chat at/after a checkpoint's creation time — the raw-capture
// counterpart to convo-log.js's pruneConvoLogFrom, called on Rewind/Rerun for the same reason.
// ── Read methods ───────────────────────────────────────────────────────────────
// Return data from the adapter when one is injected; empty results otherwise.
// Callers (init.ts, chat-state.ts) fall back to localStorage when these return null/[].

async function sessionLoadChatList(): Promise<{id: string; name: string; createdAt: number; lastAt: number}[]> {
    return (await _asyncCall<{id: string; name: string; createdAt: number; lastAt: number}[]>('loadChatList')) ?? [];
}

async function sessionLoadHistory(chatId: string): Promise<any[] | null> {
    return _asyncCall<any[]>('loadHistory', chatId);
}
/** Like sessionLoadHistory, but a read that fails throws: null then means "the store has no history for this chat", not "the read did not work". A backup must tell them apart. */
export async function sessionLoadHistoryStrict(chatId: string): Promise<any[] | null> {
    if (!_store || typeof _store.loadHistory !== 'function') return null;
    return (await _store.loadHistory(chatId)) ?? null;
}

function sessionPruneRawFrom(chatId: string, sinceMs: number): void {
    if (!chatId) return;
    _safeCall('pruneRawFrom', chatId, sinceMs);
    try {
        const key = chatKey.raw(chatId);
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        const pruned = list.filter((e: { ts?: number }) => (e.ts ?? 0) < sinceMs);
        if (pruned.length !== list.length) localStorage.setItem(key, JSON.stringify(pruned));
    } catch (e) { console.warn('[session-store] raw prune failed:', e?.message); }
}

// Source records the destination does not hold yet, matched one for one (two identical records need
// two destination rows).
function _missingFrom(source: any[], dest: any[], key: (r: any) => string): any[] {
    const have = new Map<string, number>();
    for (const r of dest) have.set(key(r), (have.get(key(r)) ?? 0) + 1);
    return source.filter(r => {
        const n = have.get(key(r)) ?? 0;
        if (n > 0) { have.set(key(r), n - 1); return false; }
        return true;
    });
}

// One-time move, after an adapter that reads logs back is injected: per-chat turn logs and raw
// captures that earlier versions kept in localStorage go to the adapter, then leave localStorage.
// The adapter has mirrored both all along, so a chat it already has rows for is only cleared. A
// destination that holds fewer rows than the source is a partly finished migration (or newer rows
// written beside it), not a finished one: the missing records are copied before the source goes.
async function sessionMigrateLocalStorage(): Promise<void> {
    if (!sessionHas('loadTurnLog') || !sessionHas('loadRawMessages')) return;
    const keys: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && /^fg_chat_.+_(log|raw)$/.test(k)) keys.push(k);
    }
    for (const key of keys) {
        const m = /^fg_chat_(.+)_(log|raw)$/.exec(key)!;
        const [chatId, kind] = [m[1], m[2]];
        try {
            const list: any[] = JSON.parse(localStorage.getItem(key) || '[]');
            if (kind === 'log') {
                // Copy only what the destination lacks, so a retry finishes the job instead of skipping it.
                const missing = _missingFrom(list, (await _store!.loadTurnLog!(chatId, 100000)), (r: any) => `${r.ts ?? ''}|${r.response ?? ''}`);
                for (const rec of missing) await _store!.logTurn({ ...rec, chatId });
            } else {
                const missing = _missingFrom(list, (await _store!.loadRawMessages!(chatId)), (r: any) => `${r.ts ?? r.createdAt ?? ''}|${r.content ?? ''}`);
                for (const { ts, ...entry } of missing) await _store!.saveRawMessage(chatId, { ...entry, createdAt: ts ?? Date.now() });
            }
            localStorage.removeItem(key);
        } catch (e) { console.warn(`[session-store] migrating ${key} failed:`, (e as any)?.message); }
    }
}

// Window bridge for classic scripts and inline handlers (ESM migration convention).
Object.assign(window, {
    setSessionStore,
    sessionSyncChatList, sessionDeleteChat, sessionSetChatRole,
    sessionSaveHistory, sessionCompactHistory,
    sessionHas, sessionMigrateLocalStorage,
    sessionLogTurn, sessionLoadTurnLog, sessionPruneTurnLogFrom,
    sessionSaveCheckpointAttachments, sessionLoadCheckpointAttachments, sessionDeleteCheckpointAttachments,
    sessionSaveRawMessage, sessionLoadRawMessages, sessionPruneRawFrom,
    sessionLoadChatList, sessionLoadHistory, sessionLoadHistoryStrict,
});
