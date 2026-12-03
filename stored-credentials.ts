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

import { isCredentialKey } from './profile-keys.js';
import { keyVaultValues, KEY_VAULT_LS } from './key-vault.js';

const STRUCTURED = ['fg_mcp_servers', 'fg_custom_models', 'fg_search_proxy', 'fg_openai_url'];

/** Credential values held inside one structured setting. */
/** What a saved URL carries that must not be echoed: the password, user:password, a token alone in the user part (https://TOKEN@host), and a key in the
 *  query (?key=…, ?api_key=…, ?access_token=…) named by the same rule as saved settings (opencode ODR-05, exploration I025, I026, I028). */
function _urlSecrets(raw: string): string[] {
    const out: string[] = [];
    try {
        const u = new URL(raw);
        if (u.password) {
            out.push(decodeURIComponent(u.password));
            if (u.username) out.push(decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password));
        } else if (u.username) out.push(decodeURIComponent(u.username));
        for (const [k, v] of u.searchParams) if (v && isCredentialKey(k)) out.push(v);
    } catch {}
    return out;
}

function _structuredValues(name: string, raw: string | null): string[] {
    if (!raw) return [];
    const out: string[] = [];
    try {
        if (name === 'fg_mcp_servers') {
            for (const s of JSON.parse(raw) || []) {
                for (const v of Object.values(s?.headers || {})) if (v) out.push(String(v));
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
    for (const v of keyVaultValues()) if (!v.trimStart().startsWith('[')) add(v);
    return [...vals];
}
