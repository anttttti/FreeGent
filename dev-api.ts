// dev-api.ts — FreeGent: the dev/preview server's /api/* endpoints and key handling (Node only).
//
// Loaded by vite.config.ts; never imported by browser code.
//
// Security model
// ──────────────
// - API keys loaded from ~/.config/freegent/credentials (or .env) never reach the browser. The page
//   receives placeholders ("__fgsk__fg_gemini_key__"); /api/proxy swaps in the real key only when
//   the request goes to that provider's own hosts over HTTPS (KEY_HOSTS). A page, preview or agent
//   can make the server *use* a key with its provider, but can't read it or send it elsewhere.
// - Every /api/* request needs the per-install token in X-FG-Token. On a localhost-bound server the
//   token is embedded in the page; on a LAN-bound server it's not — open the URL printed at
//   startup, which carries it once (#fg_token=…), and the page keeps it in localStorage.
// - /api/proxy refuses to reach the dev server itself (by address and port, after DNS, on every
//   redirect hop), so nothing can route a request back into /api/* through it.
// - /api/execute runs with credentials stripped from the environment (secret-env.ts). It still runs
//   as the user; see the approval defaults in config.ts.

import { execFile, spawn, spawnSync } from 'node:child_process';
import { execTimeoutMs } from './exec-limits.js';
import { mkdtemp, rm, writeFile, mkdir, readdir, open } from 'node:fs/promises';
import { constants } from 'node:fs';
import { configDir, loadDotenv } from './dotenv.js';
import { readFileSync, writeFileSync, mkdirSync, chmodSync, realpathSync } from 'node:fs';
import { join, dirname, basename, normalize, relative, sep } from 'node:path';
import { tmpdir, networkInterfaces, homedir } from 'node:os';
import { promisify } from 'node:util';
import { createGunzip, createBrotliDecompress, createInflate } from 'node:zlib';
import { lookup } from 'node:dns/promises';
import { lookup as lookupCb, type LookupAddress } from 'node:dns';
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { scrubEnv } from './secret-env.js';
import { injectIntoHead } from './html-inject.js';

const execFileAsync = promisify(execFile);

// ── Keys ──────────────────────────────────────────────────────────────────────

// Environment variable → FreeGent settings key. The first variable found wins per settings key.
export const KEY_MAP: Array<[string, string]> = [
    ['GEMINI_API_KEY',        'fg_gemini_key'],
    ['GOOGLE_API_KEY',        'fg_gemini_key'],
    ['GROQ_API_KEY',          'fg_groq_key'],
    ['NVIDIA_API_KEY',        'fg_nvidia_key'],
    ['OPENROUTER_API_KEY',    'fg_openrouter_key'],
    ['TOKENHARBOR_API_KEY',   'fg_tokenharbor_key'],
    ['KILO_API_KEY',          'fg_kilo_key'],
    ['VERCEL_API_KEY',        'fg_vercel_key'],
    ['MOONMATH_API_KEY',      'fg_moonmath_key'],
    ['REQUESTY_API_KEY',      'fg_requesty_key'],
    ['NUMES_API_KEY',         'fg_numes_key'],
    ['NUMES_AI_KEY',          'fg_numes_key'],
    ['VULTR_API_KEY',         'fg_vultr_key'],
    ['VULTR_INFERENCE_API_KEY', 'fg_vultr_key'],
    ['NOUSPORTAL_API_KEY',    'fg_nous_key'],
    ['NOUS_API_KEY',          'fg_nous_key'],
    ['OPENAI_API_KEY',        'fg_openai_key'],
    ['TAVILY_API_KEY',        'fg_tavily_key'],
    ['HF_API_KEY',            'fg_hf_key'],
    ['HUGGINGFACE_API_KEY',   'fg_hf_key'],
    ['BRAVE_API_KEY',         'fg_brave_key'],
    ['GITHUB_TOKEN',          'fg_github_token'],
    ['STACKEXCHANGE_API_KEY', 'fg_stackexchange_key'],
];

// The one API host each server key may be sent to (exact match — no subdomains, so a key can't
// reach a user-content subdomain of a provider's domain). A placeholder aimed at any other host
// is refused, so a prompt-injected request can't carry a key to an attacker.
export const KEY_HOSTS: Record<string, string[]> = {
    fg_gemini_key:        ['generativelanguage.googleapis.com'],
    fg_groq_key:          ['api.groq.com'],
    fg_nvidia_key:        ['integrate.api.nvidia.com'],
    fg_openrouter_key:    ['openrouter.ai'],
    fg_tokenharbor_key:   ['tokenharbor.ai'],
    fg_kilo_key:          ['api.kilo.ai'],
    fg_vercel_key:        ['ai-gateway.vercel.sh'],
    fg_moonmath_key:      ['zro.moonmath.ai'],
    fg_requesty_key:      ['router.requesty.ai'],
    fg_numes_key:         ['api.numes.ai'],
    fg_vultr_key:         ['api.vultrinference.com'],
    fg_nous_key:          ['inference-api.nousresearch.com'],
    fg_openai_key:        ['api.openai.com'],
    fg_tavily_key:        ['api.tavily.com'],
    fg_hf_key:            ['router.huggingface.co'],
    fg_brave_key:         ['api.search.brave.com'],
    fg_github_token:      ['api.github.com'],
    fg_stackexchange_key: ['api.stackexchange.com'],
};

export const placeholderFor = (fgKey: string): string => `__fgsk__${fgKey}__`;
const _PLACEHOLDER_RE = /__fgsk__(fg_[a-z0-9_]+?)__/g;

// Settings key → value, from the environment (after loadDotenv).
export function serverKeys(env: Record<string, string | undefined> = process.env): Record<string, string> {
    const keys: Record<string, string> = {};
    for (const [envVar, fgKey] of KEY_MAP) {
        if (keys[fgKey]) continue;
        const val = env[envVar] ?? '';
        if (val) keys[fgKey] = val;
    }
    return keys;
}

// What the page learns about each server key: a short hash, never the value. The page uses the
// hash to delete copies of the key that older versions saved into localStorage.
export function serverKeyStatus(keys: Record<string, string>): Record<string, string> {
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(keys))
        out[k] = createHash('sha256').update(v).digest('hex').slice(0, 16);
    return out;
}

function _hostAllowed(host: string, allowed: string[]): boolean {
    return allowed.includes(host);
}

// Per-IP token-failure throttle: blocks brute-force attempts on the X-FG-Token header.
const _tokenFailures = new Map<string, { count: number; resetAt: number }>();
const _TOKEN_FAIL_MAX = 30;
const _TOKEN_FAIL_WINDOW_MS = 60_000;
// A key with a forwarded address ("127.0.0.1|203.0.113.7") also counts against its loopback peer as a whole, at ten times the limit: the header is the proxy's
// to set, but a sandboxed process on this machine reaches the server from the same loopback address and could otherwise try a new "address" per request (S11).
const _LOOPBACK_FAIL_MAX = _TOKEN_FAIL_MAX * 10;
const _peerKey = (ip: string): string | null => ip.includes('|') ? `loopback:${ip.split('|')[0]}` : null;
export function _checkTokenThrottle(ip: string): boolean {
    const now = Date.now();
    const rec = _tokenFailures.get(ip);
    if (rec && now < rec.resetAt && rec.count >= _TOKEN_FAIL_MAX) return true;
    const pk = _peerKey(ip), agg = pk ? _tokenFailures.get(pk) : undefined;
    return !!(agg && now < agg.resetAt && agg.count >= _LOOPBACK_FAIL_MAX);
}
// The throttle's key. A client chooses its own X-Forwarded-For, so the header counts only when the peer is a reverse proxy on this machine (the
// loopback), and then it is the address that proxy appended last; from any other peer it is ignored. Keyed on the header alone, every request got
// a fresh bucket: the throttle never fired and the map grew without end (opencode §3.1).
export function _throttleKey(peer: string | undefined, forwardedFor: string | string[] | undefined): string {
    const p = peer ?? 'unknown';
    if (!/^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(p)) return p;
    const last = (Array.isArray(forwardedFor) ? forwardedFor.join(',') : forwardedFor ?? '').split(',').pop()?.trim();
    return last ? `${p}|${last.slice(0, 64)}` : p;
}
const _TOKEN_MAP_MAX = 5000;
let _lastTokenPrune = 0;
export function _recordTokenFailure(ip: string): void {
    const pk = _peerKey(ip);
    if (pk) _recordTokenFailure(pk);
    const now = Date.now();
    // Expired entries go at most once a second (a scan per failed request was a cost of its own); the map has a hard size.
    if (_tokenFailures.size > 1000 && now - _lastTokenPrune > 1000) { _lastTokenPrune = now; for (const [k, v] of _tokenFailures) if (now >= v.resetAt) _tokenFailures.delete(k); }
    while (_tokenFailures.size >= _TOKEN_MAP_MAX) _tokenFailures.delete(_tokenFailures.keys().next().value as string);   // oldest first
    const rec = _tokenFailures.get(ip);
    if (!rec || now >= rec.resetAt) _tokenFailures.set(ip, { count: 1, resetAt: now + _TOKEN_FAIL_WINDOW_MS });
    else rec.count++;
}

export class ProxyRefusal extends Error {}
/** Headers a server key may be substituted into: the per-provider auth slots. */
const _AUTH_HEADER_RE = /^(?:authorization|proxy-authorization|x-api-key|api-key|x-subscription-token|x-goog-api-key|x-[\w-]*(?:key|token))$/i;

