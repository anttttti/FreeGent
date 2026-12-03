// A dequeue waits for another tab's lease holder to answer; a second dequeue during that wait must not ping again or release the lease.
import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import * as MsgQueue from '../msg-queue.ts';

const lease = vi.hoisted(() => ({ acquire: vi.fn(), alive: vi.fn(), release: vi.fn() }));
vi.mock('../chat-lease', async (orig) => ({ ...(await orig<any>()), acquireChatLease: lease.acquire, chatLeaseHolderAlive: lease.alive, releaseChatLease: lease.release }));

const W: any = window;
beforeAll(async () => {
    W.matchMedia ??= () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
    await import('../chat-attachments.ts'); await import('../settings-ui.ts'); await import('../agent-core.ts'); await import('../chat-state.ts');
});
beforeEach(() => { MsgQueue.clear(); W.setAgentStreaming(false); W.setAiJob(''); vi.clearAllMocks(); vi.useFakeTimers(); });

describe('dequeue while the lease holder is being asked', () => {
    it('a second attempt returns at once: one ping, the first one decides, no lease is released under it', async () => {
        let answer!: (alive: boolean) => void;
        lease.acquire.mockReturnValue(false);                              // another tab holds the chat
        lease.alive.mockReturnValue(new Promise<boolean>(r => { answer = r; }));
        MsgQueue.enqueue('one', 'queued'); MsgQueue.enqueue('two', 'queued');
        const first = W._processQueue();
        await W._processQueue();                                           // while the first waits
        expect(lease.alive).toHaveBeenCalledTimes(1);
        expect(MsgQueue.getAll().map(m => m.text)).toEqual(['one', 'two']);
        answer(true);                                                      // the holder is alive: the message stays queued, tried again later
        await first;
        expect(lease.release).not.toHaveBeenCalled();
        expect(MsgQueue.size()).toBe(2);
        vi.useRealTimers(); MsgQueue.clear();
    });
});

describe('a message parked for another chat (codex M11, M12)', () => {
    it('does not hold back this chat\'s messages behind it, and a steering message of this chat still interrupts', async () => {
        W.setActiveChatId('chatB');
        lease.acquire.mockReturnValue(true);
        MsgQueue.enqueue('for A', 'queued', 'chatA');
        MsgQueue.enqueue('for B', 'queued', 'chatB');
        await W._processQueue();
        expect(MsgQueue.getAll().map(m => m.text)).toEqual(['for A']);          // B's message ran; A's stays parked
        const ctrl = new AbortController();
        W.setActiveAbortController(ctrl); W.setAgentStreaming(true);
        MsgQueue.enqueue('steer B', 'steering', 'chatB');
        expect(ctrl.signal.aborted).toBe(true);                                   // not blocked by the parked head
        W.setAgentStreaming(false); MsgQueue.clear(); W.setActiveChatId(null);
        vi.useRealTimers();
    });
});
