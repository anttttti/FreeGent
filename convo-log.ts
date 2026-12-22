// convo-log.js — FreeGent: conversation logging and export
// Depends on: config.js, chat-state.js
// Loaded after chat-state.js, before agent-core.js
import { getChatList, saveChatList, updateChatNameBar, renderHistoryFallback } from './chat-state.js';
import { sessionHas, sessionLogTurn, sessionLoadTurnLog, sessionPruneTurnLogFrom, sessionLoadRawMessages } from './session-store.js';
import { chatKey, SESSION_KEYS } from './storage-keys.js';
import { FG_VERSION } from './build-info.js';
import { SESSION_ID } from './dev-log.js';
import { escapeHtml } from './html-escape.js';
import { redactText } from './secrets.js';
import { storedCredentialValues } from './stored-credentials.js';
import { getPrivacyLevel } from './privacy.js';
import { getMcpServers } from './mcp.js';
import { keyVaultEnabled, keyVaultUnlocked } from './key-vault.js';
import { getChatHistory, setChatHistory } from './chat-history.js';

// ── In-memory session log ─────────────────────────────────────────────────
// Each entry records one LLM response turn (may include tool calls).
// Two-layer persistence: sessionStorage (hot-reload cache, ephemeral) and a per-chat store
// that survives page reloads and is restored on chat switch — the session store's turn log
// (IndexedDB) in the browser, per-chat localStorage (fg_chat_<id>_log) without one.

type ConvoLogEntry = {
    ts: string;
    chatId: string | null;
    chatName: string | null;
    round?: number;
    step?: number;
    type?: string;
    name?: string;
    prompt?: string;
    model?: string;
    provider?: string;
    promptTokens?: number;
    cachedTokens?: number;
    responseTokens?: number;
    response?: string;
    toolCalls?: unknown[];
    systemPrompt?: string;
    lastUserMessage?: string;
    loopDetected?: boolean;
    latencyMs?: number;          // request start to the full reply
    ttftMs?: number | null;      // request start to the first streamed chunk (null: nothing streamed)
    finishReason?: string | null;
    history?: unknown[];
    // classify_tools entries
    selected?: string[] | null;
    taskText?: string;
};

let conversationLog: ConvoLogEntry[] = [];

// Restore any log saved to sessionStorage (survives hot-reloads within a tab session).
try {
    const saved = sessionStorage.getItem(SESSION_KEYS.CONVO_LOG);
    const parsed = saved ? JSON.parse(saved) : null;
    if (Array.isArray(parsed)) conversationLog = parsed;   // a parseable non-array (null, {}) would make every later push throw (codex R337)
} catch {}

const _LOG_CAP = 200;

// Injected by headless-runner to write turns to the per-task JSONL log file.
// Using a module-level slot avoids the static-import aliasing problem: llm-loops.ts
// imports convoLogTurn directly, so patching window/globalThis doesn't intercept it.
let _headlessWriter: ((record: object) => void) | null = null;
export function setConvoLogWriter(fn: ((record: object) => void) | null): void { _headlessWriter = fn; }

// Injected by headless-runner per run() call to accumulate per-task metrics
// (steps, tokens, compactions). Installed before runAgentTurn, cleared in finally.
let _metricsWriter: ((record: object) => void) | null = null;
export function setMetricsWriter(fn: ((record: object) => void) | null): void { _metricsWriter = fn; }
/** Report a model request that is not a main-loop step (a worker's request) to the run's metrics
 *  only: it is counted, not added to the conversation log. No-op outside a headless run. */
export function metricsNote(record: { type: string; promptTokens?: number; responseTokens?: number; cachedTokens?: number; kept?: boolean; error?: string; attempt?: number; preFlight?: boolean; name?: string; ratio?: number }): void {
    try { _metricsWriter?.(record); } catch {}
}