// Replace placeholders in the URL, header values and a string body with the real keys.
// Throws ProxyRefusal when a placeholder names a key that isn't loaded or isn't allowed for the
// target host. `used` reports whether any key was substituted.
export function substituteServerKeys(
    url: string, headers: Record<string, string>, body: string | undefined,
    keys: Record<string, string>,
): { url: string; headers: Record<string, string>; body: string | undefined; used: boolean } {
    let used = false;
    let host = '', protocol = '', origin = '', port = '';
    try { ({ hostname: host, protocol, origin, port } = new URL(url)); } catch { /* checked below if needed */ }
    const sub = (s: string): string => s.replace(_PLACEHOLDER_RE, (_m, fgKey: string) => {
        const val = keys[fgKey];
        if (!val) throw new ProxyRefusal(`no server key for ${fgKey}`);
        // A key goes to the provider's own port only (R96c-3).
        if (protocol !== 'https:' || port || !_hostAllowed(host, KEY_HOSTS[fgKey] ?? []))
            throw new ProxyRefusal(`server key ${fgKey} can't be sent to ${host || url}`);
        used = true;
        return val;
    });
    // The URL is checked on its own first: its host decides where every other value may go.
    // A key goes in the query string only (?key=…), never the path or fragment, and in an auth header only, never in a body: an upstream that echoes its input
    // (a markdown renderer, a model asked to repeat its prompt) would otherwise hand the key to whoever composed the request (S1).
    const qEnd = url.search(/[?#]/), frag = url.indexOf('#');
    if (/__fgsk__/.test(qEnd < 0 ? url : url.slice(0, qEnd)) || (frag >= 0 && /__fgsk__/.test(url.slice(frag)))) throw new ProxyRefusal('a server-key placeholder is only accepted in the query string or an auth header');
    const outUrl = sub(url);
    // A key with a URL delimiter ('@', '/') in its bytes could move the host once substituted: the request goes where the checked URL said (night exploration D040).
    if (used && outUrl !== url) { let o: URL | null = null; try { o = new URL(outUrl); } catch {} if (!o || o.origin !== origin) throw new ProxyRefusal(`the substituted URL no longer points at ${host}`); }
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
        if (typeof v === 'string' && /__fgsk__/.test(v) && !_AUTH_HEADER_RE.test(k)) throw new ProxyRefusal(`a server-key placeholder is not accepted in the ${k} header`);
        outHeaders[k] = typeof v === 'string' ? sub(v) : v;
    }
    if (typeof body === 'string' && /__fgsk__/.test(body)) throw new ProxyRefusal('a server-key placeholder is not accepted in a request body');
    return { url: outUrl, headers: outHeaders, body, used };
}

// ── Token ─────────────────────────────────────────────────────────────────────

// Stable across restarts (so a phone's saved URL keeps working); FG_TOKEN overrides.
export function loadOrCreateToken(file: string): string {
    if (process.env.FG_TOKEN) return process.env.FG_TOKEN;
    try {
        const t = readFileSync(file, 'utf-8').trim();
        if (/^[A-Za-z0-9_-]{32,}$/.test(t)) return t;
    } catch { /* create below */ }
    const token = randomBytes(24).toString('base64url');
    try {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, token + '\n', { mode: 0o600 });
        chmodSync(file, 0o600);
    } catch { /* read-only config dir: keep the token in memory for this run */ }
    return token;
}

function _tokenOk(given: string | undefined, token: string): boolean {
    if (!given) return false;
    const a = Buffer.from(given), b = Buffer.from(token);
    return a.length === b.length && timingSafeEqual(a, b);
}

// Whether a request came from a process on this machine, not from a LAN device behind a reverse proxy.
// The socket peer alone is not enough: nginx on the same host (nginx.conf, port 3000 -> 5000) connects
// from 127.0.0.1 for every client. A request is local only when
//   - the peer address is loopback, and
//   - no forwarding header is present (any of them means a proxy relayed it; a forged header can only
//     make a request count as remote, never as local), and
//   - the Host header names this machine by a loopback name (a proxied LAN client carries the LAN
//     name or address; a DNS-rebinding page carries the attacker's name).
export function isLocalRequest(peer: string | undefined, headers: Record<string, string | string[] | undefined>): boolean {
    if (!/^(127\.\d+\.\d+\.\d+|::1|::ffff:127\.\d+\.\d+\.\d+)$/.test(peer ?? '')) return false;
    for (const h of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'x-forwarded-host', 'x-forwarded-proto'])
        if (headers[h] !== undefined) return false;
    const hostHeader = Array.isArray(headers.host) ? headers.host[0] : headers.host;
    if (!hostHeader) return false;
    const host = hostHeader.toLowerCase().replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

// ── Dotenv ────────────────────────────────────────────────────────────────────

export { configDir, loadDotenv };

// ── Self-target detection ─────────────────────────────────────────────────────

function _ownAddresses(): Set<string> {
    const out = new Set(['127.0.0.1', '::1', '0.0.0.0', '::']);
    for (const list of Object.values(networkInterfaces()))
        for (const i of list ?? []) out.add(i.address.toLowerCase().replace(/%.*$/, ''));
    return out;
}

function _isOwnAddress(addr: string, own: Set<string>): boolean {
    let a = addr.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const mappedHex = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
        a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    } else if (a.startsWith('::ffff:')) a = a.slice(7);
    if (/^127\./.test(a)) return true;
    return own.has(a);
}

// True when rawUrl would reach this server: one of its addresses (after DNS resolution) on its
// port. Other ports on this machine stay reachable — that's where local LLM servers live.
export async function isSelfTarget(rawUrl: string, serverPort: number): Promise<boolean> {
    let u: URL;
    try { u = new URL(rawUrl); } catch { return true; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
    const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
    if (port !== serverPort) return false;
    const host = u.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
    if (host === 'localhost' || host.endsWith('.localhost')) return true;
    let addrs: string[];
    if (isIP(host)) addrs = [host];
    else {
        try { addrs = (await lookup(host, { all: true })).map(a => a.address); }
        catch { return false; }   // unresolvable: the fetch fails anyway
    }
    const own = _ownAddresses();
    return addrs.some(a => _isOwnAddress(a, own));
}

// ── Address policy ────────────────────────────────────────────────────────────

// 'linklocal' (169.254/16, fe80::/10 — cloud metadata lives here) is never reachable through the
// proxy. 'private' covers loopback, RFC 1918, CGNAT, unique-local, multicast and unspecified.
type AddressClass = 'public' | 'private' | 'linklocal';

function _v4(a: string): number[] | null {
    const m = a.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
    return m ? m.slice(1).map(Number) : null;
}

export function classifyAddress(addr: string): AddressClass {
    let a = addr.toLowerCase().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    const mappedHex = a.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
        const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
        a = `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    } else if (a.startsWith('::ffff:')) a = a.slice(7);
    const v4 = _v4(a);
    if (v4) {
        const [x, y] = v4;
        if (x === 169 && y === 254) return 'linklocal';
        if (x === 0 || x === 10 || x === 127 || x >= 224) return 'private';
        if (x === 172 && y >= 16 && y <= 31) return 'private';
        if (x === 192 && y === 168) return 'private';
        if (x === 100 && y >= 64 && y <= 127) return 'private';
        if (x === 198 && (y === 18 || y === 19)) return 'private';
        return 'public';
    }
    // Normalize fully-expanded IPv6 to detect loopback/unspecified without :: shorthand.
    if (!a.includes('::') && a.split(':').length === 8) {
        const segs = a.split(':').map(p => parseInt(p || '0', 16));
        if (segs.every(n => n === 0)) a = '::';
        else if (segs.slice(0, 7).every(n => n === 0) && segs[7] === 1) a = '::1';
    }
    if (a === '::' || a === '::1') return 'private';
    if (/^fe[89ab]/.test(a)) return 'linklocal';
    if (/^f[cd]/.test(a) || /^ff/.test(a)) return 'private';
    // NAT64 (RFC 6052, 64:ff9b::/96): the low 32 bits are an IPv4 address that may be loopback, private or metadata on a dual-stack host (ZE20b); it is judged as that address. The local-use 64:ff9b:1::/48 is private.
    const nat = a.match(/^64:ff9b::([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (nat) { const hi = parseInt(nat[1], 16), lo = parseInt(nat[2], 16); return classifyAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`); }
    if (/^64:ff9b:/.test(a)) return 'private';
    return 'public';
}

// The GET proxy serves URLs that the agent chooses (fetch_url, preview relays), so it may only
// reach public addresses. The check runs in the connect-time DNS lookup — the address actually
// dialled — so a hostname can't pass the check and then resolve somewhere else (DNS rebinding).
function _publicOnlyLookup(serverPort: number, targetPort: number) {
    return (hostname: string, options: any, cb: (...a: any[]) => void) => {
        lookupCb(hostname, { all: true, family: options?.family ?? 0, hints: options?.hints }, (err, addrs: LookupAddress[]) => {
            if (err) return cb(err);
            const own = _ownAddresses();
            const bad = addrs.find(x => classifyAddress(x.address) !== 'public'
                || (targetPort === serverPort && _isOwnAddress(x.address, own)));
            if (bad) return cb(new ProxyRefusal(`${hostname} resolves to a non-public address (${bad.address})`));
            if (options?.all) cb(null, addrs); else cb(null, addrs[0].address, addrs[0].family);
        });
    };
}

interface PublicGetResult { status: number; headers: IncomingHttpHeaders; body: Buffer }

export async function publicGet(
    url: string, headers: Record<string, string>, serverPort: number, keyUsed: boolean,
    { maxBytes = 50 * 1024 * 1024, timeoutMs = 30_000, totalMs = 120_000, lookup = _publicOnlyLookup }: { maxBytes?: number; timeoutMs?: number; totalMs?: number; lookup?: typeof _publicOnlyLookup } = {},
): Promise<PublicGetResult> {
    // timeoutMs is the socket's inactivity limit: a server that drips a byte every few seconds never reached it. totalMs bounds the whole
    // fetch, redirects and body included (codex R202).
    const deadline = Date.now() + totalMs;
    let current: { destroy(e: Error): void } | null = null;
    const overall = setTimeout(() => current?.destroy(new Error(`timed out after ${totalMs / 1000} s in all`)), totalMs);
    try { return await _publicGetHops(url, headers, serverPort, keyUsed, maxBytes, timeoutMs, deadline, lookup, x => { current = x; }); }
    finally { clearTimeout(overall); }
}

async function _publicGetHops(
    url: string, headers: Record<string, string>, serverPort: number, keyUsed: boolean,
    maxBytes: number, timeoutMs: number, deadline: number, lookup: typeof _publicOnlyLookup, track: (x: { destroy(e: Error): void }) => void,
): Promise<PublicGetResult> {
    let cur = new URL(url);
    for (let hop = 0; hop <= 5; hop++) {
        if (Date.now() >= deadline) throw new Error('timed out');
        if (cur.protocol !== 'http:' && cur.protocol !== 'https:') throw new ProxyRefusal(`only http(s) URLs can be fetched`);
        const port = cur.port ? parseInt(cur.port, 10) : (cur.protocol === 'https:' ? 443 : 80);
        const host = cur.hostname.replace(/^\[|\]$/g, '');
        // IP literals never go through lookup(): check them here.
        if (isIP(host) && (classifyAddress(host) !== 'public' || (port === serverPort && _isOwnAddress(host, _ownAddresses()))))
            throw new ProxyRefusal(`${host} is not a public address`);
        const res = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
            const req = (cur.protocol === 'https:' ? httpsRequest : httpRequest)(cur, {
                method: 'GET',
                headers: { ...headers, 'accept-encoding': 'identity' },
                lookup: lookup(serverPort, port) as any,
                timeout: timeoutMs,
            }, resolve);
            req.on('timeout', () => req.destroy(new Error(`timed out after ${timeoutMs / 1000} s`)));
            req.on('error', reject);
            track(req);
            req.end();
        });
        track(res);
        const status = res.statusCode ?? 502;
        const loc = res.headers.location;
        if ([301, 302, 303, 307, 308].includes(status) && loc) {
            res.destroy();   // its body is not wanted: a redirect that keeps sending must not outlive the hop (fa91204#7)
            const next = new URL(loc, cur);
            if (keyUsed && next.origin !== cur.origin)
                throw new ProxyRefusal('redirect to another origin refused: the request carries a server key');
            cur = next;
            continue;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of res) {
            size += c.length;
            if (size > maxBytes) { res.destroy(); throw new ProxyRefusal(`response larger than ${maxBytes / 1024 / 1024} MB`); }
            chunks.push(c);
        }
        return { status, headers: res.headers, body: Buffer.concat(chunks) };
    }
    throw new ProxyRefusal('too many redirects');
}

