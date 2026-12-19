// node-sqlite-adapter.js — NodeSqliteAdapter: SessionStore backend for chat/message/
// turn-log/worker-run persistence in Node (daemon/headless). Never imported by browser
// code. Injected via window.setSessionStore() in the headless runner, mirroring how
// node-fs-adapter.js is injected via window.setWorkspaceAdapter().
//
// Uses node:sqlite (Node's built-in, no native/compiled dependency) rather than
// better-sqlite3 — this repo has zero native deps today, and the same adapter also has
// to work inside arbitrary Docker task containers (see node-fs-adapter.js's DockerFsAdapter).
import { mkdir } from 'node:fs/promises';
import { chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { SESSION_SCHEMA_SQL, KEEP_SEALED } from './session-schema.js';
import type { SessionStoreAdapter } from './session-store.js';

// process.getBuiltinModule (Node 22.3+) rather than a static `import 'node:sqlite'` —
// Vite 5's builtin-module resolver mishandles this specifier (strips the `node:` prefix
// and tries to resolve it as an npm package) when this file is pulled into vitest's
// client/jsdom transform graph; getBuiltinModule sidesteps static import analysis entirely
// and works identically under plain Node and under vite-node.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

type _Row = [string, string | null, string | null, string | null, string | null, string | null, string | null];
const _sameRow = (a: _Row, b: _Row): boolean => a.every((v, i) => v === b[i]);

// The turn log repeats the same system prompt and the same long last user message on every step of a turn (394 MB of 2,499 distinct values, ZE22): it keeps their start, the chat's own
// rows (messages) hold the whole text.
const TURN_LOG_SNIPPET_CHARS = 2_000;
const TURN_LOG_USER_CHARS = 4_000;
const TURN_LOG_BODY_CHARS = 20_000;   // the prompt and the reply of a turn: the one pair of columns that was not cut, and the log grows by them (F-R28-4)
const _clip = (v: unknown, max: number): string | null => v == null ? null : String(v).length > max ? `${String(v).slice(0, max)}… [${String(v).length - max} more characters, see the chat]` : String(v);
const TURN_LOG_KEEP_DAYS = 30;   // as the event logs (session-persistence.ts)

export class NodeSqliteAdapter implements SessionStoreAdapter {
    private _db: any = null;
    private _dbPath: string;
    private _ready: Promise<void>;

    constructor(dbPath: string) {
        this._dbPath = dbPath;
        this._ready = this._open();
    }

    async _open() {
        // Owner-only when this creates the directory: the store holds whole conversations (codex R881).
        await mkdir(dirname(this._dbPath), { recursive: true, mode: 0o700 });
        const db = new DatabaseSync(this._dbPath);
        try {
            db.exec('PRAGMA foreign_keys = ON');   // the schema's ON DELETE CASCADE needs it; Node's default depends on its version (codex R884)
            db.exec('PRAGMA journal_mode = WAL');
            db.exec('PRAGMA busy_timeout = 5000');   // two processes on one store (the TUI and a headless run) wait for each other's write instead of failing with SQLITE_BUSY (second Agy review 3.2)
            db.exec(SESSION_SCHEMA_SQL);
            // Stores made before the turn log had `meta` (latency, time to first token, finish reason as JSON) get the column.
            if (!db.prepare('PRAGMA table_info(turn_log)').all().some((c: any) => c.name === 'meta')) db.exec('ALTER TABLE turn_log ADD COLUMN meta TEXT');
            // The model's reasoning of an assistant message: models that need it sent back (reasoning echo, preserve_thinking) lost it when a chat was resumed from the store.
            if (!db.prepare('PRAGMA table_info(messages)').all().some((c: any) => c.name === 'reasoning_content')) db.exec('ALTER TABLE messages ADD COLUMN reasoning_content TEXT');
            if (!db.prepare('PRAGMA table_info(chats)').all().some((c: any) => c.name === 'generation')) db.exec('ALTER TABLE chats ADD COLUMN generation INTEGER NOT NULL DEFAULT 0');
        } catch (e) { try { db.close(); } catch {} throw e; }   // a handle whose setup failed is not a usable store (codex R882)
        this._db = db;
        setTimeout(() => { void this.pruneOldTurnLog(); }, 5_000).unref?.();   // after the start-up work
        // Whole conversations: private to the user whatever the umask was when an older version created the file. The -wal and -shm files do not follow the database's mode:
        // they are created with the umask's, by the journal_mode pragma above (codex review of cff852f).
        for (const f of [this._dbPath, `${this._dbPath}-wal`, `${this._dbPath}-shm`]) { try { chmodSync(f, 0o600); } catch {} }
    }

    async _ensure() { if (!this._db) await this._ready; return this._db; }

    /** The turn log is a debugging record, not the chats: rows older than TURN_LOG_KEEP_DAYS go, a slice at a time (each delete also updates the full-text index, and a
     *  synchronous statement over a store of 40,000 rows would hold the event loop). The store grew by 140 MB a day with nothing ever removed (ZE22); pages freed here are reused. */
    async pruneOldTurnLog(keepDays = TURN_LOG_KEEP_DAYS): Promise<number> {
        const cutoff = new Date(Date.now() - keepDays * 86_400_000).toISOString();
        let total = 0;
        for (;;) {
            const db = this._db;
            if (!db) return total;
            let n = 0;
            try { n = Number(db.prepare('DELETE FROM turn_log WHERE id IN (SELECT id FROM turn_log WHERE ts < ? LIMIT 500)').run(cutoff).changes); } catch { return total; }
            total += n;
            if (n === 0) return total;
            await new Promise(r => setTimeout(r, 20));
        }
    }

    async syncChatList(list: any) {
        const db = await this._ensure();
        const stmt = db.prepare(`
            INSERT INTO chats(id, name, created_at, last_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET name = excluded.name, last_at = excluded.last_at
        `);
        for (const c of list) stmt.run(c.id, c.name ?? 'New Chat', c.createdAt ?? Date.now(), c.lastAt ?? Date.now());
    }

    async deleteChat(id: any) {
        const db = await this._ensure();
        db.prepare('DELETE FROM chats WHERE id = ?').run(id);
        this._saved.delete(id);   // the incremental-save row cache of a deleted chat would otherwise live as long as the adapter (codex R631)
        // chat_id is not a foreign key here (see session-schema.ts): without this the turn log (and its FTS rows, through the delete trigger)
        // of a deleted chat stayed behind (codex R608, R609).
        db.prepare('DELETE FROM turn_log WHERE chat_id = ?').run(id);
    }

    async setChatRole(id: any, role: any) {
        const db = await this._ensure();
        // A chat row may not exist yet if the role is set before the first saveChatList() sync
        // (e.g. role restored immediately after chat creation) — upsert a bare row defensively.
        db.prepare(`
            INSERT INTO chats(id, name, created_at, last_at, main_role) VALUES (?, 'New Chat', ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET main_role = excluded.main_role
        `).run(id, Date.now(), Date.now(), role ?? null);
    }

    _currentGeneration(db: any, chatId: any) {
        // The chat's own counter as well as the rows: save([]) deletes every row of the live generation, and the next save must not land in the sealed one below it (R96f D-1).
        const row = db.prepare('SELECT MAX(COALESCE((SELECT MAX(generation) FROM messages WHERE chat_id = ? AND raw = 0), 0), COALESCE((SELECT generation FROM chats WHERE id = ?), 0)) AS gen').get(chatId, chatId);
        return row?.gen ?? 0;
    }

    // What is stored for each message of a chat's live generation, as saved by this adapter: role, text, content JSON, tool calls JSON, tool call id,
    // name. replaceMessages compares the history it is given with it and writes only from the first message that differs: a save used to delete and
    // insert every message of the chat (40-120 ms of blocked event loop for a 2-6 MB conversation, and a save is made many times per turn).
    _saved = new Map<string, { gen: number; rows: _Row[] }>();

    _toRow(m: any): _Row {
        const isStringContent = typeof m?.content === 'string';
        return [
            m?.role ?? 'user',
            isStringContent ? m.content : null,
            isStringContent ? null : JSON.stringify(m?.content ?? null),
            m?.tool_calls ? JSON.stringify(m.tool_calls) : null,
            m?.tool_call_id ?? null,
            m?.name ?? null,
            typeof m?.reasoning_content === 'string' && m.reasoning_content ? m.reasoning_content : null,
        ];
    }

    _insertRows(db: any, chatId: any, generation: any, rows: _Row[], from = 0) {
        const stmt = db.prepare(`
            INSERT INTO messages(chat_id, generation, seq, role, content, content_json, tool_calls, tool_call_id, name, reasoning_content, raw, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
        `);
        const now = Date.now();
        for (let seq = from; seq < rows.length; seq++) {
            const [role, content, contentJson, toolCalls, toolCallId, name, reasoning] = rows[seq];
            stmt.run(chatId, generation, seq, role, content, contentJson, toolCalls, toolCallId, name, reasoning, now);
        }
    }

    _insertGeneration(db: any, chatId: any, generation: any, history: any) {
        this._insertRows(db, chatId, generation, (history ?? []).map((m: any) => this._toRow(m)));
    }

    async replaceMessages(chatId: any, history: any) {
        const db = await this._ensure();
        // Defensively ensure the parent chat row exists — mirrors setChatRole() above.
        // messages.chat_id is a real foreign key (so ON DELETE CASCADE works when a chat is
        // deleted), so this must not depend on syncChatList() having already run first.
        db.prepare(`
            INSERT INTO chats(id, name, created_at, last_at) VALUES (?, 'New Chat', ?, ?)
            ON CONFLICT(id) DO NOTHING
        `).run(chatId, Date.now(), Date.now());
        db.exec('BEGIN IMMEDIATE');   // the write lock at once, so busy_timeout applies: a deferred BEGIN failed with SQLITE_BUSY_SNAPSHOT when another process wrote between its read and its first write (F-R28-3)
        try {
            const gen = this._currentGeneration(db, chatId);
            const rows: _Row[] = (history ?? []).map((m: any) => this._toRow(m));
            // How many messages from the start are already stored as they are. Only trusted when the table still holds exactly what this adapter
            // wrote (another process saving the same chat, or a deleted row, makes the count differ and the whole chat is written again).
            let keep = 0;
            const prev = this._saved.get(chatId);
            if (prev && prev.gen === gen) {
                const n = (db.prepare('SELECT COUNT(*) AS n FROM messages WHERE chat_id = ? AND generation = ? AND raw = 0').get(chatId, gen) as any)?.n;
                if (n === prev.rows.length) while (keep < rows.length && keep < prev.rows.length && _sameRow(prev.rows[keep], rows[keep])) keep++;
            }
            db.prepare('DELETE FROM messages WHERE chat_id = ? AND generation = ? AND raw = 0 AND seq >= ?').run(chatId, gen, keep);
            this._insertRows(db, chatId, gen, rows, keep);
            db.exec('COMMIT');
            this._saved.delete(chatId); this._saved.set(chatId, { gen, rows });
            while (this._saved.size > 8) this._saved.delete(this._saved.keys().next().value as string);   // the rows of every chat ever saved stayed in memory for the life of the process; a chat past the newest few is re-read on its next save (U4)
        } catch (e) { db.exec('ROLLBACK'); this._saved.delete(chatId); throw e; }
    }

    // Compaction lineage (Hermes-style, hidden from the chat list): seals the CURRENT
    // generation with the full pre-compaction history (so it's captured even if a regular
    // save hasn't run recently — this must not depend on save timing) and opens a new
    // generation with the post-compaction history. Same chat_id throughout — the chats
    // table/chat list is untouched, so the user never sees this as a separate session.
    // The newest KEEP_SEALED sealed generations stay fully queryable (older ones are removed, KEEP_SEALED): SELECT * FROM messages WHERE chat_id=?
    // AND generation=? AND raw=0 ORDER BY seq.
    async compactHistory(chatId: any, preHistory: any, postHistory: any) {
        const db = await this._ensure();
        db.prepare(`
            INSERT INTO chats(id, name, created_at, last_at) VALUES (?, 'New Chat', ?, ?)
            ON CONFLICT(id) DO NOTHING
        `).run(chatId, Date.now(), Date.now());
        db.exec('BEGIN IMMEDIATE');   // the write lock at once, so busy_timeout applies: a deferred BEGIN failed with SQLITE_BUSY_SNAPSHOT when another process wrote between its read and its first write (F-R28-3)
        try {
            const gen = this._currentGeneration(db, chatId);
            db.prepare('DELETE FROM messages WHERE chat_id = ? AND generation = ? AND raw = 0').run(chatId, gen);
            this._insertGeneration(db, chatId, gen, preHistory);
            this._insertGeneration(db, chatId, gen + 1, postHistory);
            db.prepare('UPDATE chats SET generation = ? WHERE id = ?').run(gen + 1, chatId);
            // Each sealed generation is a full copy of the chat; the newest KEEP_SEALED stay queryable, older ones go (R40b-1).
            db.prepare('DELETE FROM messages WHERE chat_id = ? AND generation <= ? AND raw = 0').run(chatId, gen - KEEP_SEALED);
            db.exec('COMMIT');
            this._saved.delete(chatId);   // a new generation: the next save starts from what the table holds
        } catch (e) { db.exec('ROLLBACK'); this._saved.delete(chatId); throw e; }
    }

    // Append-only capture of content that would otherwise be silently lost to pruning/parsing —
    // fn-tag tool-call text before parseFnTagCalls strips it, tool results before
    // truncateResultForHistory shortens them. Not tied to seq/replace semantics (see schema
    // comment) — queryable by chat_id + created_at for benchmarking/debugging analysis.
    async saveRawMessage(chatId: any, entry: any) {
        const db = await this._ensure();
        db.prepare(`
            INSERT INTO chats(id, name, created_at, last_at) VALUES (?, 'New Chat', ?, ?)
            ON CONFLICT(id) DO NOTHING
        `).run(chatId, Date.now(), Date.now());
        db.prepare(`
            INSERT INTO messages(chat_id, seq, role, content, tool_call_id, name, raw, kind, created_at)
            VALUES (?, 0, ?, ?, ?, ?, 1, ?, ?)
        `).run(
            chatId, entry?.role ?? 'assistant', entry?.content ?? null,
            entry?.toolCallId ?? null, entry?.name ?? null, entry?.kind ?? null, Date.now(),
        );
    }

    async logTurn(record: any) {
        const db = await this._ensure();
        db.prepare(`
            INSERT INTO turn_log(ts, chat_id, chat_name, type, name, round, model, provider, prompt,
                prompt_tokens, response_tokens, response, tool_calls, system_prompt_snippet, last_user_message, loop_detected, meta)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            // ISO text only: an epoch number sorts before every string, so pruning by an ISO cutoff would delete it at once (R120 N2).
            typeof record?.ts === 'number' && Number.isFinite(record.ts) ? new Date(record.ts).toISOString() : record?.ts ?? new Date().toISOString(),
            record?.chatId ?? null,
            record?.chatName ?? null,
            record?.type ?? null,
            record?.name ?? null,
            record?.round ?? null,
            record?.model ?? null,
            record?.provider ?? null,
            _clip(record?.prompt, TURN_LOG_BODY_CHARS),
            record?.promptTokens ?? null,
            record?.responseTokens ?? null,
            _clip(record?.response, TURN_LOG_BODY_CHARS),
            record?.toolCalls ? JSON.stringify(record.toolCalls) : null,
            _clip(record?.systemPrompt, TURN_LOG_SNIPPET_CHARS),
            _clip(record?.lastUserMessage, TURN_LOG_USER_CHARS),
            record?.loopDetected ? 1 : 0,
            (record?.latencyMs ?? record?.ttftMs ?? record?.finishReason) !== undefined ? JSON.stringify({ latencyMs: record.latencyMs ?? null, ttftMs: record.ttftMs ?? null, finishReason: record.finishReason ?? null }) : null,
        );
    }

    // ── Reads the interface asks of an adapter that stores turn logs and raw captures (IDBSessionAdapter has them). Without them the headless and TUI runs wrote both to SQLite and
    //    read both back from localStorage, which is empty there (2026-12-15 deep review §1.5).

    /** The chat's most recent `limit` turn-log records, oldest first, in the shape logTurn took. */
    async loadTurnLog(chatId: string, limit: number): Promise<any[]> {
        if (!(limit > 0)) return [];
        const db = await this._ensure();
        const rows = db.prepare('SELECT * FROM turn_log WHERE chat_id = ? ORDER BY id DESC LIMIT ?').all(chatId, limit) as any[];
        return rows.reverse().map(r => {
            let meta: any = {}; try { meta = r.meta ? JSON.parse(r.meta) : {}; } catch { /* a damaged meta column */ }
            let toolCalls: any = undefined; try { toolCalls = r.tool_calls ? JSON.parse(r.tool_calls) : undefined; } catch { /* kept as absent */ }
            return { ts: r.ts, chatId: r.chat_id, chatName: r.chat_name, type: r.type, name: r.name, round: r.round, model: r.model, provider: r.provider, prompt: r.prompt,
                promptTokens: r.prompt_tokens, responseTokens: r.response_tokens, response: r.response, toolCalls, systemPrompt: r.system_prompt_snippet,
                lastUserMessage: r.last_user_message, loopDetected: !!r.loop_detected, ...meta };
        });
    }

    /** Drops the chat's turn-log records at or after `sinceMs` (a rewound or re-run turn). */
    async pruneTurnLogFrom(chatId: string, sinceMs: number): Promise<void> {
        const db = await this._ensure();
        db.prepare('DELETE FROM turn_log WHERE chat_id = ? AND ts >= ?').run(chatId, new Date(sinceMs).toISOString());
    }

    /** The chat's raw captures, oldest first: { ts, role, content, toolCallId, name, kind }. */
    async loadRawMessages(chatId: string): Promise<any[]> {
        const db = await this._ensure();
        const rows = db.prepare('SELECT role, content, tool_call_id, name, kind, created_at FROM messages WHERE chat_id = ? AND raw = 1 ORDER BY id').all(chatId) as any[];
        return rows.map(r => ({ role: r.role, content: r.content, ...(r.tool_call_id ? { toolCallId: r.tool_call_id } : {}), ...(r.name ? { name: r.name } : {}), ...(r.kind ? { kind: r.kind } : {}), ts: r.created_at }));
    }

    async pruneRawFrom(chatId: string, sinceMs: number): Promise<void> {
        const db = await this._ensure();
        db.prepare('DELETE FROM messages WHERE chat_id = ? AND raw = 1 AND created_at >= ?').run(chatId, sinceMs);
    }

    async close() {
        if (this._db) { this._db.close(); this._db = null; }
    }

    // ── Read methods ───────────────────────────────────────────────────────────

    /** The role saved on a chat row, or null (the default Director). */
    async getChatRole(id: string): Promise<string | null> {
        const db = await this._ensure();
        const row = db.prepare('SELECT main_role FROM chats WHERE id = ?').get(id) as any;
        return row?.main_role ?? null;
    }

    async loadChatList(): Promise<{id: string; name: string; createdAt: number; lastAt: number}[]> {
        const db = await this._ensure();
        return db.prepare('SELECT id, name, created_at, last_at FROM chats WHERE archived = 0 ORDER BY last_at ASC')
            .all()
            .map((r: any) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastAt: r.last_at }));
    }

    async loadHistory(chatId: string): Promise<any[] | null> {
        const db = await this._ensure();
        const gen = this._currentGeneration(db, chatId);
        const rows = db.prepare(
            'SELECT role, content, content_json, tool_calls, tool_call_id, name, reasoning_content FROM messages WHERE chat_id = ? AND generation = ? AND raw = 0 ORDER BY seq',
        ).all(chatId, gen);
        if (!rows.length) return null;
        // One damaged column must not make the whole chat unopenable: the row keeps its plain content, or loses its tool calls (R120 N1).
        const parse = (s: string, fallback: any) => { try { return JSON.parse(s); } catch { return fallback; } };
        return rows.map((r: any) => ({
            role: r.role,
            content: r.content_json ? parse(r.content_json, r.content ?? '') : r.content,
            ...(r.tool_calls && (r._tc = parse(r.tool_calls, null)) ? { tool_calls: r._tc } : {}),
            ...(r.tool_call_id ? { tool_call_id: r.tool_call_id }          : {}),
            ...(r.name         ? { name:          r.name }                  : {}),
            ...(r.reasoning_content ? { reasoning_content: r.reasoning_content } : {}),
        }));
    }
}
