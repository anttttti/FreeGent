// msg-queue.ts — FreeGent pending-message queue.
// Pure module; no DOM, no Ink, no imports — works in browser and JSDOM identically.
// The queue holds messages the user submitted while the agent was busy.
// Each message is either 'queued' (waits its turn) or 'steering' (interrupts the
// current turn as soon as it reaches the head of the queue).

export type QueueMode = 'steering' | 'queued';

export interface QueuedMsg {
    id:   string;
    text: string;
    mode: QueueMode;
    /** The chat the message was written in. It is sent there only: while another chat is open it stays parked. */
    chatId?: string | null;
}

const _queue: QueuedMsg[]            = [];
const _listeners = new Set<() => void>();
let   _nextId = 0;

function _notify(): void {
    for (const fn of _listeners) { try { fn(); } catch (e: any) { console.warn('[msg-queue] a listener failed:', e?.message); } }   // one failing subscriber must not skip the others or fail the mutation that already happened
}

// ── Mutations ──────────────────────────────────────────────────────────────────

export function enqueue(text: string, mode: QueueMode, chatId: string | null = null): QueuedMsg {
    const msg: QueuedMsg = { id: `mq${++_nextId}`, text, mode, chatId };
    _queue.push(msg);
    _notify();
    return msg;
}

export function cancel(id: string): void {
    const i = _queue.findIndex(m => m.id === id);
    if (i === -1) return;
    _queue.splice(i, 1);
    _notify();
}

/** Toggle or set the mode of a queued message. */
export function setMode(id: string, mode: QueueMode): void {
    const m = _queue.find(m => m.id === id);
    if (!m || m.mode === mode) return;
    m.mode = mode;
    _notify();
}

/** Move a message one slot toward the head (delta = -1) or tail (delta = 1). */
export function move(id: string, delta: -1 | 1): void {
    const i = _queue.findIndex(m => m.id === id);
    if (i === -1) return;
    const j = i + delta;
    if (j < 0 || j >= _queue.length) return;
    [_queue[i], _queue[j]] = [_queue[j], _queue[i]];
    _notify();
}

/** Remove and return the first message. */
export function shift(): QueuedMsg | undefined {
    if (!_queue.length) return undefined;
    const msg = _queue.shift()!;
    _notify();
    return msg;
}

// ── Reads ─────────────────────────────────────────────────────────────────────

/** Drop every queued message (the conversation they were written for is being replaced). */
export function clear(): void { if (_queue.length) { _queue.length = 0; _notify(); } }
/** Drop the messages written in one chat (the chat was deleted: its message at the head would block the others for good). */
export function dropChat(chatId: string): void {
    const n = _queue.length;
    for (let i = _queue.length - 1; i >= 0; i--) if (_queue[i].chatId === chatId) _queue.splice(i, 1);
    if (_queue.length !== n) _notify();
}
/** Put back, ahead of anything queued since, messages a failed replacement had cleared. */
export function restore(msgs: readonly QueuedMsg[]): void { if (msgs.length) { _queue.unshift(...msgs); _notify(); } }
export function peek(): QueuedMsg | undefined           { return _queue[0]; }
/** The first message that satisfies `eligible`: a message parked for another chat must not hold back the ones behind it that can run now (codex M11). */
export function peekWhere(eligible: (m: QueuedMsg) => boolean): QueuedMsg | undefined { return _queue.find(eligible); }
/** Remove and return the message with this id (the one `peekWhere` chose), whatever its place. */
export function take(id: string): QueuedMsg | undefined {
    const i = _queue.findIndex(m => m.id === id);
    if (i === -1) return undefined;
    const [msg] = _queue.splice(i, 1);
    _notify();
    return msg;
}
export function getAll(): readonly QueuedMsg[]          { return [..._queue]; }
export function size(): number                          { return _queue.length; }

// ── Pub/sub ───────────────────────────────────────────────────────────────────

export function subscribe(fn: () => void): () => void {
    _listeners.add(fn);
    return () => _listeners.delete(fn);
}
