import { acquireChatLease, releaseChatLease, chatBusyInAnotherTab, chatLeaseHeld, LEASE_TTL_MS } from '../chat-lease.js';

beforeEach(() => localStorage.clear());

describe('chat lease (codex campaign 5, R5-01)', () => {
    it('a tab takes the lease of a free chat and gives it back', () => {
        expect(acquireChatLease('c1')).toBe(true);
        expect(localStorage.getItem('fg_lease_c1')).toBeTruthy();
        releaseChatLease('c1');
        expect(localStorage.getItem('fg_lease_c1')).toBeNull();
    });
    it('is not taken while another tab holds a fresh lease, and is taken once that one has run out', () => {
        localStorage.setItem('fg_lease_c1', JSON.stringify({ tab: 'other-tab', at: Date.now() }));
        expect(chatBusyInAnotherTab('c1')).toBe(true);
        expect(acquireChatLease('c1')).toBe(false);
        expect(JSON.parse(localStorage.getItem('fg_lease_c1')!).tab).toBe('other-tab');   // untouched
        localStorage.setItem('fg_lease_c1', JSON.stringify({ tab: 'other-tab', at: Date.now() - LEASE_TTL_MS - 1 }));
        expect(chatBusyInAnotherTab('c1')).toBe(false);
        expect(acquireChatLease('c1')).toBe(true);
        releaseChatLease('c1');
    });
    it('another chat is unaffected, and a tab does not block itself', () => {
        localStorage.setItem('fg_lease_c1', JSON.stringify({ tab: 'other-tab', at: Date.now() }));
        expect(acquireChatLease('c2')).toBe(true);
        expect(acquireChatLease('c2')).toBe(true);   // again, from the same tab
        releaseChatLease('c2');
    });
    it('releasing never removes another tab\'s lease', () => {
        localStorage.setItem('fg_lease_c1', JSON.stringify({ tab: 'other-tab', at: Date.now() }));
        releaseChatLease('c1');
        expect(localStorage.getItem('fg_lease_c1')).toBeTruthy();
    });
});

describe('opencode §7: a resumed tab does not take back a lease another tab acquired', () => {
    it('the heartbeat leaves a fresh lease of another tab alone, says the lease was lost once, and release does not delete it', async () => {
        vi.useFakeTimers();
        try {
            const { chatLeaseHeld } = await import('../chat-lease.js');
            const events: string[] = [];
            window.addEventListener('fg-lease-lost', (e: any) => events.push(e.detail.chatId));
            expect(acquireChatLease('c9')).toBe(true);
            // this tab is frozen; its lease runs out and another tab takes the chat
            vi.setSystemTime(Date.now() + LEASE_TTL_MS + 1000);
            localStorage.setItem('fg_lease_c9', JSON.stringify({ tab: 'other-tab', token: 'theirs', at: Date.now() }));
            vi.advanceTimersByTime(12_000);                                         // this tab's heartbeats resume
            const rec = JSON.parse(localStorage.getItem('fg_lease_c9')!);
            expect(rec.tab).toBe('other-tab');                                      // not overwritten
            expect(chatLeaseHeld('c9')).toBe(false);
            expect(events).toEqual(['c9']);                                         // announced once, not at every beat
            releaseChatLease('c9');
            expect(JSON.parse(localStorage.getItem('fg_lease_c9')!).tab).toBe('other-tab');   // still theirs
        } finally { vi.useRealTimers(); }
    });
    it('a tab that lost its lease does not take the chat back when the other tab is done and its record is gone', async () => {
        vi.useFakeTimers();
        try {
            expect(acquireChatLease('c7')).toBe(true);
            vi.setSystemTime(Date.now() + LEASE_TTL_MS + 1000);
            localStorage.setItem('fg_lease_c7', JSON.stringify({ tab: 'other-tab', token: 'theirs', at: Date.now() }));
            vi.advanceTimersByTime(6000);                                           // this tab notices the loss
            localStorage.removeItem('fg_lease_c7');                                 // the other tab finished and released
            vi.advanceTimersByTime(20_000);                                         // this tab's heartbeats go on
            expect(localStorage.getItem('fg_lease_c7')).toBeNull();                 // and write nothing
            expect(chatBusyInAnotherTab('c7')).toBe(false);
            expect(acquireChatLease('c7')).toBe(true);                              // its next turn takes the lease the normal way
            releaseChatLease('c7');
        } finally { vi.useRealTimers(); }
    });
    it('a lease nobody took over keeps being refreshed', () => {
        vi.useFakeTimers();
        try {
            expect(acquireChatLease('c8')).toBe(true);
            const first = JSON.parse(localStorage.getItem('fg_lease_c8')!).at;
            vi.advanceTimersByTime(6000);
            expect(JSON.parse(localStorage.getItem('fg_lease_c8')!).at).toBeGreaterThan(first);
            releaseChatLease('c8');
        } finally { vi.useRealTimers(); }
    });
});