// Per-chat localStorage persistence so the log survives full page reloads, unless the session store keeps it
// (sessionLogTurn below). loadChatLog() reads it back on chat switch.
function _persistLogRecord(record: ConvoLogEntry): void {
    if (record.chatId && !(typeof sessionHas === 'function' && sessionHas('loadTurnLog'))) {
        try {
            const key = chatKey.log(record.chatId);
            let parsed: any = []; try { parsed = JSON.parse(localStorage.getItem(key) || '[]'); } catch {}   // unreadable text starts the log over too (R128c1-2)
            const list = Array.isArray(parsed) ? parsed : [];   // a stored value of another shape reads as empty: start the log over instead of losing every later turn (review of de28506)
            list.push(record);
            if (list.length > _LOG_CAP) list.splice(0, list.length - _LOG_CAP);
            localStorage.setItem(key, JSON.stringify(list));
        } catch {}
    }
    // Additive: also persist to the session-store adapter (SQLite in daemon/headless mode)
    // for durable, queryable turn history. No-op when no adapter is injected.
    sessionLogTurn?.(record);
}

// The tab's copy of the whole log is a JSON string of up to 200 entries, with their history snapshots several MB, and was rebuilt after every model
// step: seconds of synchronous work in a long session. It is only for a hot reload, so it is written once the burst of steps is over (and when the
// page goes away).
let _sessionCopyTimer: ReturnType<typeof setTimeout> | null = null;
function _writeSessionCopy(): void {
    if (_sessionCopyTimer) { clearTimeout(_sessionCopyTimer); _sessionCopyTimer = null; }
    try { sessionStorage.setItem(SESSION_KEYS.CONVO_LOG, JSON.stringify(conversationLog)); } catch {}
}
function _scheduleSessionCopy(): void {
    if (_sessionCopyTimer) return;
    _sessionCopyTimer = setTimeout(_writeSessionCopy, 3000);
    (_sessionCopyTimer as any).unref?.();
}
try { window.addEventListener('pagehide', _writeSessionCopy); } catch {}

/** The one way a turn record enters the log: memory (capped), this tab's session copy, the chat's persisted log and the session
 *  store. Live turns and imported chats both come through here, so a record is never in memory without being persisted. */
function commitLogRecord(record: ConvoLogEntry): void {
    conversationLog.push(record);
    if (conversationLog.length > _LOG_CAP) conversationLog.splice(0, conversationLog.length - _LOG_CAP);
    _scheduleSessionCopy();
    _persistLogRecord(record);
}

export function convoLogTurn(entry: Partial<ConvoLogEntry>): void {
    const record = {
        ts:             new Date().toISOString(),
        chatId:         activeChatId ?? null,
        chatName:       (() => { try { return getChatList().find((c: any) => c.id === activeChatId)?.name ?? null; } catch { return null; } })(),
        ...entry,
    };
    commitLogRecord(record);
    _headlessWriter?.(record);
    _metricsWriter?.(record);
}

// A chat's persisted log: the session store's copy, else the localStorage one.
async function _loadPersistedLog(chatId: string): Promise<ConvoLogEntry[]> {
    const fromStore = typeof sessionHas === 'function' && sessionHas('loadTurnLog') ? await sessionLoadTurnLog(chatId, _LOG_CAP) : [];
    if (fromStore.length) return fromStore;
    const saved = localStorage.getItem(chatKey.log(chatId));
    const list = saved ? JSON.parse(saved) : [];
    return Array.isArray(list) ? list : [];
}

// Merge a chat's persisted log into the in-memory conversationLog. Called by switchToChat so
// the log viewer and exports correctly reflect the restored session's history after a reload.
export async function loadChatLog(chatId: string | null): Promise<void> {
    if (!chatId) return;
    try {
        const entries = await _loadPersistedLog(chatId);
        if (!entries.length) return;
        // Replace any existing in-memory entries for this chat with the persisted ones
        // (sessionStorage may have a stale subset; localStorage is the authoritative copy).
        // Turns logged while the persisted log was being read are newer than anything in it: they stay (replacing the chat's entries dropped them), and the chat keeps at most _LOG_CAP.
        const lastTs = String((entries[entries.length - 1] as any)?.ts ?? '');
        const fresh = conversationLog.filter(e => e.chatId === chatId && String((e as any).ts ?? '') > lastTs);
        conversationLog = [
            ...conversationLog.filter(e => e.chatId !== chatId),
            ...[...entries, ...fresh].slice(-_LOG_CAP),
        ];
        window.conversationLog = conversationLog;
    } catch {}
}

