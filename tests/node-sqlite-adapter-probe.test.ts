// Pinned to behavior as of 2026-12-10 20:35, evening examination (Wave Q2).
// These tests PIN current (buggy where noted) behavior of node-sqlite-adapter.ts — they are
// regression pins for the findings in notes/2026-12-10_waveQ2_sqlite.md, not endorsements.
import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NodeSqliteAdapter } from '../node-sqlite-adapter.ts';

const dirs: string[] = [];
function setup() {
    const d = mkdtempSync(join(tmpdir(), 'fg-sql-q2-')); dirs.push(d);
    return { path: join(d, 's.db'), a: new NodeSqliteAdapter(join(d, 's.db')) };
}
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const row = (a: NodeSqliteAdapter, sql: string, ...p: any[]) => (a as any)._db.prepare(sql).get(...p);

describe('created_at fidelity (pinned bug — Wave Q2 finding)', () => {
    it('a chat auto-created by setChatRole keeps Date.now() as created_at even after a later syncChatList with the real earlier time', async () => {
        const { a } = setup();
        await a.setChatRole('c1', 'coder');            // defensive bare row: created_at = now
        const auto = row(a, 'SELECT created_at FROM chats WHERE id = ?', 'c1');
        const earlier = Date.now() - 10 * 86_400_000;
        await a.syncChatList([{ id: 'c1', name: 'Real', createdAt: earlier, lastAt: Date.now() }]);
        const after = row(a, 'SELECT created_at, name FROM chats WHERE id = ?', 'c1');
        // PINNED BUG: syncChatList's ON CONFLICT update touches only name/last_at, so the
        // invented created_at survives forever even though the caller supplied the real one.
        expect(after.name).toBe('Real');
        expect(after.created_at).toBe(auto.created_at);
        expect(after.created_at).toBeGreaterThan(earlier);
    });

    it('the same happens for a chat auto-created by saveRawMessage', async () => {
        const { a } = setup();
        await a.saveRawMessage('c2', { role: 'assistant', content: 'x', kind: 'fn_tag_strip' });
        const auto = row(a, 'SELECT created_at FROM chats WHERE id = ?', 'c2');
        await a.syncChatList([{ id: 'c2', name: 'Real', createdAt: 1000, lastAt: 2000 }]);
        expect(row(a, 'SELECT created_at FROM chats WHERE id = ?', 'c2').created_at).toBe(auto.created_at);
    });

    it('a chat created normally by syncChatList first keeps its own created_at on later syncs', async () => {
        const { a } = setup();
        await a.syncChatList([{ id: 'c3', name: 'A', createdAt: 1000, lastAt: 1000 }]);
        await a.syncChatList([{ id: 'c3', name: 'B', createdAt: 5000, lastAt: 5000 }]);
        const r = row(a, 'SELECT created_at, name FROM chats WHERE id = ?', 'c3');
        expect(r).toEqual({ created_at: 1000, name: 'B' });   // first-write-wins, by design here
    });
});

describe('turn_log timestamps and retention (pinned behavior)', () => {
    it('a non-ISO ts escapes the 30-day prune silently (lexicographic comparison)', async () => {
        const { a } = setup();
        // "2020-01-01T00:00:00+13:00" sorts AFTER any 2026 UTC ISO cutoff, so an ancient
        // record written with a +HH:MM suffix never matches `ts < cutoff`.
        await a.logTurn({ ts: '2020-01-01T00:00:00+13:00', chatId: 'c1', response: 'ancient' });
        await a.logTurn({ ts: 'garbage', chatId: 'c1', response: 'unparseable' });
        const removed = await a.pruneOldTurnLog();
        // PINNED: 'garbage' > cutoff stays (leaked forever); '2020-...+13:00' is removed only
        // because its date prefix happens to sort before the cutoff — a same-era local-time
        // stamp (e.g. '2026-11-01T00:00:00+13:00' for a 31-day-old turn) would also leak.
        expect(removed).toBe(1);
        const n = row(a, 'SELECT COUNT(*) AS n FROM turn_log').n;
        expect(n).toBe(1);
        expect(row(a, 'SELECT response FROM turn_log').response).toBe('unparseable');
    });

    it('pruneOldTurnLog swallows DB errors and returns the count so far (silent catch, no warning)', async () => {
        const { a } = setup();
        await a.logTurn({ ts: new Date(Date.now() - 40 * 86_400_000).toISOString(), chatId: 'c1', response: 'old' });
        // Break the table out from under the prune to force the DELETE to fail:
        (a as any)._db.exec('ALTER TABLE turn_log RENAME TO turn_log_hidden');
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const removed = await a.pruneOldTurnLog();
        // PINNED: the catch at node-sqlite-adapter.ts:73 returns 0 with no console output at all.
        expect(removed).toBe(0);
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it('meta JSON stores all three keys whenever any one timing field is present (others null)', async () => {
        const { a } = setup();
        await a.logTurn({ chatId: 'c1', finishReason: 'stop' });
        const meta = JSON.parse(row(a, 'SELECT meta FROM turn_log').meta);
        expect(meta).toEqual({ latencyMs: null, ttftMs: null, finishReason: 'stop' });
    });
});

describe('loadHistory round-trip pins', () => {
    it('empty-string content stays empty string (falsy check on name/tool_call_id only affects those fields)', async () => {
        const { a } = setup();
        await a.replaceMessages('c1', [{ role: 'assistant', content: '', tool_call_id: '', name: '' }]);
        const h = await a.loadHistory('c1');
        expect(h).toEqual([{ role: 'assistant', content: '' }]);   // empty name/tool_call_id dropped by the truthy spreads
    });

    it('content "null" (string) is not confused with JSON null content', async () => {
        const { a } = setup();
        await a.replaceMessages('c1', [{ role: 'user', content: null }, { role: 'user', content: 'null' }]);
        const h = await a.loadHistory('c1');
        expect(h).toEqual([{ role: 'user', content: null }, { role: 'user', content: 'null' }]);
    });
});

describe('a damaged row (R120 N1, N2)', () => {
    it('loadHistory keeps the chat when one row has a damaged tool_calls or content_json column', async () => {
        const { a } = setup();
        await a.replaceMessages('c1', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok', tool_calls: [{ id: 'x' }] }]);
        row(a, "UPDATE messages SET tool_calls = '{broken' WHERE role = 'assistant'");
        const h = await a.loadHistory('c1');
        expect(h?.map((m: any) => m.content)).toEqual(['hi', 'ok']);
        expect(h?.[1].tool_calls).toBeUndefined();
    });
    it('logTurn stores an epoch number as ISO text', async () => {
        const { a } = setup();
        await a.logTurn({ chatId: 'c1', ts: Date.UTC(2026, 11, 1) });
        expect(row(a, 'SELECT ts FROM turn_log').ts).toBe('2026-12-01T00:00:00.000Z');
    });
});
