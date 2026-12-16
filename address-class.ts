// address-class.ts — one reading of an IP address for the SSRF checks (dev-api.ts, privacy.ts; cf-worker/worker.js carries a copy that
// tests/address-class.test.ts holds equal on a vector set, because a Worker cannot import app code).
//
// 'linklocal' (169.254/16, fe80::/10: cloud metadata lives here) is never reachable through a proxy. 'private' is loopback, RFC 1918,
// CGNAT, unique-local, multicast, unspecified and reserved ranges. A host that carries an IPv4 address inside an IPv6 one (mapped, translated,
// NAT64, 6to4, IPv4-compatible) is judged as that IPv4 address. 'public' is everything else.
export type AddressClass = 'public' | 'private' | 'linklocal';

function _v4(a: string): number[] | null {
    const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    if (!m) return null;
    const n = m.slice(1).map(Number);
    return n.every(x => x <= 255) ? n : null;
}

/** The eight 16-bit groups of an IPv6 address in any spelling (compressed, expanded, with a dotted-quad tail), or null. */
export function ipv6Groups(a: string): number[] | null {
    if (!a.includes(':')) return null;
    let s = a;
    const tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
    if (tail) {
        const q = _v4(tail[1]);
        if (!q) return null;
        s = s.slice(0, -tail[1].length) + ((q[0] << 8) | q[1]).toString(16) + ':' + ((q[2] << 8) | q[3]).toString(16);
    }
    const halves = s.split('::');
    if (halves.length > 2) return null;
    const side = (t: string) => t === '' ? [] : t.split(':');
    const head = side(halves[0]), rest = halves.length === 2 ? side(halves[1]) : [];
    if (halves.length === 1 && head.length !== 8) return null;
    const fill = 8 - head.length - rest.length;
    if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
    const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill('0'), ...rest].map(g => /^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN);
    return groups.length === 8 && groups.every(n => !Number.isNaN(n)) ? groups : null;
}

function _classifyV4(x: number, y: number): AddressClass {
    if (x === 169 && y === 254) return 'linklocal';
    if (x === 0 || x === 10 || x === 127 || x >= 224) return 'private';
    if (x === 172 && y >= 16 && y <= 31) return 'private';
    if (x === 192 && y === 168) return 'private';
    if (x === 100 && y >= 64 && y <= 127) return 'private';
    if (x === 198 && (y === 18 || y === 19)) return 'private';
    return 'public';
}

export function classifyAddress(addr: string): AddressClass {
    const a = String(addr).toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const v4 = _v4(a);
    if (v4) return _classifyV4(v4[0], v4[1]);
    const g = ipv6Groups(a);
    if (!g) return 'private';   // not an address we can read: refuse rather than guess
    const low = (n: number) => _classifyV4(g[n] >> 8, g[n] & 255);
    const zeros = (n: number) => g.slice(0, n).every(v => v === 0);
    if (zeros(7) && g[7] <= 1) return 'private';                              // :: and ::1
    if (zeros(5) && g[5] === 0xffff) return low(6);                           // ::ffff:a.b.c.d (IPv4-mapped)
    if (zeros(4) && g[4] === 0xffff && g[5] === 0) return low(6);             // ::ffff:0:a.b.c.d (IPv4-translated, RFC 2765)
    if (zeros(6)) return low(6);                                               // ::a.b.c.d (IPv4-compatible, deprecated)
    if (g[0] === 0x64 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) return low(6);   // NAT64, RFC 6052
    if (g[0] === 0x64 && g[1] === 0xff9b) return 'private';                   // 64:ff9b:1::/48 local-use NAT64
    if (g[0] === 0x2002) return _classifyV4(g[1] >> 8, g[1] & 255);           // 6to4: the next 32 bits are the IPv4 address
    if (g[0] === 0x2001 && g[1] === 0) return 'private';                       // Teredo
    if ((g[0] & 0xffc0) === 0xfe80) return 'linklocal';
    if ((g[0] & 0xfe00) === 0xfc00 || (g[0] & 0xff00) === 0xff00) return 'private';   // unique-local, multicast
    return 'public';
}