// The POST proxy serves the user's configured endpoints, which may be on this machine or the LAN, so
// private and loopback addresses are allowed; link-local (cloud metadata) and this server's own
// address and port are not. Like the GET path, the check is made on the address actually dialled:
// resolving the name once to check it and again to connect left a rebinding window.
export function connectRefusal(hostname: string, addrs: string[], serverPort: number, targetPort: number): string | null {
    const own = _ownAddresses();
    for (const a of addrs) {
        if (classifyAddress(a) === 'linklocal') return `${hostname} resolves to a link-local address (${a})`;
        if (targetPort === serverPort && _isOwnAddress(a, own)) return `${hostname} resolves to this server itself`;
    }
    return null;
}

function _guardLookup(serverPort: number, targetPort: number) {
    return (hostname: string, options: any, cb: (...a: any[]) => void) => {
        lookupCb(hostname, { all: true, family: options?.family ?? 0, hints: options?.hints }, (err, addrs: LookupAddress[]) => {
            if (err) return cb(err);
            const why = connectRefusal(hostname, addrs.map(a => a.address), serverPort, targetPort);
            if (why) return cb(new ProxyRefusal(why));
            if (options?.all) cb(null, addrs); else cb(null, addrs[0].address, addrs[0].family);
        });
    };
}

export function postTargetRefusal(url: string, spec: string | undefined): string | null {
    const list = String(spec ?? '').split(',').map(x => x.trim()).filter(Boolean);
    if (!list.length) return null;
    let origin: string;
    try { origin = new URL(url).origin; } catch { return 'invalid target URL'; }
    const allowed = list.map(x => { try { return new URL(x).origin; } catch { return ''; } });
    return allowed.includes(origin) ? null : `${origin} is not in FG_PROXY_POST_ALLOW`;
}

const POST_IDLE_MS = 10 * 60_000;
/** fetch for the POST proxy: node:http(s) with the connect-time address check, streaming the response. */
export function pinnedFetch(serverPort: number, idleMs = POST_IDLE_MS): typeof fetch {
    return (async (input: any, init: any = {}) => {
        const u = new URL(String(input));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new ProxyRefusal('only http(s) URLs can be fetched');
        const port = u.port ? parseInt(u.port, 10) : (u.protocol === 'https:' ? 443 : 80);
        const headers: Record<string, string> = { ...(init.headers ?? {}), 'accept-encoding': 'identity' };
        // What the page names are the request's own headers: the connection ones (Host, Connection, Content-Length, Transfer-Encoding, Upgrade …) belong to the proxy's request, not to it.
        for (const k of Object.keys(headers)) if (/^(host|connection|keep-alive|proxy-connection|proxy-authorization|te|trailer|upgrade|transfer-encoding|content-length)$/i.test(k)) delete headers[k];
        // The page may have ended the request while the target checks were still running: an abort that already fired is not replayed to a listener added later (codex R436).
        if (init.signal?.aborted) throw new Error('aborted');
        return await new Promise<Response>((resolve, reject) => {
            const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
                method: init.method ?? 'GET', headers, lookup: _guardLookup(serverPort, port) as any,
            }, res => {
                res.on('error', () => { /* aborted mid-body: the web stream below reports it to its reader */ });
                const h = new Headers();
                for (const [k, v] of Object.entries(res.headers))
                    if (Array.isArray(v)) v.forEach(x => h.append(k, x)); else if (v != null) h.set(k, String(v));
                const status = res.statusCode ?? 502;
                const nullBody = status === 204 || status === 205 || status === 304;
                // Like native fetch, hand over the decoded body: a server that ignores the identity request and compresses anyway
                // otherwise reaches the page as raw bytes with no Content-Encoding (explorations 2026-11-10 N001).
                // A list ("gzip, br") was applied left to right, so it is undone right to left; one coding this cannot undo leaves the body and header as sent.
                const codings = String(res.headers['content-encoding'] ?? '').toLowerCase().split(',').map(c => c.trim()).filter(c => c && c !== 'identity');
                const maker = (c: string) => c === 'gzip' || c === 'x-gzip' ? createGunzip : c === 'br' ? createBrotliDecompress : c === 'deflate' ? createInflate : null;
                const unzips = codings.length && codings.every(maker) ? codings.reverse().map(c => maker(c)!()) : [];
                let body: Readable = res;
                if (unzips.length && !nullBody) {
                    let prev: Readable = res;
                    for (const u of unzips) { prev.pipe(u); prev.on('error', e => u.destroy(e)); u.on('error', () => { /* reported to the reader below */ }); prev = u; }
                    h.delete('content-encoding'); h.delete('content-length');
                    body = prev;
                    // Cancelling the decoded stream (a redirect that is not followed, a page that left) destroys the decoder only: the upstream response is closed with it (review of 71928f3).
                    prev.on('close', () => { if (!res.destroyed) res.destroy(); });
                }
                resolve(new Response(nullBody ? null : (Readable.toWeb(body) as any), { status, headers: h }));
            });
            req.on('error', reject);
            // The page ends a request it gave up on, and that ends this one; this is the backstop for a server that accepts the request and
            // then sends nothing, neither headers nor body, for 10 minutes (codex R203). Not a total limit: a long generation keeps streaming.
            req.setTimeout(idleMs, () => req.destroy(new Error(`no data for ${idleMs / 1000} s`)));
            init.signal?.addEventListener?.('abort', () => req.destroy(new Error('aborted')));
            if (init.body != null) req.write(init.body);
            req.end();
        });
    }) as typeof fetch;
}

// Link-local addresses (cloud metadata) are refused for every proxy request, including the POST
// path used for your configured LLM endpoints (which may be on this machine or your LAN).
async function _refuseLinkLocal(rawUrl: string): Promise<void> {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '');
    let addrs: string[];
    if (isIP(host)) addrs = [host];
    else { try { addrs = (await lookup(host, { all: true })).map(a => a.address); } catch { return; } }
    if (addrs.some(a => classifyAddress(a) === 'linklocal')) throw new ProxyRefusal(`${host} is a link-local address`);
}

// fetch that follows redirects itself, checking every hop. With a server key in the request it
// refuses to follow a redirect to a different origin — host, port or scheme, so an HTTPS-to-HTTP
// downgrade is refused too (the key would travel with the headers).
// Without a server key a cross-origin redirect was followed as is (codex R229): a 307/308 carried the request body (a prompt) and the user's own
// Authorization header to the new origin, past FG_PROXY_POST_ALLOW, which was checked on the first URL only. Now a cross-origin hop never
// carries a body or credential headers, and `hopRefusal` (the allow-list) is checked on every hop.
const _CREDENTIAL_HEADERS = /^(?:authorization|proxy-authorization|cookie)$|api[-_]?key|token|secret|auth|subscription/i;   // by name, not a list: Brave's X-Subscription-Token was missing from it (e653578#1)
export async function guardedFetch(
    url: string, init: RequestInit & { method: string }, serverPort: number,
    keyUsed: boolean, fetchImpl: typeof fetch = fetch, hopRefusal: (url: string) => string | null = () => null, noRedirect = false,
): Promise<Response> {
    let cur = url, req = { ...init };
    for (let hop = 0; hop <= 5; hop++) {
        if (hop > 0) { const why = hopRefusal(cur); if (why) throw new ProxyRefusal(`redirect refused: ${why}`); }
        if (await isSelfTarget(cur, serverPort)) throw new ProxyRefusal('requests to the FreeGent dev server itself are not allowed');
        await _refuseLinkLocal(cur);
        const resp = await fetchImpl(cur, { ...req, redirect: 'manual' });
        if (![301, 302, 303, 307, 308].includes(resp.status)) return resp;
        const loc = resp.headers.get('location');
        if (!loc) return resp;
        if (noRedirect) { try { await resp.body?.cancel(); } catch { /* ignore */ } throw new ProxyRefusal('redirect refused: the caller asked for none (its request carries a credential)'); }
        const next = new URL(loc, cur).toString();
        try { await resp.body?.cancel(); } catch { /* ignore */ }
        if (keyUsed && new URL(next).origin !== new URL(cur).origin)
            throw new ProxyRefusal('redirect to another origin refused: the request carries a server key');
        if (resp.status === 303 || ((resp.status === 301 || resp.status === 302) && req.method !== 'GET' && req.method !== 'HEAD'))
            req = { ...req, method: 'GET', body: undefined };
        if (new URL(next).origin !== new URL(cur).origin) {
            if (req.body != null) throw new ProxyRefusal('redirect to another origin refused: it would resend the request body there');
            req = { ...req, headers: Object.fromEntries(Object.entries((req.headers ?? {}) as Record<string, string>).filter(([k]) => !_CREDENTIAL_HEADERS.test(k))) };
        }
        cur = next;
    }
    throw new ProxyRefusal('too many redirects');
}

// ── Exec isolation ────────────────────────────────────────────────────────────

// /api/execute runs agent code on this machine. With bubblewrap (Linux) each command runs in its
// own mount namespace where the home directory — the credentials file, SSH keys, browser data,
// other projects — doesn't exist: only system directories (read-only), the command's temp
// directory (writable) and the toolchains on PATH (read-only). Network access stays.
//   FG_EXEC_ISOLATION=auto (default: bubblewrap when it works here) | bwrap | none
//   FG_EXEC_BIND=/path/a,/path/b   extra read-only paths to expose
type ExecIsolation = 'bwrap' | 'none';

const _SYSTEM_DIRS = ['/usr', '/bin', '/sbin', '/lib', '/lib32', '/lib64', '/libx32', '/opt', '/snap'];
// /etc is excluded from the wide bind to avoid exposing /etc/shadow, /etc/sudoers, etc.
// Only the paths actually needed by toolchains are bound below.
const _ETC_EXPOSE = [
    '/etc/ssl', '/etc/ca-certificates.conf', '/etc/ca-certificates', // HTTPS certificates
    '/etc/alternatives',                                  // update-alternatives symlinks
    '/etc/localtime', '/etc/timezone',                   // timezone
    '/etc/hosts',                                         // hostname resolution (resolv.conf handled separately)
    '/etc/nsswitch.conf',                                 // name service switch
    '/etc/ld.so.conf', '/etc/ld.so.conf.d', '/etc/ld.so.cache', // dynamic linker
    '/etc/os-release', '/etc/lsb-release', '/etc/debian_version', // OS info
    '/etc/group', '/etc/passwd',                         // world-readable user/group info
    '/etc/hostname',                                      // system hostname
    '/etc/locale.gen', '/etc/default/locale', '/etc/environment', // locale
    '/etc/gitconfig',                                     // git system config
    '/etc/pip.conf', '/etc/pip',                         // pip config
    '/etc/wgetrc', '/etc/curlrc',                        // wget/curl config
    '/etc/java-21-openjdk', '/etc/java-17-openjdk', '/etc/java-11-openjdk', // JVM config
    '/etc/terminfo',                                      // terminal info
    '/etc/mime.types',                                    // MIME type mappings
];
// Under $HOME, these hold secrets or personal data, so they're never exposed as a toolchain.
const _HOME_PRIVATE = ['.config', '.ssh', '.gnupg', '.aws', '.kube', '.docker', '.netrc', '.mozilla', '.password-store',
    '.gem', '.npm', '.m2', '.gradle', '.pki', '.java', '.azure', '.pypirc', '.git-credentials', '.terraform.d', '.helm', '.vault-token'];