// Per-chat numbers for the Chats tab: user turns and the models that answered (with step counts).
export async function getChatStats(chatId: string): Promise<{ turns: number; models: { model: string; steps: number }[] }> {
    const hist = (await _chatHistoryFor(chatId)) ?? [];
    // The user's own sends: a framework nudge or a text-format tool result is a user-role message too (55% of the user rows in a sample of headless chats began with <nudge>),
    // while a message with images or files has array content and is a real turn.
    const turns = hist.filter((m: any) => m?.role === 'user' && !(typeof m.content === 'string' && (m.content.startsWith('<nudge>') || m.content.startsWith('<tool_response>')))).length;
    const counts = new Map<string, number>();
    try {
        for (const e of await _loadPersistedLog(chatId)) {
            const m = e.model; if (m) counts.set(m, (counts.get(m) || 0) + 1);
        }
    } catch {}
    return { turns, models: [...counts].map(([model, steps]) => ({ model, steps })).sort((a, b) => b.steps - a.steps) };
}

// Drops turns logged for this chat at/after a checkpoint's creation time. Called on
// Rewind/Rerun so a superseded run's log entries don't linger alongside the replacement —
// without this, conversationLog only ever grows, and a single export can show the same
// failed attempt repeated many times over instead of just the current one.
export function pruneConvoLogFrom(chatId: string, sinceMs: number): void {
    const before = conversationLog.length;
    conversationLog = conversationLog.filter(e => { const t = new Date(e.ts).getTime(); return !(e.chatId === chatId && (t >= sinceMs || !Number.isFinite(t))); });   // a row with no usable time goes from both copies, as it does from the stored one (R113-3)
    if (conversationLog.length !== before) {
        window.conversationLog = conversationLog; // Object.assign below only copied the reference once
        try { sessionStorage.setItem(SESSION_KEYS.CONVO_LOG, JSON.stringify(conversationLog)); } catch {}
    }
    // Also prune the per-chat localStorage so restored sessions don't replay pruned entries.
    try {
        const key = chatKey.log(chatId);
        const list = JSON.parse(localStorage.getItem(key) || '[]');
        const pruned = list.filter((e: ConvoLogEntry) => new Date(e.ts).getTime() < sinceMs);
        if (pruned.length !== list.length) localStorage.setItem(key, JSON.stringify(pruned));
    } catch {}
    if (typeof sessionPruneTurnLogFrom === 'function') sessionPruneTurnLogFrom(chatId, sinceMs);
}

// A chat's LLM history: in memory for the active chat, else its localStorage cache, else the
// session store (localStorage keeps only the most recent chats — see saveHistory).
async function _chatHistoryFor(id: string): Promise<any[] | null> {
    if (id === activeChatId) { const live = getChatHistory(); if (live.length) return live; }
    let cached: any[] | null = null;
    try { const oh = localStorage.getItem(chatKey.oh(id)); if (oh) cached = JSON.parse(oh); } catch {}
    // The localStorage copy can be a trimmed snapshot (first message + recent tail) of a history
    // the store holds whole, or a newer one the async store save hasn't reached yet: the longer wins.
    const stored = typeof sessionLoadHistory === 'function' ? (await sessionLoadHistory(id)) ?? null : null;
    let stamp: HistoryStamp | null = null;
    try { stamp = JSON.parse(localStorage.getItem(chatKey.rev(id)) || 'null'); } catch {}
    return chooseHistory(cached, stored, stamp);
}

