// A save of the chat's history writes only from the first message that differs (it used to delete and insert all of them: 40-120 ms of blocked
// event loop for a 2-6 MB conversation, many times per turn).
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync, chmodSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const { DatabaseSync } = (process as any).getBuiltinModule('node:sqlite');
import { NodeSqliteAdapter } from '../node-sqlite-adapter.ts';

const dirs: string[] = [];
function setup() {
    const d = mkdtempSync(join(tmpdir(), 'fg-sql-')); dirs.push(d);
    const path = join(d, 's.db');
    return { path, a: new NodeSqliteAdapter(path), peek: (): any => new DatabaseSync(path) };
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const msg = (i: number, extra: any = {}) => ({ role: i % 2 ? 'assistant' : 'user', content: `message ${i}`, ...extra });
const ids = (db: any, chat = 'c1') => (db.prepare('SELECT id FROM messages WHERE chat_id = ? AND raw = 0 ORDER BY seq').all(chat) as any[]).map(r => r.id);

describe('the turn log is a 30-day record (ZE22)', () => {
    it('prunes rows older than the retention, in slices, and keeps recent ones (and their full-text rows follow through the trigger)', async () => {
        const { a } = setup();
        const day = 86_400_000, at = (d: number) => new Date(Date.now() - d * day).toISOString();
        for (let i = 0; i < 700; i++) await a.logTurn({ ts: at(40), chatId: 'c1', type: 'llm', name: 'old', response: `old ${i}` });
        await a.logTurn({ ts: at(2), chatId: 'c1', type: 'llm', name: 'new', response: 'new one' });
        expect(await a.pruneOldTurnLog()).toBe(700);   // more than one slice of 500
        const db: any = (a as any)._db;
        expect(db.prepare('SELECT name FROM turn_log').all().map((r: any) => r.name)).toEqual(['new']);
        expect(db.prepare("SELECT count(*) AS n FROM turn_log_fts WHERE turn_log_fts MATCH 'old'").get().n).toBe(0);
    }, 30_000);
});

describe('the turn log keeps the start of what repeats (ZE22)', () => {
    it('clips the system prompt and the last user message, and leaves short ones whole', async () => {
        const { a } = setup();
        await a.logTurn({ chatId: 'c1', type: 'llm', name: 'long', systemPrompt: 's'.repeat(5000), lastUserMessage: 'u'.repeat(9000) });
        await a.logTurn({ chatId: 'c1', type: 'llm', name: 'short', systemPrompt: 'sys', lastUserMessage: 'hello' });
        const rows: any[] = (a as any)._db.prepare('SELECT name, system_prompt_snippet AS s, last_user_message AS u FROM turn_log ORDER BY id').all();
        expect(rows[0].s.length).toBeLessThan(2100); expect(rows[0].u.length).toBeLessThan(4100);
        expect(rows[0].u).toContain('5000 more characters');
        expect(rows[1]).toMatchObject({ s: 'sys', u: 'hello' });
    });
});

describe('what a resumed chat needs', () => {
    it('an assistant message keeps its reasoning_content through the store, also in a store made before the column existed', async () => {
        const { path, a } = setup();
        const h = [msg(0), { role: 'assistant', content: 'ok', tool_calls: [{ id: 't', type: 'function', function: { name: 'f', arguments: '{}' } }], reasoning_content: 'thought it through' }];
        await a.replaceMessages('c1', h);
        expect(await a.loadHistory('c1')).toEqual(h);
        // A store from before: the column is added when it is opened, its rows read as they were.
        const old = new DatabaseSync(path); old.exec('ALTER TABLE messages DROP COLUMN reasoning_content'); old.close();
        const b = new NodeSqliteAdapter(path);
        expect(await b.loadHistory('c1')).toEqual([msg(0), { ...h[1], reasoning_content: undefined }].map(m => JSON.parse(JSON.stringify(m))));
        await b.replaceMessages('c1', h);
        expect(await b.loadHistory('c1')).toEqual(h);
    });
});

describe('replaceMessages', () => {
    it('appending writes only the new messages: the stored ones keep their rows', async () => {
        const { a, peek } = setup();
        const h = [msg(0), msg(1), msg(2)];
        await a.replaceMessages('c1', h);
        const db = peek(); const before = ids(db);
        await a.replaceMessages('c1', [...h, msg(3), msg(4)]);
        const after = ids(db);
        expect(after.slice(0, 3)).toEqual(before);                          // not deleted and inserted again
        expect(after.length).toBe(5);
        expect(await a.loadHistory('c1')).toEqual([...h, msg(3), msg(4)]);
    });
    it('a message changed in the middle (a tool result trimmed) is written again from there on', async () => {
        const { a, peek } = setup();
        const h = [msg(0), msg(1), { role: 'tool', content: 'x'.repeat(50), tool_call_id: 't' }, msg(3)];
        await a.replaceMessages('c1', h);
        const db = peek(); const before = ids(db);
        const h2 = [h[0], h[1], { role: 'tool', content: 'x'.repeat(10) + '[trimmed]', tool_call_id: 't' }, h[3]];
        await a.replaceMessages('c1', h2);
        const after = ids(db);
        expect(after.slice(0, 2)).toEqual(before.slice(0, 2));
        expect(after[2]).not.toBe(before[2]);
        expect(await a.loadHistory('c1')).toEqual(h2);
    });
    it('a same-length edit in the middle, tool calls and array content are noticed too', async () => {
        const { a } = setup();
        const h: any[] = [msg(0), { role: 'assistant', content: '', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read_file', arguments: '{"path":"A"}' } }] },
            { role: 'user', content: [{ type: 'text', text: 'see' }] }];
        await a.replaceMessages('c1', h);
        const h2: any[] = [msg(0), { ...h[1], tool_calls: [{ ...h[1].tool_calls[0], function: { name: 'read_file', arguments: '{"path":"B"}' } }] }, { role: 'user', content: [{ type: 'text', text: 'saw' }] }];
        await a.replaceMessages('c1', h2);
        expect(await a.loadHistory('c1')).toEqual(h2);
    });
    it('a shorter history (a rewind) removes the tail', async () => {
        const { a } = setup();
        await a.replaceMessages('c1', [msg(0), msg(1), msg(2), msg(3)]);
        await a.replaceMessages('c1', [msg(0), msg(1)]);
        expect(await a.loadHistory('c1')).toEqual([msg(0), msg(1)]);
        await a.replaceMessages('c1', [msg(0), msg(1), msg(9)]);
        expect(await a.loadHistory('c1')).toEqual([msg(0), msg(1), msg(9)]);
        await a.replaceMessages('c1', []);
        expect(await a.loadHistory('c1')).toBeNull();
    });
    it('rows another process changed are not trusted: the chat is written in full again', async () => {
        const { a, path, peek } = setup();
        await a.replaceMessages('c1', [msg(0), msg(1), msg(2)]);
        const other = peek(); other.exec("DELETE FROM messages WHERE chat_id = 'c1' AND seq = 1"); other.close();
        await a.replaceMessages('c1', [msg(0), msg(1), msg(2), msg(3)]);
        expect(await a.loadHistory('c1')).toEqual([msg(0), msg(1), msg(2), msg(3)]);
        void path;
    });
    it('after a compaction the next save starts from the new generation', async () => {
        const { a } = setup();
        const pre = [msg(0), msg(1), msg(2), msg(3)];
        await a.replaceMessages('c1', pre);
        const post = [msg(0), { role: 'user', content: '[SYSTEM: compacted]' }];
        await a.compactHistory('c1', pre, post);
        await a.replaceMessages('c1', [...post, msg(7)]);
        expect(await a.loadHistory('c1')).toEqual([...post, msg(7)]);
    });
    it('a deleted chat that is saved again is written in full', async () => {
        const { a } = setup();
        await a.replaceMessages('c1', [msg(0), msg(1)]);
        await a.deleteChat('c1');
        await a.replaceMessages('c1', [msg(0), msg(1), msg(2)]);
        expect(await a.loadHistory('c1')).toEqual([msg(0), msg(1), msg(2)]);
    });
    it('an unchanged history writes nothing, and a large one is cheap to save again', async () => {
        const { a, peek } = setup();
        const h = Array.from({ length: 600 }, (_, i) => i % 3 === 2 ? { role: 'tool', content: 't'.repeat(20 * 1024), tool_call_id: 'x' } : msg(i));
        await a.replaceMessages('c1', h);
        const db = peek(); const before = ids(db);
        const t0 = performance.now();
        await a.replaceMessages('c1', [...h, msg(600)]);
        const ms = performance.now() - t0;
        expect(ids(db).slice(0, 600)).toEqual(before);
        expect(ms).toBeLessThan(60);                                        // the full rewrite of 4 MB took 40-120 ms
    });
});

describe('deleteChat (codex R608, R609)', () => {
    it('removes the chat\'s turn log with it, and leaves other chats alone', async () => {
        const { a, peek } = setup();
        await a.replaceMessages('c1', [msg(0)]); await a.replaceMessages('c2', [msg(0)]);
        await a.logTurn({ ts: new Date().toISOString(), chatId: 'c1', type: 'model', response: 'secret-c1' });
        await a.logTurn({ ts: new Date().toISOString(), chatId: 'c2', type: 'model', response: 'keep-c2' });
        await a.deleteChat('c1');
        const db = peek();
        expect((db.prepare('SELECT COUNT(*) n FROM turn_log WHERE chat_id = ?').get('c1') as any).n).toBe(0);
        expect((db.prepare('SELECT COUNT(*) n FROM turn_log WHERE chat_id = ?').get('c2') as any).n).toBe(1);
        expect((db.prepare("SELECT COUNT(*) n FROM turn_log_fts WHERE turn_log_fts MATCH 'secret'").get() as any).n).toBe(0);
        expect((a as any)._saved.has('c1')).toBe(false);   // and the incremental-save cache of the deleted chat (codex R631)
        expect((a as any)._saved.has('c2')).toBe(true);
    });
});


describe('turn log', () => {
    it('keeps request latency, first-token time and finish reason in `meta`, in a new store and in one made before the column', async () => {
        const { path, a, peek } = setup();
        await a.logTurn({ chatId: 'c1', model: 'm', response: 'ok', latencyMs: 1200, ttftMs: 300, finishReason: 'stop' });
        await a.logTurn({ chatId: 'c1', model: 'm', response: 'no timing' });
        const row = (peek().prepare('SELECT meta FROM turn_log ORDER BY id').all() as any[]).map(r => r.meta);
        expect(JSON.parse(row[0])).toEqual({ latencyMs: 1200, ttftMs: 300, finishReason: 'stop' });
        expect(row[1]).toBeNull();
        await a.close();
        const old = peek(); old.exec('ALTER TABLE turn_log DROP COLUMN meta'); old.close();    // a store from before the column
        const b = new NodeSqliteAdapter(path);
        await b.logTurn({ chatId: 'c1', model: 'm', response: 'again', latencyMs: 5 });
        expect((peek().prepare('SELECT meta FROM turn_log ORDER BY id DESC LIMIT 1').get() as any).meta).toContain('"latencyMs":5');
    });
    it('makes an existing world-readable store private to the user', async () => {
        const d = mkdtempSync(join(tmpdir(), 'fg-sql-')); dirs.push(d);
        const path = join(d, 's.db'); writeFileSync(path, ''); chmodSync(path, 0o644);
        const a = new NodeSqliteAdapter(path); await a.syncChatList([]);
        expect(statSync(path).mode & 0o777).toBe(0o600);
    });
});