// Dot-directories that are toolchain installs and hold no credentials of their own: bound whole, as for any non-dot prefix. Another dot-directory
// on PATH (~/.cargo/bin: ~/.cargo/credentials.toml holds the crates.io token) gets only the PATH entry itself, so a secret kept beside the
// binaries is not exposed with them (hermes C12).
const _HOME_TOOLCHAIN_DOT = new Set(['.pyenv', '.nvm', '.rbenv', '.asdf', '.volta', '.sdkman', '.rustup', '.conda', '.deno', '.bun', '.nodenv', '.goenv', '.jenv']);

// Read-only paths that make the user's toolchains work: for each PATH entry under $HOME, the
// install prefix (…/anaconda3 for …/anaconda3/bin) — except $HOME itself, ~/.local (only its
// bin/ and lib/) and the private directories above.
export function toolchainBinds(pathVar: string, home: string): string[] {
    const out = new Set<string>();
    for (const raw of pathVar.split(':').filter(Boolean)) {
        let p: string;
        try { p = realpathSync(raw); } catch { continue; }
        if (!p.startsWith(home + sep)) continue;
        const top = p.slice(home.length + 1).split(sep)[0];
        if (_HOME_PRIVATE.includes(top)) continue;
        if (top === '.local') { out.add(join(home, '.local', 'bin')); out.add(join(home, '.local', 'lib')); continue; }
        const prefix = basename(p) === 'bin' ? dirname(p) : p;
        if (prefix === home) { out.add(p); continue; }
        if (top.startsWith('.') && !_HOME_TOOLCHAIN_DOT.has(top)) {
            out.add(p);
            if (top === '.cargo') { const rustup = join(home, '.rustup'); out.add(rustup); }   // cargo's proxies run the toolchains kept there
            continue;
        }
        out.add(prefix);
    }
    return [...out];
}

// FG_EXEC_BIND paths are bound after the /tmp tmpfs, so a path under /tmp is mounted over it instead of being hidden by it (codex R146).
function explicitBinds(): string[] {
    return (process.env.FG_EXEC_BIND ?? '').split(',').map(x => x.trim()).filter(Boolean);
}

export function bwrapArgs(workDir: string, pathVar: string, home: string): string[] {
    const args = ['--die-with-parent', '--unshare-all', '--share-net', '--new-session'];
    for (const d of _SYSTEM_DIRS) args.push('--ro-bind-try', d, d);
    for (const d of _ETC_EXPOSE) args.push('--ro-bind-try', d, d);
    // /etc/resolv.conf is often a symlink into /run (systemd-resolved): expose its target's
    // directory, or DNS fails inside the sandbox.
    try {
        const resolv = realpathSync('/etc/resolv.conf');
        args.push('--ro-bind-try', resolv, '/etc/resolv.conf');
        // The file itself is bound above; its directory too only when that is a small one of its own (/run/systemd/resolve), never /run or /var/run, which hold the sockets of other services (S11).
        const rdir = dirname(resolv);
        if (!resolv.startsWith('/etc/') && !['/', '/run', '/var/run', '/var', '/tmp'].includes(rdir)) args.push('--ro-bind-try', rdir, rdir);
    } catch { /* no resolv.conf */ }
    for (const d of toolchainBinds(pathVar, home)) args.push('--ro-bind-try', d, d);
    args.push('--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp');
    for (const d of explicitBinds()) args.push('--ro-bind-try', d, d);
    args.push('--bind', workDir, workDir, '--chdir', workDir);
    return args;
}

let _isolation: ExecIsolation | null = null;
export function execIsolation(): ExecIsolation {
    if (_isolation) return _isolation;
    const want = (process.env.FG_EXEC_ISOLATION ?? 'auto').toLowerCase();
    if (want === 'none') return (_isolation = 'none');
    // Probe with the real argument list: bwrap must exist and user namespaces must be allowed.
    const probeDir = tmpdir();
    const ok = process.platform === 'linux'
        && spawnSync('bwrap', [...bwrapArgs(probeDir, process.env.PATH ?? '', homedir()), '--', 'true'], { timeout: 5000 }).status === 0;
    if (!ok && want === 'bwrap') throw new Error('FG_EXEC_ISOLATION=bwrap, but bubblewrap does not work here');
    if (!ok) console.warn('[FreeGent] bubblewrap is not usable here: execute_code and run_git run WITHOUT isolation. Install bubblewrap or set FG_EXEC_ISOLATION=none to silence this.');
    return (_isolation = ok ? 'bwrap' : 'none');
}

// ── Git argument filter ───────────────────────────────────────────────────────

// Git can be made to run programs, write arbitrary files, or read files outside the repository
// through options. run_git exists to run git on this project, so these are refused; everything
// else — including mutating commands on a localhost server — is allowed. (With bubblewrap,
// /api/git also runs isolated: see apiGit.)
//   Global options (before the subcommand): config/helper overrides, and anything that points
//   git at a different repository or working tree. Separate-value and attached forms both count.
const _GIT_GLOBAL_REFUSED = /^(-c|--config-env|--exec-path|-C|--git-dir|--work-tree)/;
//   Subcommands that run programs or rewrite config.
const _GIT_EXEC_SUBCMDS = new Set(['difftool', 'mergetool', 'filter-branch', 'filter-repo', 'daemon',
    'instaweb', 'upload-pack', 'receive-pack', 'shell', 'hash-object', 'fast-import', 'fast-export', 'send-email', 'credential', 'credential-store', 'credential-cache', 'hook', 'config', 'fsmonitor--daemon', 'svn', 'p4']);   // `git hook run <name>` runs .git/hooks/<name>; `git svn` and `git p4` run the svn and p4 programs
//   Per-subcommand options that name a program to run, set config, or install hook templates.
const _GIT_SUB_EXEC: Record<string, RegExp> = {
    clone:       /^(--upload-pack|--config|--template)(=|$)|^-[lsqvn46]*[uc]/,   // -u<cmd>, -c<k=v> and combined value-less short flags (-nu<cmd>); after -b or -o the rest is that flag's value (-bfeature)
    init:        /^--template(=|$)/,
    fetch:       /^--upload-pack(=|$)/,
    pull:        /^--upload-pack(=|$)/,
    'ls-remote': /^--upload-pack(=|$)/,
    archive:     /^(--exec|--remote)(=|$)/,   // (its -o is in _GIT_SUB_WRITE_PATH)
    push:        /^(--receive-pack|--exec)(=|$)/,
    grep:        /^(--open-files-in-pager)|^-[0-9a-dg-ln-zD-NP-Z]*[Of]|^--file(=|$)/,   // -f reads the patterns from a file outside the repository (an oracle for its lines). The letters before -O/-f must all be value-less flags: every letter and digit (-1 is a context shortcut that git reads before the rest of the cluster) but those that take a value (e f m A B C), so -pf and -Wf are refused too and -eOnly (a pattern) is not
    blame:       /^--(contents|ignore-revs-file)(=|$)|^-[A-Za-z]*S/,   // --contents prints any file's lines as the blamed text; the revs file's first line shows in the error
    annotate:    /^--(contents|ignore-revs-file)(=|$)|^-[A-Za-z]*S/,
    rebase:      /^--exec(=|$)|^-[A-Za-z]*x/,   // -x<cmd>, -ix<cmd>
};
//   Anywhere: writing output to a path, reading paths outside the repository, or turning back on the programs hardenGitArgs turns off (an
//   --ext-diff or --textconv after its --no-… wins, and grep --textconv runs the filters too: antigravity AG-01).
const _GIT_ANY_REFUSED = /^(--output|--no-index|--ext-diff|--textconv)(=|$)/;
//   Git accepts any unambiguous prefix of a long option (`rebase --exe "cmd"`, `grep --open-files-in-p=cmd`, `ls-remote --upload-pa=cmd` ran the program), so the refused names are
//   also matched as prefixes; the ambiguous ones git rejects itself. `--text` is a real option of its own and is not a prefix of --textconv here. Short write-to-path forms too (F01 of the 2026-11-11 review).
const _GIT_SUB_LONG: Record<string, string[]> = {
    clone: ['upload-pack', 'config', 'template'], init: ['template'], fetch: ['upload-pack'], pull: ['upload-pack'], 'ls-remote': ['upload-pack'],
    archive: ['exec', 'remote'], push: ['receive-pack', 'exec'], grep: ['open-files-in-pager', 'file'], rebase: ['exec'],
    blame: ['contents', 'ignore-revs-file'], annotate: ['contents', 'ignore-revs-file'],
};
const _GIT_ANY_LONG = ['output', 'no-index', 'ext-diff', 'textconv'];
const _GIT_SUB_WRITE_PATH: Record<string, RegExp> = { archive: /^-[A-Za-z]*o/, 'format-patch': /^(-[A-Za-z]*o|--output-directory)/ };
function _gitAbbreviatedRefused(sub: string, a: string): boolean {
    if (!a.startsWith('--') || a.length < 4) return false;   // `--ex` (4 characters) is already unambiguous for rebase --exec
    const name = a.slice(2).split('=')[0];
    if (name === 'text') return false;
    return [...(_GIT_SUB_LONG[sub] ?? []), ..._GIT_ANY_LONG].some(l => l.startsWith(name));
}

/** The subcommand and what follows it, found the way gitArgsRefusal finds it: after the leading options. (The network-bound gate read raw positions, so
 *  `git --no-pager status` was refused as if it were a mutation: hermes C5.) */
export function gitSubcommand(args: string[]): { sub: string; rest: string[]; index: number } {
    let i = 0;
    while (i < args.length && args[i].startsWith('-')) i += _GIT_GLOBAL_VALUE.test(args[i]) ? 2 : 1;
    return { sub: args[i] ?? '', rest: args.slice(i + 1), index: i };
}
// Global options whose value is the next word (the `=` form is one word). Read as flags only, `git --namespace x grep -f /etc/passwd` had `x` for its
// subcommand and what followed passed every check below (found by the exploration of 2026-12-02, probed 2026-12-03).
const _GIT_GLOBAL_VALUE = /^--(?:namespace|super-prefix|attr-source)$/;