/** What saveHistory records beside the localStorage copy: which save wrote it, whether it is a
 *  trimmed snapshot, and which save the session store last acknowledged. */
interface HistoryStamp { rev: string; trimmed: boolean; acked?: string }

/**
 * Picks the history to use when the localStorage copy and the session store disagree.
 * Length is not freshness: after a rewind the cache is shorter and newer than a store whose save
 * has not landed. The stamp settles it:
 *   - cache whole (not trimmed)            → the cache, it is the latest synchronous write;
 *   - cache trimmed, store acked that save → the store holds that save in full;
 *   - cache trimmed, store behind          → the longer of the two (the cache is partial);
 *   - no stamp (older cache)               → the longer of the two.
 */
export function chooseHistory(cached: any[] | null, stored: any[] | null, stamp: HistoryStamp | null): any[] | null {
    if (!cached || !stored) return stored ?? cached;
    if (!stamp || typeof stamp.rev !== 'string') return fullerHistory(cached, stored);
    if (!stamp.trimmed) return cached;
    if (stamp.acked === stamp.rev) return stored;
    return fullerHistory(cached, stored);
}
export function fullerHistory(cached: any[] | null, stored: any[] | null): any[] | null {
    if (cached && stored) return stored.length >= cached.length ? stored : cached;
    return stored ?? cached;
}

// ── Download helpers ───────────────────────────────────────────────────────