describe('a lease left behind by a page that is gone (reload, crash) is not "another tab"', () => {
    it('chatLeaseHolderAlive: nobody answers -> the stale record is removed and the lease can be taken at once; a live holder answers -> it stays', async () => {
        const { chatLeaseHolderAlive } = await import('../chat-lease.js');
        if (typeof BroadcastChannel === 'undefined') return;                       // no channel in this environment: the TTL stays the rule
        // a record of a tab that no longer exists, written 2 seconds ago (well inside the 20 s TTL)
        localStorage.setItem('fg_lease_gone', JSON.stringify({ tab: 'dead-tab', token: 't', at: Date.now() - 2000 }));
        expect(chatBusyInAnotherTab('gone')).toBe(true);
        expect(await chatLeaseHolderAlive('gone')).toBe(false);
        expect(localStorage.getItem('fg_lease_gone')).toBeNull();
        expect(acquireChatLease('gone')).toBe(true);
        releaseChatLease('gone');

        // another page that really holds it answers the ping
        localStorage.setItem('fg_lease_live', JSON.stringify({ tab: 'live-tab', token: 't', at: Date.now() }));
        const other = new BroadcastChannel('fg-chat-lease');
        const reply = new BroadcastChannel('fg-chat-lease');
        other.onmessage = (ev: MessageEvent) => { if (ev.data?.type === 'ping' && ev.data.chatId === 'live') reply.postMessage({ type: 'pong', chatId: 'live', nonce: ev.data.nonce }); };
        try {
            expect(await chatLeaseHolderAlive('live')).toBe(true);
            expect(localStorage.getItem('fg_lease_live')).toBeTruthy();
            expect(acquireChatLease('live')).toBe(false);
        } finally { other.close(); reply.close(); }

        // a holder too busy to answer in time, but which refreshed its record during the wait, keeps it (opencode ODR-03)
        localStorage.setItem('fg_lease_busy', JSON.stringify({ tab: 'busy-tab', token: 't', at: Date.now() - 2000 }));
        const busy = new BroadcastChannel('fg-chat-lease');
        busy.onmessage = (ev: MessageEvent) => { if (ev.data?.type === 'ping' && ev.data.chatId === 'busy') localStorage.setItem('fg_lease_busy', JSON.stringify({ tab: 'busy-tab', token: 't', at: Date.now() })); };
        try {
            expect(await chatLeaseHolderAlive('busy')).toBe(false);
            expect(localStorage.getItem('fg_lease_busy')).toBeTruthy();
            expect(acquireChatLease('busy')).toBe(false);
        } finally { busy.close(); localStorage.removeItem('fg_lease_busy'); }
    });
    it('nothing to ask when the chat is free or the record is our own', async () => {
        const { chatLeaseHolderAlive } = await import('../chat-lease.js');
        expect(await chatLeaseHolderAlive('free')).toBe(false);
        expect(await chatLeaseHolderAlive(null)).toBe(false);
    });
});

describe('a lease lost to another tab', () => {
    it('stays lost when the next acquire does not stand', () => {
        vi.useFakeTimers();
        try {
            expect(acquireChatLease('c9')).toBe(true);
            localStorage.setItem('fg_lease_c9', JSON.stringify({ tab: 'other-tab', at: Date.now() }));
            vi.advanceTimersByTime(5_000);   // the heartbeat finds the chat taken
            expect(chatLeaseHeld('c9')).toBe(false);
            const set = Storage.prototype.setItem;   // the other tab writes right after ours: the read-back sees its record
            vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) { set.call(this, k, v); if (k === 'fg_lease_c9') set.call(this, k, JSON.stringify({ tab: 'other-tab', at: Date.now() })); });
            localStorage.removeItem('fg_lease_c9');
            expect(acquireChatLease('c9')).toBe(false);
            expect(chatLeaseHeld('c9')).toBe(false);   // the save gate stays closed
        } finally { vi.restoreAllMocks(); vi.useRealTimers(); }
    });
});

describe('the heartbeat reads its stamp back (F-R18-1)', () => {
    it('a tab whose stamp another tab overwrote in the same instant says the lease was lost', () => {
        vi.useFakeTimers();
        try {
            const events: string[] = [];
            const on = (e: any) => events.push(e.detail.chatId);
            window.addEventListener('fg-lease-lost', on);
            expect(acquireChatLease('c11')).toBe(true);
            const real = Storage.prototype.setItem;
            const spy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, k: string, v: string) {
                real.call(this, k, v);
                if (k === 'fg_lease_c11') real.call(this, k, JSON.stringify({ tab: 'other-tab', token: 'theirs', at: Date.now() }));   // the other tab's write lands right after ours
            });
            vi.advanceTimersByTime(6_000);   // one beat
            spy.mockRestore();
            expect(chatLeaseHeld('c11')).toBe(false);
            expect(events).toEqual(['c11']);
            window.removeEventListener('fg-lease-lost', on);
        } finally { vi.useRealTimers(); }
    });
});