// Options that only list, per subcommand, for the network-bound server. `branch`, `tag` and `reflog` also write (branch -D, tag -d, reflog expire),
// so being on the subcommand list was not enough (opencode §3.2).
const _LIST_ONLY_OPTS: Record<string, RegExp> = {
    branch: /^(-a|-r|-v|-vv|-l|--all|--remotes|--verbose|--list|--show-current|--no-color|--color(=.*)?|--sort=.*|--format=.*|--contains(=.*)?|--no-contains(=.*)?|--merged(=.*)?|--no-merged(=.*)?|--points-at(=.*)?|--abbrev(=.*)?|--column|--no-column)$/,
    tag:    /^(-l|-n\d*|--list|--no-color|--color(=.*)?|--sort=.*|--format=.*|--contains(=.*)?|--no-contains(=.*)?|--merged(=.*)?|--no-merged(=.*)?|--points-at(=.*)?|--column|--no-column)$/,
};
/** Null when a read-only command is allowed on a network-bound server; otherwise why not. */
export function gitReadOnlyRefusal(args: string[]): string | null {
    const { sub, rest } = gitSubcommand(args);
    const sub2 = rest[0] ?? 'list';   // bare `git stash` lists
    const allowed = _GIT_READONLY.has(sub)
        && (sub !== 'stash'    || _GIT_READONLY_STASH_OPS.has(sub2))
        && (sub !== 'worktree' || _GIT_READONLY_WORKTREE_OPS.has(sub2))
        && (sub !== 'remote'   || _remoteReadOnly(rest))
        && (sub !== 'reflog'   || rest.length === 0 || (rest[0] === 'show' && !rest.some(a => /^--(expire|delete|rewrite|updateref|stale-fix)/.test(a))) || rest[0] === 'exists');
    if (!allowed) return `git ${sub}: mutating git commands are disabled when the server is network-bound (multiple clients share one working tree). Use a local sandbox or access via localhost.`;
    const listOnly = _LIST_ONLY_OPTS[sub];
    if (listOnly) {
        const listing = rest.some(a => a === '-l' || a === '--list');
        // a bare name creates a branch or tag; names are patterns only with --list
        const bad = rest.find(a => a.startsWith('-') ? !listOnly.test(a) : !listing);
        if (bad) return `git ${sub} ${bad}: only listing is allowed when the server is network-bound (multiple clients share one working tree).`;
    }
    return null;
}

/** Arguments for running git as a data-only reader of this project: no program named by repository config (an external diff driver, a text
 *  conversion filter, a filesystem monitor hook) is run by diff, show, log or status (opencode §3.2). */
export function hardenGitArgs(args: string[]): string[] {
    const { sub, index } = gitSubcommand(args);
    // Never a hook, an external pager, or an external transport from the repository's own config (S11).
    const pre = ['-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.pager=cat', '-c', 'protocol.ext.allow=never'];
    const out = [...pre, ...args];
    const at = pre.length + index + 1;
    if (sub === 'diff' || sub === 'show' || sub === 'log' || sub === 'diff-tree' || sub === 'diff-index' || sub === 'diff-files' || sub === 'whatchanged' || sub === 'range-diff') out.splice(at, 0, '--no-ext-diff', '--no-textconv');
    else if (sub === 'stash') out.push('--no-ext-diff', '--no-textconv');   // `stash show -p` renders a diff
    else if (sub === 'blame' || sub === 'annotate') out.splice(at, 0, '--no-textconv');   // blame (and its alias annotate) runs a repo-configured textconv by default; grep only with --textconv, which gitArgsRefusal refuses (night exploration D047, D048, D050)
    return out;
}

export function gitArgsRefusal(args: string[]): string | null {
    const { sub, rest, index } = gitSubcommand(args);
    for (let i = 0; i < index; i++)
        if (_GIT_GLOBAL_REFUSED.test(args[i])) return `git option ${args[i].split('=')[0]} is not available through run_git`;
    if (_GIT_EXEC_SUBCMDS.has(sub)) return `git ${sub} is not available through run_git`;
    if (sub === 'submodule' && rest.includes('foreach')) return 'git submodule foreach is not available through run_git';
    if (sub === 'bisect' && rest.includes('run')) return 'git bisect run is not available through run_git';
    const re = _GIT_SUB_EXEC[sub];
    if (sub === 'bundle' && rest[0] === 'create') return 'git bundle create is not available through run_git';   // writes to a path of its choosing
    const wp = _GIT_SUB_WRITE_PATH[sub];
    // After a bare `--` everything is a pathspec (`git diff -- --textconv` names a file): only the words before it can be options.
    const _dd = ['diff', 'show', 'log'].includes(sub) ? rest.indexOf('--') : -1;   // only where git's revision parser ends options at the first `--`: grep and blame take it as the value of -e, -f, -S or --contents, and an option after it still runs; clone, fetch and push can address a remote after it
    const bad = (_dd < 0 ? rest : rest.slice(0, _dd)).find(a => (re && re.test(a)) || _GIT_ANY_REFUSED.test(a) || (wp && wp.test(a)) || _gitAbbreviatedRefused(sub, a));
    if (bad) return `git ${sub} ${bad.split('=')[0]} is not available through run_git`;
    return null;
}

// Commit identity for isolated git (~/.gitconfig isn't visible inside the sandbox): read once from
// your git config and passed as environment variables.
let _gitIdentity: Record<string, string> | null = null;
function _gitIdentityEnv(cwd: string): Record<string, string> {
    if (_gitIdentity) return _gitIdentity;
    const get = (k: string) => spawnSync('git', ['config', '--get', k], { cwd, encoding: 'utf-8' }).stdout?.trim() ?? '';
    const name = get('user.name'), email = get('user.email');
    _gitIdentity = {};
    if (name)  { _gitIdentity.GIT_AUTHOR_NAME = name;   _gitIdentity.GIT_COMMITTER_NAME = name; }
    if (email) { _gitIdentity.GIT_AUTHOR_EMAIL = email; _gitIdentity.GIT_COMMITTER_EMAIL = email; }
    return _gitIdentity;
}

// Subcommands that only read repository state (network-bound servers share one working tree).
const _GIT_READONLY = new Set([
    'status', 'diff', 'log', 'show', 'branch', 'remote', 'tag',
    'ls-files', 'ls-tree', 'cat-file', 'describe', 'rev-parse', 'rev-list',
    'blame', 'annotate', 'grep', 'shortlog', 'reflog', 'stash', 'worktree',
]);
const _GIT_READONLY_STASH_OPS    = new Set(['list', 'show']);
const _GIT_READONLY_WORKTREE_OPS = new Set(['list']);
// 'remote' is in _GIT_READONLY because querying remotes is safe, but mutating
// subcommands write .git/config — exactly the file _refuseGitMetadata protects.
const _GIT_READONLY_REMOTE_OPS   = new Set(['show', 'get-url']);
/** `git remote` alone, or `-v`, lists; a verb after `-v` (`remote -v add …`, `set-url`, `remove`) still changes the config. */
function _remoteReadOnly(rest: string[]): boolean {
    const verbs = rest.filter(a => a !== '-v' && a !== '--verbose');
    return verbs.length === 0 || _GIT_READONLY_REMOTE_OPS.has(verbs[0]);
}

// ── HTTP helpers ──────────────────────────────────────────────────────────────

class BodyTooLarge extends Error {}

// Request bodies are capped (execute_code sends the workspace, each file ≤ 1 MB): a client can't
// exhaust the server's memory by streaming an endless body.
const MAX_BODY_BYTES = 64 * 1024 * 1024;
function readBody(req: IncomingMessage, max = MAX_BODY_BYTES): Promise<string> {
    return new Promise((resolve, reject) => {
        const declared = Number(req.headers['content-length'] ?? 0);
        if (declared > max) { req.resume(); reject(new BodyTooLarge()); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
            size += c.length;
            if (size > max) { req.destroy(); reject(new BodyTooLarge()); return; }
            chunks.push(c);
        });
        req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
        req.on('error', reject);
    });
}

function jsonSend(res: ServerResponse, data: unknown, status = 200): void {
    const body = JSON.stringify(data);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
}

function jsonErr(res: ServerResponse, status: number, message: string): void {
    jsonSend(res, { error: message }, status);
}

/** `text` with every server key's value cut out: an error that quotes the request URL or a header must not carry the real key back to the page (ZE21a). */
export function redactServerKeys(text: string, keys: Record<string, string> = serverKeys()): string {
    let out = String(text);
    for (const v of Object.values(keys)) if (v.length >= 8) for (const form of new Set([v, encodeURIComponent(v)])) out = out.split(form).join('[server key]');
    return out;
}

// Byte-level redaction for upstream replies (any content type, so a binary or odd-typed body that echoes a key is covered too): each key in its plain and
// URL-encoded spelling. The stream form holds back the last (longest form - 1) bytes between chunks so a key split across two chunks is still found.
function _keyForms(keys: Record<string, string>): Buffer[] {
    const forms: Buffer[] = [];
    for (const v of Object.values(keys)) if (v.length >= 8) for (const f of new Set([v, encodeURIComponent(v)])) forms.push(Buffer.from(f));
    return forms;
}
function _redactBuf(buf: Buffer, forms: Buffer[]): Buffer {
    let out = buf;
    for (const f of forms) { let i = out.indexOf(f); if (i < 0) continue; const parts: Buffer[] = []; let at = 0; while (i >= 0) { parts.push(out.subarray(at, i), Buffer.from('[server key]')); at = i + f.length; i = out.indexOf(f, at); } parts.push(out.subarray(at)); out = Buffer.concat(parts); }
    return out;
}
function _streamRedactor(keys: Record<string, string>): { push(chunk: Uint8Array): Buffer; end(): Buffer } {
    const forms = _keyForms(keys), hold = forms.reduce((m, f) => Math.max(m, f.length), 1) - 1;
    let tail: Buffer = Buffer.alloc(0);
    return {
        push(chunk) {
            if (!forms.length) return Buffer.from(chunk);
            const all = _redactBuf(Buffer.concat([tail, Buffer.from(chunk)]), forms);
            const cut = Math.max(0, all.length - hold);
            tail = all.subarray(cut);
            return all.subarray(0, cut);
        },
        end() { const t = _redactBuf(tail, forms); tail = Buffer.alloc(0); return t; },
    };
}

// Same shape as the CF Worker's proxy errors: X-FG-Proxy-Error tells them apart from upstream responses.
function proxyErr(res: ServerResponse, status: number, message: string): void {
    res.setHeader('X-FG-Proxy-Error', '1');
    jsonErr(res, status, redactServerKeys(message));
}

// Upstream response headers that must not be copied: framing (Node's fetch has already decoded
// the body), cookies, and CORS/HSTS policy that belongs to the upstream origin.
const _SKIP_RESP_HEADERS = new Set([
    'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
    'set-cookie', 'set-cookie2', 'strict-transport-security', 'alt-svc',
    'cross-origin-resource-policy', 'cross-origin-opener-policy', 'cross-origin-embedder-policy',   // the app's own isolation headers (vite.config.ts) are not the upstream site's
]);

function _copyRespHeaders(upstream: Response, res: ServerResponse): void {
    upstream.headers.forEach((v, k) => {
        // x-fg-*: the page trusts these (a guest-quota pause, a proxy refusal, a session challenge) when they come from the relay, so a fetched site must not supply them.
        if (_SKIP_RESP_HEADERS.has(k) || k.startsWith('access-control-') || k.startsWith('x-fg-')) return;
        res.setHeader(k, v);
    });
}

// Headers a GET proxy caller may set via ?h=<base64 JSON> (same whitelist as the CF Worker).
const _SAFE_GET_HEADERS = new Set(['accept', 'accept-language', 'cache-control', 'referer', 'x-requested-with', 'content-type']);

