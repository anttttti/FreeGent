// fetch-blacklist.test.ts — direct unit tests for the timed per-domain fetch blacklist
// (fetch-blacklist.ts): blocked/allowed classification, TTL expiry pruning, URL/host
// edge cases, and the annotate/strip helpers. Previously only touched indirectly by
// tests/fetch-body-failure.test.ts. localStorage is jsdom's real implementation; each
// test clears the 'fg_fetch_blacklist' key before and after.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const KEY = 'fg_fetch_blacklist';
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

let bl: any;
beforeEach(async () => {
    localStorage.removeItem(KEY);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'info').mockImplementation(() => {});
    bl = await import('../fetch-blacklist.ts');
});
afterEach(() => {
    localStorage.removeItem(KEY);
    vi.restoreAllMocks();
});

function stored(): Record<string, number> {
    return JSON.parse(localStorage.getItem(KEY) ?? '{}');
}

describe('blacklistAdd / blacklistHas', () => {
    it('adds the hostname of a blocked URL and classifies it as blacklisted', () => {
        bl.blacklistAdd('https://BlockedSite.example/path?a=1');
        expect(bl.blacklistHas('https://blockedsite.example/other')).toBe(true);
    });

    it('stores the entry with a ~1-week expiry timestamp', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
        try {
            bl.blacklistAdd('https://example.com/x');
            const data = stored();
            expect(data['example.com']).toBe(Date.now() + WEEK_MS);
        } finally { vi.useRealTimers(); }
    });

    it('leaves other hosts untouched', () => {
        bl.blacklistAdd('https://good.example/a');
        expect(bl.blacklistHas('https://bad.example/a')).toBe(false);
        expect(Object.keys(stored())).toEqual(['good.example']);
    });

    it('refreshes the expiry on a repeat failure', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
        try {
            bl.blacklistAdd('https://example.com/a');
            const first = stored()['example.com'];
            vi.advanceTimersByTime(3 * 24 * 60 * 60 * 1000); // 3 days later
            bl.blacklistAdd('https://example.com/b');
            expect(stored()['example.com']).toBe(first + 3 * 24 * 60 * 60 * 1000);
        } finally { vi.useRealTimers(); }
    });

    it('ignores an unparseable URL', () => {
        bl.blacklistAdd('not a url');
        expect(localStorage.getItem(KEY)).toBeNull();
        expect(bl.blacklistHas('not a url')).toBe(false);
    });
});

describe('expiry pruning', () => {
    it('drops an expired entry on read and classifies the host as allowed', () => {
        localStorage.setItem(KEY, JSON.stringify({ 'old.example': Date.now() - 1000 }));
        expect(bl.blacklistHas('https://old.example/')).toBe(false);
    });

    it('keeps an entry that expires in the future', () => {
        localStorage.setItem(KEY, JSON.stringify({ 'live.example': Date.now() + WEEK_MS }));
        expect(bl.blacklistHas('https://live.example/')).toBe(true);
    });

    it('prunes expired entries from the store when adding a new one', () => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-09T12:00:00Z'));
        try {
            localStorage.setItem(KEY, JSON.stringify({ 'gone.example': Date.now() - 1 }));
            bl.blacklistAdd('https://fresh.example/');
            expect(Object.keys(stored()).sort()).toEqual(['fresh.example']);
        } finally { vi.useRealTimers(); }
    });

    it('treats a corrupt store as empty', () => {
        localStorage.setItem(KEY, '{not json');
        expect(bl.blacklistHas('https://any.example/')).toBe(false);
        bl.blacklistAdd('https://fine.example/');
        expect(Object.keys(stored())).toEqual(['fine.example']);
    });

    it('treats an array-shaped store as empty', () => {
        localStorage.setItem(KEY, JSON.stringify([1, 2, 3]));
        expect(bl.blacklistHas('https://any.example/')).toBe(false);
    });
});

describe('blacklistRemove', () => {
    it('removes the host after a successful fetch', () => {
        bl.blacklistAdd('https://once.example/a');
        expect(bl.blacklistHas('https://once.example/b')).toBe(true);
        bl.blacklistRemove('https://once.example/b');
        expect(bl.blacklistHas('https://once.example/c')).toBe(false);
    });

    it('is a no-op for a host that was never blacklisted', () => {
        bl.blacklistAdd('https://kept.example/a');
        bl.blacklistRemove('https://other.example/a');
        expect(bl.blacklistHas('https://kept.example/a')).toBe(true);
    });

    it('ignores an unparseable URL', () => {
        bl.blacklistRemove('');
        expect(localStorage.getItem(KEY)).toBeNull();
    });
});