function _downloadBlob(blob: any, filename: any) {
    const a = document.createElement('a');
    a.href  = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    // Revoked after the browser has started the download: a synchronous revoke cancels it in Firefox.
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

function _slugDate() {
    return new Date().toISOString().slice(0, 19).replace(/[T:]/g, '-');
}

const _turnKey = (e: ConvoLogEntry) => `${e.ts}|${e.step ?? ''}|${e.round ?? ''}|${e.type ?? ''}|${e.model ?? ''}`;
/** Union of two copies of a chat's turn log, by identity, oldest first. The same turn in both is kept once
 *  (the in-memory copy wins: it is the one still being written). */
export function mergeTurnLogs(memory: ConvoLogEntry[], persisted: ConvoLogEntry[]): ConvoLogEntry[] {
    const byKey = new Map<string, ConvoLogEntry>();
    for (const e of persisted) byKey.set(_turnKey(e), e);
    for (const e of memory) byKey.set(_turnKey(e), e);
    return [...byKey.values()].sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
}

async function _buildChatPayload(id: any) {
    const list = getChatList();
    const meta = list.find((c: any) => c.id === id);
    const oai = await _chatHistoryFor(id);
    // conversationLog holds only chats opened this session and is itself capped, so a non-empty memory
    // subset can be a tail of the chat: merge it with the persisted log instead of preferring it.
    let persisted: ConvoLogEntry[] = [];
    try { persisted = await _loadPersistedLog(id); } catch {}
    const turns = mergeTurnLogs(conversationLog.filter(e => e.chatId === id), persisted);

    const payload = {
        exportedAt: new Date().toISOString(),
        deployVersion: FG_VERSION,
        sessionId: SESSION_ID,
        cfKeys: typeof getCfKeysDiagnostics === 'function' ? getCfKeysDiagnostics() : null,
        id,
        name:       meta?.name ?? 'Untitled',
        createdAt:  meta?.createdAt ? new Date(meta.createdAt).toISOString() : null,
        lastAt:     meta?.lastAt    ? new Date(meta.lastAt).toISOString()    : null,
        geminiHistory: null,
        openaiHistory: oai ?? [],   // a chat never opened in this session has none: an empty history imports, null was refused as "not a FreeGent export" (F-R29-3)
        sessionLogTurns: turns,
        // What the export holds, so a capped log does not read as a complete session.
        sessionLogInfo: { retained: turns.length, cap: _LOG_CAP, firstTs: turns[0]?.ts ?? null, lastTs: turns.at(-1)?.ts ?? null,
            possiblyTruncated: turns.length >= _LOG_CAP },
        // fn-tag strips, tool-result truncations, and failed requests — content that never
        // enters the exported history/sessionLogTurns at all (see session-store.js). Without this,
        // a failure cascade with no successful turn in between is a silent gap in every export.
        rawCaptures: typeof sessionLoadRawMessages === 'function' ? await sessionLoadRawMessages(id) : [],
    };
    return payload;
}

export async function exportChat(id: any) {
    if (!id) { alert('No chat to export.'); return; }
    try { assertCredentialsReadable(); } catch (e: any) { alert(e.message); return; }   // with the key lock closed the saved values cannot be removed from the file
    _downloadBlob(
        // The file is the person's own, but it is made to be shared onward: stored keys and key-shaped text are removed, as sendChatLog does (R9a-1).
        new Blob([redactSecrets(JSON.stringify(await _buildChatPayload(id), null, 2), storedSecretValues())], { type: 'application/json' }),
        `fg-chat-${_slugDate()}.json`
    );
}

// ── Send a chat log to the developer (one tap, no download/upload) ────────────
// POSTs the chat JSON to the Worker's /log endpoint (cf-worker/worker.js), which keeps it for 14 days.
// Credentials are removed first: this chat may hold pasted keys, and the user's own saved keys.
export function redactSecrets(text: string, extra: string[] = []): string {
    return redactText(text, extra);
}
export function storedSecretValues(): string[] {
    const vals: string[] = storedCredentialValues();
    try {
        // MCP server headers hold credentials under a key name that does not match the pattern above.
        for (const srv of getMcpServers()) vals.push(...Object.values(srv.headers || {}).map(String));
    } catch {}
    return vals;
}
/** With the key lock on and the vault closed the saved values are not known, so a key that appears in the chat can only be caught by its format: nothing is built or sent then. */
export function assertCredentialsReadable(): void {
    if (keyVaultEnabled() && !keyVaultUnlocked()) throw new Error('The key lock is closed, so saved keys cannot be removed from the log reliably. Unlock it in Settings → Credentials first.');
}
/** The chat's payload as JSON with stored credentials removed (what sendChatLog posts). */
export async function buildRedactedChatJson(id: string): Promise<string> {
    assertCredentialsReadable();
    return redactSecrets(JSON.stringify(await _buildChatPayload(id)), storedSecretValues());
}
export async function sendChatLog(id: any) {
    if (!id) { alert('No chat to send.'); return; }
    const url = 'https://proxy.freegent.ai/log';
    if (getPrivacyLevel() !== 'routed') { alert('Sending logs is off at the Provider-only and Local privacy levels (Settings → Privacy). Download the chat instead.'); return; }
    if (!confirm('Send this chat (messages, tool calls and results) to the FreeGent developer for debugging? API keys are removed first. It is kept for 14 days.')) return;
    try {
        assertCredentialsReadable();
        const body = redactSecrets(JSON.stringify(await _buildChatPayload(id)), storedSecretValues());
        const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body });
        const j = await r.json().catch(() => ({}));
        if (!r.ok || !j.id) throw new Error(j.error || `HTTP ${r.status}`);
    } catch (e) {
        alert(`Could not send the log: ${(e as any)?.message ?? e}. Use the ↓ download instead.`);
    }
}

// ── Markdown export ───────────────────────────────────────────────────────

