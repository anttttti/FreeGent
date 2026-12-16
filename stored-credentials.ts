// stored-credentials.ts — FreeGent: the one list of saved credential values, for redaction.
//
// Every channel that shows or sends text which could echo a key (provider and MCP errors, the chat
// log, the developer log) redacts with storedCredentialValues(), so they all know the same keys:
//   - localStorage entries whose name is a credential (profile-keys.ts's rule, so a "…_tokens" budget
//     is not one);
//   - values inside structured settings: MCP server headers, keys saved on custom models, and the
//     password in a proxy or endpoint URL;
//   - the key lock's values (key-vault.ts), which localStorage cannot enumerate while it is on.
// The redaction itself (known values plus well-known key shapes) is secrets.ts.

import { isCredentialKey, isCredentialParam } from './profile-keys.js';
import { keyVaultNames, KEY_VAULT_LS, STRUCTURED_CRED_NAMES as STRUCTURED } from './key-vault.js';

/** Credential values held inside one structured setting. */
/** What a saved URL carries that must not be echoed: the password, user:password, a token alone in the user part (https://TOKEN@host), and a key in the
 *  query (?key=…, ?api_key=…, ?access_token=…) named by the same rule as saved settings (opencode ODR-05, exploration I025, I026, I028). */
function _urlSecrets(raw: string): string[] {
    const out: string[] = [];
    // A part that is not valid percent-encoding is its own spelling: one bad `%` in a password must not end the scan of the query behind it.
    const dec = (x: string) => { try { return decodeURIComponent(x); } catch { return x; } };
    const add = (x: string) => { if (x) out.push(x); };
    let u: URL;
    // A saved address without a scheme (the search proxy: getSearchProxy() supplies https://) is read the way it is used. `user:pass@host/path` parses as a URL
    // with the scheme 'user:' and no credentials, so what decides is the `://`, not whether the parser throws.
    const s = raw.trim();
    try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `https://${s}`); } catch { return out; }
    if (u.password) {
        add(dec(u.password)); add(u.password);   // as typed (the URL parser keeps the percent spelling) and decoded
        if (u.username) add(dec(u.username) + ':' + dec(u.password));
    } else if (u.username) { add(dec(u.username)); add(u.username); }
    // The query by its raw text too: URLSearchParams gives the decoded value, and the original spelling (`opaque%2fvalue`, lower case) is what an error may echo.
    for (const pair of u.search.replace(/^\?/, '').split('&')) {
        const eq = pair.indexOf('='), k = dec((eq < 0 ? pair : pair.slice(0, eq)).replace(/\+/g, ' '));
        if (eq < 0 || !isCredentialParam(k)) continue;
        const rawV = pair.slice(eq + 1);
        add(dec(rawV.replace(/\+/g, ' '))); add(rawV);
    }
    return out;
}

function _structuredValues(name: string, raw: string | null): string[] {
    if (!raw) return [];
    const out: string[] = [];
    try {
        if (name === 'fg_mcp_servers') {
            for (const s of JSON.parse(raw) || []) {
                // Only the headers that can carry a secret: Content-Type: application/json would be redacted out of every message otherwise.
                for (const [h, v] of Object.entries(s?.headers || {})) if (v && !/^(?:content-type|accept|accept-language|user-agent|cache-control|mcp-protocol-version|x-requested-with)$/i.test(h)) out.push(String(v));
                if (typeof s?.url === 'string') out.push(..._urlSecrets(s.url));
            }
        } else if (name === 'fg_custom_models') {
            for (const m of JSON.parse(raw) || []) {
                for (const f of ['key', 'apiKey']) if (m?.[f]) out.push(String(m[f]));
                for (const f of ['url', 'baseUrl']) if (typeof m?.[f] === 'string') out.push(..._urlSecrets(m[f]));
            }
        } else out.push(..._urlSecrets(raw));
    } catch {}
    return out;
}

/** Every saved credential value this page knows. */
export function storedCredentialValues(): string[] {
    const vals = new Set<string>();
    const add = (v: string | null | undefined) => { const t = String(v ?? '').replace(/^"|"$/g, '').trim(); if (t) vals.add(t); };
    let s: Storage | null = null;
    try { s = typeof localStorage !== 'undefined' ? localStorage : null; } catch {}
    if (!s) return [];
    try {
        for (let i = 0; i < s.length; i++) {
            const k = s.key(i) || '';
            if (k !== KEY_VAULT_LS && !STRUCTURED.includes(k) && isCredentialKey(k)) add(s.getItem(k));   // not the encrypted blob
        }
        for (const n of STRUCTURED) for (const v of _structuredValues(n, s.getItem(n))) add(v);
    } catch {}
    // With the key lock on, its names are not enumerable in localStorage: add what it holds (while unlocked).
    // (The structured names were read above through getItem; adding their raw values made a plain URL such as http://localhost:11434/v1 a credential, redacted everywhere.)
    try { for (const n of keyVaultNames()) if (!STRUCTURED.includes(n)) add(s.getItem(n)); } catch {}
    return [...vals];
}