describe('host classification edge cases', () => {
    it('matches subdomain variants of the blacklisted host, not the parent domain', () => {
        bl.blacklistAdd('https://www.deep.example.com/a');
        expect(bl.blacklistHas('https://deep.example.com/a')).toBe(false); // parent not covered
        expect(bl.blacklistHas('https://www.deep.example.com/b')).toBe(true);
    });

    it('ignores the port when classifying', () => {
        bl.blacklistAdd('https://porty.example:8443/a');
        expect(bl.blacklistHas('http://porty.example:9000/b')).toBe(true);
    });

    it('classifies IPv4 hosts literally', () => {
        bl.blacklistAdd('http://192.168.1.50:8080/x');
        expect(bl.blacklistHas('http://192.168.1.50:8080/y')).toBe(true);
        expect(bl.blacklistHas('http://192.168.1.51/y')).toBe(false);
    });

    it('classifies IPv6 hosts consistently (URL parsing keeps the brackets)', () => {
        bl.blacklistAdd('http://[::1]:3000/x');
        expect(bl.blacklistHas('http://[::1]:4000/y')).toBe(true);
        expect(stored()['[::1]']).toBeDefined();
        expect(bl.blacklistHas('http://[::2]/y')).toBe(false);
    });

    it('handles localhost variants as distinct hosts', () => {
        bl.blacklistAdd('http://localhost:11434/x');
        expect(bl.blacklistHas('http://localhost:9000/y')).toBe(true);
        expect(bl.blacklistHas('http://127.0.0.1:9000/y')).toBe(false);
    });

    it('lowercases the hostname for comparison', () => {
        bl.blacklistAdd('https://MIXED.Case.Example/A');
        expect(bl.blacklistHas('https://mixed.case.example/B')).toBe(true);
    });

    it('classifies empty-string input as not blacklisted', () => {
        expect(bl.blacklistHas('')).toBe(false);
    });
});

describe('annotateUrl / stripUnavailable', () => {
    it('appends the UNAVAILABLE suffix to a blacklisted URL', () => {
        bl.blacklistAdd('https://blocked.example/a');
        expect(bl.annotateUrl('https://blocked.example/a')).toBe('https://blocked.example/a [UNAVAILABLE]');
    });

    it('leaves a non-blacklisted URL unchanged', () => {
        expect(bl.annotateUrl('https://free.example/a')).toBe('https://free.example/a');
    });

    it('is idempotent on an already-annotated URL', () => {
        bl.blacklistAdd('https://blocked.example/a');
        const once = bl.annotateUrl('https://blocked.example/a');
        expect(bl.annotateUrl(once)).toBe(once);
    });

    it('returns empty input unchanged', () => {
        expect(bl.annotateUrl('')).toBe('');
    });

    it('stripUnavailable recovers the raw URL, and is a no-op without the suffix', () => {
        expect(bl.stripUnavailable('https://blocked.example/a [UNAVAILABLE]')).toBe('https://blocked.example/a');
        expect(bl.stripUnavailable('https://plain.example/a')).toBe('https://plain.example/a');
        expect(bl.stripUnavailable('')).toBe('');
    });

    it('annotate then strip round-trips the raw URL', () => {
        bl.blacklistAdd('https://loop.example/a');
        const url = 'https://loop.example/a';
        expect(bl.stripUnavailable(bl.annotateUrl(url))).toBe(url);
    });
});

describe('window bridge', () => {
    it('exposes all five public functions on window', () => {
        const W = window as any;
        for (const fn of ['blacklistAdd', 'blacklistRemove', 'blacklistHas', 'annotateUrl', 'stripUnavailable']) {
            expect(typeof W[fn]).toBe('function');
        }
    });
});
describe('the entry cap', () => {
    it('keeps at most 500 hosts, dropping the ones that expire soonest', () => {
        const old: Record<string, number> = {};
        for (let i = 0; i < 500; i++) old[`h${i}.example`] = Date.now() + 1000 + i;   // h0 expires first
        localStorage.setItem(KEY, JSON.stringify(old));
        bl.blacklistAdd('https://new.example/x');
        const s = stored();
        expect(Object.keys(s).length).toBe(500);
        expect(s['new.example']).toBeGreaterThan(Date.now());
        expect(s['h0.example']).toBeUndefined();
        expect(s['h499.example']).toBeDefined();
    });
});