export async function exportChatMarkdown(id: any) {
    if (!id) { alert('No chat to export.'); return; }
    try { assertCredentialsReadable(); } catch (e: any) { alert(e.message); return; }
    const list = getChatList();
    const meta = list.find((c: any) => c.id === id);
    const history: any[] = (await _chatHistoryFor(id)) ?? [];

    const lines: string[] = [`# ${meta?.name ?? 'Chat'}\n`];
    // The text of a message whose content is a string or a list of parts (an imported file can hold the list form for an assistant too: `trim` on it ended the download, codex M20).
    const textOf = (c: any): string => typeof c === 'string' ? c : Array.isArray(c) ? c.filter(p => p?.type === 'text').map(p => p.text).join('\n') : '';
    for (const msg of history) {
        if (msg.role === 'system') {
            const content = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content);
            lines.push(`## System\n\n${content}\n`);
            continue;
        }
        if (msg.role === 'user') {
            const content = typeof msg.content === 'string' || Array.isArray(msg.content) ? textOf(msg.content) : JSON.stringify(msg.content);
            lines.push(`## User\n\n${content}\n`);
        } else if (msg.role === 'assistant') {
            const text = textOf(msg.content);
            if (msg.tool_calls?.length) {
                const names = msg.tool_calls.map((tc: any) => tc.function?.name ?? '?').join(', ');
                if (text.trim()) {
                    lines.push(`## Assistant\n\n${text}\n\n> *(tool calls: ${names})*\n`);
                } else {
                    lines.push(`## Assistant\n\n> *(tool calls: ${names})*\n`);
                }
            } else if (text.trim()) {
                lines.push(`## Assistant\n\n${text}\n`);
            }
        }
        // role='tool' results are omitted — they are verbose and not human-readable
    }
    _downloadBlob(
        new Blob([redactSecrets(lines.join('\n'), storedSecretValues())], { type: 'text/markdown' }),
        `fg-chat-${_slugDate()}.md`
    );
}

// ── Import chat history from JSON export ──────────────────────────────────

// iOS Safari drops a file input that is neither in the page nor referenced while its picker is open, and the chosen file never arrives
// (more likely just after an export, which leaves a big heap to collect). So the input stays in the page, and in this variable, until a file is chosen.
let _importInput: HTMLInputElement | null = null;

export async function importChat() {
    _importInput?.remove();   // one left by a picker that was cancelled
    const input = _importInput = document.createElement('input');
    input.type = 'file'; input.accept = '.json'; input.style.display = 'none';
    document.body.appendChild(input);
    input.onchange = async () => {
        const file = input.files?.[0];
        input.remove(); if (_importInput === input) _importInput = null;
        if (!file) return;
        let data: any;
        try { data = JSON.parse(await file.text()); }
        catch { alert('Could not parse file — is it a valid FreeGent JSON export?'); return; }
        if (!Array.isArray(data?.openaiHistory)) {
            alert('File does not look like a FreeGent chat export (missing openaiHistory array).');
            return;
        }
        // A turn running in the open chat would carry on in the imported one (its tool calls and replies land in whatever chat
        // is open; codex PW-04): stop it first.
        if ((await (window as any).stopTurnAndWait?.({ onlyOpenChat: true })) === false) return;
        // Create a new chat, populate it, and persist.
        createNewChat?.();
        setChatHistory(data.openaiHistory);

        // Restore the chat name from the export.
        if (data.name) {
            const id = activeChatId;
            const chatList = getChatList?.() ?? [];
            const entry = chatList.find((c: any) => c.id === id);
            if (entry) {
                entry.name = data.name;
                saveChatList?.(chatList);
            }
        }

        // Restore conversation log turns if present.
        if (Array.isArray(data.sessionLogTurns)) {
            const id = activeChatId;
            // Persisted like any logged turn (original timestamps kept): in memory alone the imported rows were gone after
            // a reload and the chat's model statistics started empty (codex report 8, cases 304-306).
            for (const t of data.sessionLogTurns) commitLogRecord({ ...t, chatId: id });
            }

        saveHistory?.();
        updateChatNameBar?.();
        renderChatsDropdown?.();
        // Render history from JSON since there is no saved HTML for the imported chat.
        renderHistoryFallback?.();
    };
    input.click();
}

// Window bridge for classic scripts and inline handlers (ESM migration).
Object.assign(window, { metricsNote, getChatStats, conversationLog, convoLogTurn, loadChatLog, exportChat, sendChatLog, exportChatMarkdown, importChat, esc: escapeHtml, pruneConvoLogFrom });