// ── The API ───────────────────────────────────────────────────────────────────

interface DevApiOptions {
    bind: string;
    port: number;
    allowedOrigins: Set<string>;
    token: string;
    keys: Record<string, string>;
    fetchImpl?: typeof fetch;
}

export function createDevApi(opts: DevApiOptions) {
    const { bind, port, allowedOrigins, token, keys } = opts;
    const fetchImpl = opts.fetchImpl ?? pinnedFetch(port);
    const lan = bind !== '127.0.0.1';

    async function apiExecute(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let tmpDir: string | null = null;
        try {
            let body: any; try { body = JSON.parse(await readBody(req)); }
            catch (e) { jsonErr(res, e instanceof BodyTooLarge ? 413 : 400, e instanceof BodyTooLarge ? 'request body too large' : 'invalid JSON body'); return; }
            const language: string = body.language ?? 'bash';
            const code: string = body.code ?? '';
            const files: Record<string, string> = body.files ?? {};

            let cmd: [string, string[]];
            if (language === 'bash') cmd = ['bash', ['-c', code]];
            else if (language === 'python' || language === 'python3') cmd = ['python3', ['-c', code]];
            else { jsonErr(res, 400, `Unsupported language: ${language}`); return; }

            tmpDir = await mkdtemp(join(tmpdir(), 'fg_'));
            // What was copied in, by path inside the run directory: the bytes (to tell a changed file from an
            // untouched one without decoding it) and the name the browser knows it by (to report deletions).
            const sent = new Map<string, { bytes: Buffer; name: string }>();
            for (const [relPath, content] of Object.entries(files)) {
                const safe = normalize(join(tmpDir, relPath));
                if (!safe.startsWith(tmpDir + sep)) continue;
                await mkdir(dirname(safe), { recursive: true });
                // Binary files are tagged '\x00BIN\x00<base64>' by the browser
                const bytes = content.startsWith('\x00BIN\x00') ? Buffer.from(content.slice(5), 'base64') : Buffer.from(content, 'utf-8');
                await writeFile(safe, bytes);
                sent.set(relative(tmpDir, safe), { bytes, name: relPath });
            }

            let stdout = '', stderr = '', exitCode = 0;
            const limitMs = body.timeout_s != null ? execTimeoutMs(body.timeout_s) : EXECUTE_TIMEOUT_MS;   // clamped here: a browser-supplied number is not trusted
            try {
                const env: Record<string, string> = { ...scrubEnv(process.env), HOME: tmpDir };
                const [bin, binArgs] = execIsolation() === 'bwrap'
                    ? ['bwrap', [...bwrapArgs(tmpDir, env.PATH ?? '', homedir()), '--', cmd[0], ...cmd[1]]]
                    : cmd;
                const running = spawnCapture(bin, binArgs, { cwd: tmpDir, timeout: limitMs, env, maxBuffer: 10 * 1024 * 1024 });
                // The browser went away (Stop, closed tab): end the command, and what it started, instead of letting it run on.
                res.on('close', () => { if (!res.writableEnded) running.killTree(); });
                const r = await running.result;
                stdout = r.stdout; stderr = r.stderr;
            } catch (err: any) {
                stdout = err.stdout ?? ''; stderr = err.stderr ?? '';
                const failure = execFailure(err, limitMs);
                exitCode = failure.exit_code;
                if (failure.note) stderr = stderr ? `${stderr}\n${failure.note}` : failure.note;
            }

            if (res.destroyed || res.writableEnded) return;   // nobody is waiting for the result
            const filesWritten: Record<string, string> = Object.create(null);
            const seen = new Set<string>();   // every file still there after the run, whatever its kind
            const symlinked: string[] = [];   // links the walk does not follow: what a directory they replaced held is unknown, not deleted (codex H003)
            // A run that leaves a node_modules or a clone must not make the reply too big for JSON (the command's own output was lost in a 500): files past this total are listed, not copied
            // (review 2026-11-11 F07).
            const FILES_BACK_MAX = 64 * 1024 * 1024; let filesBack = 0;
            const skipped: { path: string; size: number }[] = [];
            const walk = async (dir: string): Promise<void> => {
                for (const entry of await readdir(dir, { withFileTypes: true })) {
                    const abs = join(dir, entry.name);
                    if (entry.name.toLowerCase() === '.git') continue;   // the workspace refuses every write inside .git (_refuseGitMetadata): a `git init` or clone would come back as one "[write failed]" per file
                    if (entry.isDirectory()) { await walk(abs); continue; }
                    seen.add(relative(tmpDir!, abs).split(sep).join('/'));   // a path as the workspace spells it, on Windows too (review of d385ad1)
                    // Skip symlinks: agent code inside the sandbox can create a dangling symlink
                    // to any host path (e.g. ~/.config/freegent/credentials), and readFile would
                    // follow it outside the sandbox namespace. O_NOFOLLOW is a second line of
                    // defence against a TOCTOU race between isSymbolicLink and the open.
                    if (entry.isSymbolicLink()) { symlinked.push(relative(tmpDir!, abs).split(sep).join('/')); continue; }
                    if (!entry.isFile()) continue;   // a FIFO left by the run blocks open() until a writer comes, and the reply never went out (codex I001); it stays in `seen`, so it is not reported deleted
                    const rel = relative(tmpDir!, abs).split(sep).join('/');
                    try {
                        const fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
                        const size = (await fh.stat()).size;
                        if (size > FILES_BACK_MAX) { await fh.close(); if (skipped.length < 100) skipped.push({ path: rel, size }); continue; }
                        const rawBytes = await fh.readFile().finally(() => fh.close());
                        // Untouched files are recognised by their bytes. Decoding first replaced the invalid
                        // bytes of a non-UTF-8 file with U+FFFD and then took that for a change.
                        if (sent.get(rel)?.bytes.equals(rawBytes)) continue;
                        // Only what travels back counts: a large unchanged workspace must not use up the budget before an edited file is reached (review 2026-11-16 CR-01).
                        if (filesBack + rawBytes.length > FILES_BACK_MAX) { if (skipped.length < 100) skipped.push({ path: rel, size: rawBytes.length }); continue; }
                        filesBack += rawBytes.length;
                        const text = outputAsText(rawBytes);
                        filesWritten[rel] = text ?? '\x00BIN\x00' + rawBytes.toString('base64');
                    } catch { /* unreadable */ }
                }
            };
            await walk(tmpDir);
            // Files the run removed or renamed: the browser must not keep them.
            // A renamed file whose new name was left out of the copy-back (budget, size) must not also lose its old one: while anything was skipped, no removal is reported.
            const filesDeleted = skipped.length ? [] : [...sent].filter(([rel]) => !seen.has(rel) && !symlinked.some(l => rel.startsWith(l + '/'))).map(([, v]) => v.name);
            jsonSend(res, { stdout, stderr, exit_code: exitCode, files_written: filesWritten, ...(filesDeleted.length ? { files_deleted: filesDeleted } : {}), ...(skipped.length ? { files_skipped: skipped } : {}) });
        } catch (err: any) {
            jsonErr(res, 500, String(err));
        } finally {
            if (tmpDir) rm(tmpDir, { recursive: true, force: true }).catch(() => {});
        }
    }

    async function apiGit(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let body: any; try { body = JSON.parse(await readBody(req)); }
        catch (e) { jsonErr(res, e instanceof BodyTooLarge ? 413 : 400, e instanceof BodyTooLarge ? 'request body too large' : 'invalid JSON body'); return; }
        const args: unknown = body.args;
        if (!Array.isArray(args) || !args.every((a): a is string => typeof a === 'string')) {
            jsonErr(res, 400, 'args must be a list of strings'); return;
        }
        const refusal = gitArgsRefusal(args);
        if (refusal) { jsonErr(res, 403, refusal); return; }
        // Network-bound: clients share one working tree, so only read-only subcommands.
        if (lan) {
            const why = gitReadOnlyRefusal(args);
            if (why) { jsonErr(res, 403, why); return; }
        }
        // With bubblewrap, git sees only the system directories and this repository (read-write):
        // hooks and repo config it runs can't reach your home directory. Remote operations that
        // need your SSH keys or credential helper won't work from here — push from your shell.
        const repo = process.cwd();
        const env = { ...scrubEnv(process.env), ..._gitIdentityEnv(repo) };
        const [bin, binArgs] = execIsolation() === 'bwrap'
            ? ['bwrap', [...bwrapArgs(repo, env.PATH ?? '', homedir()), '--setenv', 'HOME', '/tmp', '--', 'git', ...hardenGitArgs(args)]]
            : ['git', hardenGitArgs(args)];
        let stdout = '', stderr = '', returncode = 0;
        // The same runner as /api/execute: a time limit, no prompt for credentials (a fetch from a host that stops answering used to hang the request for ever), and the
        // process tree ends when the client leaves (review 2026-11-11 F10).
        const run = spawnCapture(bin, binArgs, { cwd: repo, env: { ...env, GIT_TERMINAL_PROMPT: '0' }, timeout: EXECUTE_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 });
        res.on('close', () => { if (!res.writableEnded) run.killTree(); });
        try {
            const r = await run.result;
            stdout = r.stdout; stderr = r.stderr;
        } catch (err: any) {
            stdout = err.stdout ?? ''; stderr = err.stderr ?? '';
            const f = execFailure(err);
            returncode = f.exit_code;
            if (f.note) stderr += `${stderr && !stderr.endsWith('\n') ? '\n' : ''}${f.note}\n`;
        }
        jsonSend(res, { stdout, stderr, returncode });
    }

    async function apiProxyGet(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const params = new URLSearchParams((req.url ?? '').split('?')[1] ?? '');
        const target = params.get('url') ?? '';
        if (!target) { proxyErr(res, 400, 'Missing url parameter'); return; }
        const headers: Record<string, string> = { 'User-Agent': 'Mozilla/5.0' };
        const h = params.get('h');
        if (h) {
            try {
                for (const [k, v] of Object.entries(JSON.parse(Buffer.from(h, 'base64').toString('utf-8'))))
                    if (_SAFE_GET_HEADERS.has(k.toLowerCase()) && typeof v === 'string' && v.length < 512) headers[k] = v;
            } catch { /* ignore malformed ?h= */ }
        }
        try {
            const s = substituteServerKeys(target, headers, undefined, keys);
            const up = await publicGet(s.url, s.headers, port, s.used);
            for (const [k, v0] of Object.entries(up.headers)) {
                const v = s.used && typeof v0 === 'string' ? redactServerKeys(v0, keys) : v0;   // headers can echo the key too (S1)
                // publicGet passes bytes through undecoded, so Content-Encoding (if the upstream
                // ignored the identity request) must travel with them.
                if (k === 'content-encoding' && v) { res.setHeader(k, v as any); continue; }
                if (v === undefined || _SKIP_RESP_HEADERS.has(k) || k.startsWith('access-control-') || k.startsWith('x-fg-')) continue;
                res.setHeader(k, v as any);
            }
            res.setHeader('Content-Type', (up.headers['content-type'] as string) ?? 'text/plain');
            // An upstream that echoes the request headers or query in its answer must not hand the real key to the page (R96c-1).
            // (S1) Any type is redacted by bytes; a reply that stayed compressed despite the identity request cannot be searched, so it is not passed on.
            if (s.used && up.headers['content-encoding'] && !/^identity$/i.test(String(up.headers['content-encoding']))) throw new ProxyRefusal('the upstream compressed a reply that carries a server key; it cannot be checked for the key');
            const out = s.used ? _redactBuf(up.body, _keyForms(keys)) : up.body;
            res.setHeader('Content-Length', out.length);
            res.writeHead(up.status);
            res.end(out);
        } catch (err: any) {
            if (err instanceof ProxyRefusal) proxyErr(res, 403, err.message);
            else proxyErr(res, 502, redactServerKeys(`Proxy error: ${err?.message ?? err}`, keys));
        }
    }

    async function apiProxyPost(req: IncomingMessage, res: ServerResponse): Promise<void> {
        let headersSent = false;
        try {
            let body: any; try { body = JSON.parse(await readBody(req)); }
            catch (e) { proxyErr(res, e instanceof BodyTooLarge ? 413 : 400, e instanceof BodyTooLarge ? 'request body too large' : 'invalid JSON body'); return; }
            const target: string = body.url ?? '';
            if (!target) { proxyErr(res, 400, 'Missing url field in body'); return; }
            const method: string = String(body.method ?? 'POST').toUpperCase();
            if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/.test(method)) { proxyErr(res, 400, 'unsupported method'); return; }
            const rawHeaders: Record<string, string> = body.headers ?? {};
            // bodyB64: binary bodies (e.g. multipart audio uploads) relayed by the page's fetch wrapper.
            const strBody: string | undefined = body.body != null
                ? (typeof body.body === 'string' ? body.body : JSON.stringify(body.body)) : undefined;
            const s = substituteServerKeys(target, rawHeaders, strBody, keys);
            const reqBody = typeof body.bodyB64 === 'string' ? Buffer.from(body.bodyB64, 'base64') : s.body;

            // Optional: FG_PROXY_POST_ALLOW=http://127.0.0.1:8000,https://openrouter.ai limits the POST proxy to
            // the endpoints you configured. Unset, any public or private host is allowed (token holders only).
            const allow = postTargetRefusal(s.url, process.env.FG_PROXY_POST_ALLOW);
            if (allow) throw new ProxyRefusal(allow);
            // The browser leaving (Stop, a closed tab, a reload) must end the upstream request too. Without this the model
            // server kept generating for a client that was gone (Stop never stopped a local model), and big abandoned
            // prompts piled up in vLLM's queue until it stopped answering anyone (found by the real-model browser run).
            const upstreamAbort = new AbortController();
            res.on('close', () => { if (!res.writableEnded) upstreamAbort.abort(); });
            const upstream = await guardedFetch(s.url, { method, headers: s.headers, body: reqBody as any, signal: upstreamAbort.signal }, port, s.used, fetchImpl,
                next => postTargetRefusal(next, process.env.FG_PROXY_POST_ALLOW), body.noRedirect === true);
            _copyRespHeaders(upstream, res);
            if (s.used) for (const k of Object.keys(res.getHeaders())) { const hv = res.getHeader(k); if (typeof hv === 'string') res.setHeader(k, redactServerKeys(hv, keys)); }   // (S1)
            res.setHeader('Content-Type', upstream.headers.get('Content-Type') ?? 'application/octet-stream');
            res.writeHead(upstream.status);
            res.flushHeaders();
            headersSent = true;

            if (upstream.body) {
                const reader = upstream.body.getReader();
                const red = s.used ? _streamRedactor(keys) : null;   // a key echoed by the upstream never reaches the page (S1)
                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) { const rest = red?.end(); if (rest?.length) res.write(rest); break; }
                        const piece = red ? red.push(value) : value;
                        if (!piece.length) continue;
                        // Wait for a slow reader instead of queueing the whole response in memory (N002); a closed client ends the wait.
                        if (!res.write(piece) && !res.destroyed && !res.writableEnded)
                            await new Promise<void>(r => { const f = () => { res.off('drain', f); res.off('close', f); r(); }; res.once('drain', f); res.once('close', f); });
                    }
                } catch (streamErr: any) {
                    if (upstreamAbort.signal.aborted) { reader.cancel().catch(() => {}); return; }
                    try { res.write(`data: ${JSON.stringify({ error: { message: redactServerKeys(`Stream error: ${streamErr}`, keys) } })}\n\n`); }
                    catch { /* client disconnected */ }
                }
            }
            res.end();
        } catch (err: any) {
            if (!headersSent) {
                try {
                    if (err instanceof ProxyRefusal) proxyErr(res, 403, err.message);
                    else proxyErr(res, 502, redactServerKeys(`Proxy error: ${err}`, keys));
                } catch { /* client disconnected */ }
            } else {
                try {
                    res.write(`data: ${JSON.stringify({ error: { message: redactServerKeys(`Proxy error: ${err}`, keys) } })}\n\n`);
                    res.end();
                } catch { /* client disconnected */ }
            }
        }
    }

    // Connect-style middleware for /api/*. Anything else is passed on.
    async function middleware(req: IncomingMessage, res: ServerResponse, next: () => void): Promise<void> {
        const url = req.url ?? '';
        if (!url.startsWith('/api/')) { next(); return; }
        const method = (req.method ?? 'GET').toUpperCase();
        const origin = req.headers.origin ?? '';
        if (allowedOrigins.has(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept, X-FG-Token');
        res.setHeader('Access-Control-Expose-Headers', 'X-FG-Proxy-Error, Retry-After, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, X-RateLimit-Reset-Requests, X-RateLimit-Reset-Tokens');
        if (method === 'OPTIONS') {
            res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' });
            res.end(); return;
        }
        if (origin && !allowedOrigins.has(origin)) { jsonErr(res, 403, 'Cross-origin request rejected'); return; }
        // Behind a reverse proxy every client shares the socket peer; the proxy appends the real address last (see _throttleKey).
        const clientIp = _throttleKey(req.socket.remoteAddress, req.headers['x-forwarded-for']);
        if (_checkTokenThrottle(clientIp)) { jsonErr(res, 429, 'Too many failed token attempts'); return; }
        const given = req.headers['x-fg-token'];
        if (!_tokenOk(Array.isArray(given) ? given[0] : given, token)) {
            _recordTokenFailure(clientIp);
            jsonErr(res, 401, lan
                ? 'Missing or wrong FreeGent token. Open the URL printed by the dev server (it includes #fg_token=…).'
                : 'Missing or wrong FreeGent token. Open the URL the dev server printed (it includes #fg_token=…); reloading the page helps only where the page was served with the token.');
            return;
        }
        _tokenFailures.delete(clientIp); // clear failure count on successful auth
        const path = url.split('?')[0];
        // /api/execute and /api/git run shell commands on this machine — only the local browser
        // needs them. /api/proxy is needed by LAN devices for fetch_url (CORS bypass) and LLM calls.
        const isLoopback = isLocalRequest(req.socket.remoteAddress, req.headers);
        if (!isLoopback && (path === '/api/execute' || path === '/api/git')) {
            jsonErr(res, 403, 'This endpoint is only accessible from the local machine');
            return;
        }
        try {
            if (path === '/api/proxy'   && method === 'GET')  return await apiProxyGet(req, res);
            if (path === '/api/proxy'   && method === 'POST') return await apiProxyPost(req, res);
            if (path === '/api/execute' && method === 'POST') return await apiExecute(req, res);
            if (path === '/api/git'     && method === 'POST') return await apiGit(req, res);
            jsonErr(res, 404, `No such endpoint: ${method} ${path}`);
        } catch (err: any) {
            if (!res.headersSent) jsonErr(res, 500, String(err));
        }
    }

    return { middleware };
}

/** Run a command and collect its output, like execFile, but in a process group of its own (not on Windows) so that the whole
 *  tree can be ended: execFile does not pass `detached` on to spawn, and killing only the shell left what it started running.
 *  Rejects like execFile does (code, signal, killed, stdout, stderr), so execFailure() reads the result the same way. */
export function spawnCapture(bin: string, args: string[], opts: { cwd: string; env: Record<string, string>; timeout: number; maxBuffer: number }):
    { result: Promise<{ stdout: string; stderr: string }>; killTree: () => void } {
    const child = spawn(bin, args, { cwd: opts.cwd, env: opts.env, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', size = 0, timedOut = false, overflow = false;
    const killTree = () => {
        try { if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL'); else child.kill('SIGKILL'); }
        catch { try { child.kill('SIGKILL'); } catch {} }
    };
    const timer = setTimeout(() => { timedOut = true; killTree(); }, opts.timeout);
    const collect = (isErr: boolean) => (chunk: string) => {
        size += Buffer.byteLength(chunk);
        if (size > opts.maxBuffer) { overflow = true; killTree(); return; }
        if (isErr) stderr += chunk; else stdout += chunk;
    };
    child.stdout!.setEncoding('utf8').on('data', collect(false));
    child.stderr!.setEncoding('utf8').on('data', collect(true));
    const result = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
        child.on('error', err => { clearTimeout(timer); reject(Object.assign(err, { stdout, stderr })); });
        child.on('close', (code, signal) => {
            clearTimeout(timer);
            if (overflow) return reject(Object.assign(new Error('stdout/stderr maxBuffer length exceeded'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', stdout, stderr }));
            if (code === 0 && !signal) return resolve({ stdout, stderr });
            reject(Object.assign(new Error(`Command failed (${signal ?? code})`), { code: code ?? undefined, signal: signal ?? undefined, killed: !!signal && (timedOut || signal === 'SIGKILL'), stdout, stderr }));
        });
    });
    return { result, killTree };
}

/** A file's bytes as text when they are text (valid UTF-8 without NUL in the first 8 KB), else null: those travel as base64. */
function outputAsText(bytes: Buffer): string | null {
    if (bytes.subarray(0, 8192).includes(0)) return null;
    try { return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}

// How a failed execFile ended. A timeout rejects with { code: null, killed: true, signal } — not
// code 'ETIMEDOUT', which the handler used to test, so a timed-out command came back as a plain
// exit 1 — and output past maxBuffer rejects with a string code.
export const EXECUTE_TIMEOUT_MS = 120_000;   // same limit as native-exec.ts
export function execFailure(err: any, limitMs: number = EXECUTE_TIMEOUT_MS): { exit_code: number; note: string } {
    if (err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
        return { exit_code: 1, note: 'Stopped: the command printed more than 10 MB. Redirect its output to a file and read part of it.' };
    if (err?.killed && err?.signal)
        return { exit_code: 124, note: `Command timed out after ${Math.round(limitMs / 1000)}s. Run long jobs in the background, or in smaller steps.` };
    if (typeof err?.code === 'number') return { exit_code: err.code, note: '' };
    if (err?.signal) return { exit_code: 1, note: `Ended by signal ${err.signal}.` };
    return { exit_code: 1, note: typeof err?.code === 'string' ? `Could not run: ${err.code}` : '' };
}

// ── Page script ───────────────────────────────────────────────────────────────

// Inline script injected at the top of <head> by the dev/preview server. It runs before any
// module and wraps window.fetch:
//   - same-origin /api/* requests get the X-FG-Token header;
//   - a request carrying a server-key placeholder is sent through /api/proxy, which swaps in the
//     key (only for that key's provider hosts).
// ES5 only: it must parse on every browser the app supports (see the polyfill note in index.html).
export function buildClientScript(token: string | null, keyStatus: Record<string, string>, info: { execIsolated: boolean } = { execIsolated: false }): string {
    const cfg = JSON.stringify({ token, keys: keyStatus, info }).replace(/</g, '\\u003c');
    return `(function(){
var cfg=${cfg};
window.__FG_SERVER_KEYS=cfg.keys;
window.__FG_SERVER_INFO=cfg.info;
var token=cfg.token||'';
try{
  var m=/[#&]fg_token=([A-Za-z0-9_-]+)/.exec(location.hash)||/[?&]fg_token=([A-Za-z0-9_-]+)/.exec(location.search);
  if(m){token=m[1];localStorage.setItem('fg_server_token',token);
    var q=location.search.replace(/([?&])fg_token=[^&]*&?/,'$1').replace(/[?&]$/,'');
    var hs=location.hash.replace(/([#&])fg_token=[^&]*&?/,'$1').replace(/[#&]$/,'');
    history.replaceState(null,'',location.pathname+q+hs);}
  else if(!token){token=localStorage.getItem('fg_server_token')||'';}
}catch(e){}
// With the key lock on, the saved token is in the vault and unreadable until it is unlocked: read at each request, not once at load (the vault module installs its own getItem later).
window.addEventListener('fg-vault-change',function(e){if(e&&e.detail&&e.detail.reason==='lock')token='';});   // locking the keys ends this page's access to /api/* until they are unlocked (S10)
function tok(){if(!token){try{token=localStorage.getItem('fg_server_token')||'';}catch(e){}}return token;}
var PH=/__fgsk__fg_[a-z0-9_]+?__/;
var orig=window.fetch.bind(window);
function hdrs(h){var o={};if(!h)return o;
  if(typeof Headers!=='undefined'&&h instanceof Headers){h.forEach(function(v,k){o[k]=v;});}
  else if(Array.isArray(h)){for(var i=0;i<h.length;i++)o[h[i][0]]=h[i][1];}
  else{for(var k in h)if(Object.prototype.hasOwnProperty.call(h,k))o[k]=h[k];}
  return o;}
function b64(buf){var b=new Uint8Array(buf),s='',n=0x8000;
  for(var i=0;i<b.length;i+=n)s+=String.fromCharCode.apply(null,b.subarray(i,i+n));return btoa(s);}
function hasPH(u,h,body){if(PH.test(u))return true;
  for(var k in h)if(PH.test(String(h[k])))return true;
  return typeof body==='string'&&PH.test(body);}
window.fetch=function(input,init){
  try{
    var isReq=typeof Request!=='undefined'&&input instanceof Request;
    var u=new URL(isReq?input.url:String(input),location.href);
    init=init||{};
    if(u.origin===location.origin&&u.pathname.indexOf('/api/')===0){
      if(isReq){var r=new Request(input,init);if(tok())r.headers.set('X-FG-Token',token);return orig(r);}
      var h0=hdrs(init.headers);if(tok())h0['X-FG-Token']=token;
      return orig(input,Object.assign({},init,{headers:h0}));}
    var h,body;
    // fetch(new Request(...)) with a placeholder went out as is (codex R204): read the Request's URL, headers and body like init's.
    if(isReq){var rq=new Request(input.clone(),init);h=hdrs(rq.headers);   /* a clone: constructing from the Request itself used up its body, and the untouched call then failed */
      if(!hasPH(rq.url,h,null))return orig(input,init);
      body=rq.method==='GET'||rq.method==='HEAD'?null:rq.body;init={method:rq.method,signal:rq.signal};}
    else{h=hdrs(init.headers);body=init.body;if(!hasPH(u.href,h,body))return orig(input,init);}
    var send=function(p){var ph={'Content-Type':'application/json'};if(tok())ph['X-FG-Token']=token;
      return orig(location.origin+'/api/proxy',{method:'POST',headers:ph,body:JSON.stringify(p),signal:init.signal});};
    var p={url:u.href,method:(init.method||'GET').toUpperCase(),headers:h};
    if(body==null||typeof body==='string'){if(body!=null)p.body=body;return send(p);}
    var rb=new Response(body),ct=rb.headers.get('content-type');
    return rb.arrayBuffer().then(function(buf){p.bodyB64=b64(buf);
      var has=false;for(var k in h)if(k.toLowerCase()==='content-type')has=true;
      if(ct&&!has)p.headers['Content-Type']=ct;return send(p);});
  }catch(e){return orig(input,init);}
};
})();`;
}

// Insert the page script right after <head> (used by the preview server, where Vite's
// transformIndexHtml doesn't run).
export function injectClientScript(html: string, script: string): string {
    return injectIntoHead(html, `<script>${script.replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--')}</script>`);   // a closing tag or comment opener inside the code must not end the element
}

// URLs to open from other devices when the server is LAN-bound.
export function lanUrls(port: number, https: boolean, token = '', allowedOrigins: Iterable<string> = []): string[] {
    const proto = https ? 'https' : 'http';
    const ips = Object.values(networkInterfaces()).flat()
        .filter((i): i is NonNullable<typeof i> => !!i && !i.internal && i.family === 'IPv4')
        .map(i => i.address);
    // The token rides in the fragment (never sent to a server); the page script keeps it and strips it from the address bar. SECURITY.md: a LAN-bound server does not embed it.
    const frag = token ? `#fg_token=${token}` : '';
    const urls = [`${proto}://localhost:${port}/${frag}`, ...ips.map(ip => `${proto}://${ip}:${port}/${frag}`)];
    // An origin the person configured (a host name for the passkey lock, which needs one) is a place to open the page: a token saved on an IP origin is not there (review of 16a8b2e).
    for (const o of allowedOrigins) {
        try { const u = new URL(o); if (/^https?:$/.test(u.protocol) && !urls.some(x => x.startsWith(u.origin + '/'))) urls.push(`${u.origin}/${frag}`); } catch {}
    }
    return urls;
}

// ── Exec sandbox bundle ───────────────────────────────────────────────────────

// Bundle exec-sandbox/entry.ts (and the WASM shell it loads) into one classic script for the
// sandbox frame: served by the dev/preview server and emitted into dist/ by vite.config.ts.
//   - shiro/fg-filesystem's ../workspace import → exec-sandbox/workspace-rpc.ts (the page's workspace)
//   - localStorage/sessionStorage → in-memory objects, indexedDB → a stand-in that fails softly
//     (opaque origins can't use either)
//   - the Pyodide and WASI worker sources are inlined; the frame starts them from blob URLs
export async function buildExecSandbox(root: string): Promise<string> {
    const esbuild = await import('esbuild');
    const workspaceShim = join(root, 'exec-sandbox', 'workspace-rpc.ts');
    const legacyInspect = join(root, 'exec-sandbox', 'legacy-inspect.ts');
    const storageDefines = {
        'localStorage': 'globalThis.__fgMemStorage',
        'window.localStorage': 'globalThis.__fgMemStorage',
        'globalThis.localStorage': 'globalThis.__fgMemStorage',
        'sessionStorage': 'globalThis.__fgMemSession',
        'window.sessionStorage': 'globalThis.__fgMemSession',
        'indexedDB': 'globalThis.__fgNoIndexedDB',
        'window.indexedDB': 'globalThis.__fgNoIndexedDB',
    };
    const rpcPlugin = (shared: boolean, legacyFormat: boolean) => ({
        name: 'fg-workspace-rpc',
        setup(b: any) {
            b.onResolve({ filter: /^\.\.\/workspace$/ }, (args: any) =>
                args.importer.endsWith(join('shiro', 'fg-filesystem.ts')) ? { path: workspaceShim } : undefined);
            if (legacyFormat) b.onResolve({ filter: /^node-inspect-extracted$/ }, () => ({ path: legacyInspect }));
            if (shared) {
                b.onResolve({ filter: /^\.\/channel$/ }, (args: any) =>
                    args.importer.startsWith(join(root, 'exec-sandbox')) ? { path: 'shared-channel', namespace: 'fg-rpc' } : undefined);
                b.onLoad({ filter: /.*/, namespace: 'fg-rpc' }, () => ({ contents:
                    'export const workspaceCall=(...a)=>globalThis.__fgExecChannel.workspaceCall(...a);' +
                    'export const pageFetch=(...a)=>globalThis.__fgExecChannel.pageFetch(...a);' +
                    'export const netCheck=(...a)=>globalThis.__fgExecChannel.netCheck(...a);' +
                    'export const packageCacheCall=(...a)=>globalThis.__fgExecChannel.packageCacheCall(...a);', loader: 'js' }));
            }
        },
    });
    const common = { bundle: true, minifyWhitespace: true, minifySyntax: true, format: 'iife' as const, platform: 'browser' as const, write: false, logLevel: 'silent' as const, supported: { 'regexp-lookbehind-assertions': false } };
    const workerBuild = await esbuild.build({ ...common, entryPoints: [join(root, 'pyodide-worker.ts')], target: 'es2019' });
    const wasiWorkerBuild = await esbuild.build({ ...common, entryPoints: [join(root, 'shiro', 'wasi-worker.ts')], target: 'es2019', supported: { 'bigint': true, 'regexp-lookbehind-assertions': false } });
    const bashBuild = await esbuild.build({ ...common, entryPoints: [join(root, 'exec-sandbox', 'bash-entry.ts')], target: 'es2019', supported: { 'bigint': true, 'regexp-lookbehind-assertions': false },
        define: { ...storageDefines, __WASI_WORKER_SRC__: JSON.stringify(wasiWorkerBuild.outputFiles![0].text) }, plugins: [rpcPlugin(true, true)] });
    const modernJsBuild = await esbuild.build({ ...common, entryPoints: [join(root, 'exec-sandbox', 'js-modern-entry.ts')], target: 'es2019',
        define: storageDefines, plugins: [rpcPlugin(true, false)] });
    const jsWorkerBuild = await esbuild.build({ ...common, entryPoints: [join(root, 'exec-sandbox', 'js-worker-entry.ts')], target: 'es2019',
        define: storageDefines, plugins: [rpcPlugin(false, false)] });
    const result = await esbuild.build({ ...common, entryPoints: [join(root, 'exec-sandbox', 'entry.ts')], target: 'es2019',
        define: { ...storageDefines,
            __PYODIDE_WORKER_SRC__: JSON.stringify(workerBuild.outputFiles![0].text),
            __BASH_SANDBOX_SRC__: JSON.stringify(bashBuild.outputFiles![0].text),
            __MODERN_JS_SRC__: JSON.stringify(modernJsBuild.outputFiles![0].text),
            __JS_WORKER_SRC__: JSON.stringify(jsWorkerBuild.outputFiles![0].text),
        }, plugins: [rpcPlugin(false, true)] });
    return result.outputFiles![0].text;
}
