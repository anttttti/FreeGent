// profile-keys.ts — which saved settings are credentials (never written to the profile file).
//
// Credentials only. The old pattern /key|token|secret|password/ also caught fg_agent_compact_tokens, so a compaction threshold set with /set
// vanished on exit (TUI report case 026); a token budget is a setting, a "…_token" is a credential.
const CREDENTIAL = /key|secret|password|passphrase|(?:^|_)token(?:_|$)|^fg_pass$/i;   // fg_pass: the old Worker password, in the vault's list (key-vault.ts isVaultName) but not matched by the words above (R9a-2)
export const isCredentialKey = (k: string): boolean => CREDENTIAL.test(k);
/** A URL query parameter that carries a credential: a setting-name match, or the names APIs use for one (`?authorization=Bearer …`, `?sig=…`). Not for setting names: `auth` or `session` there are ordinary settings. */
export const isCredentialParam = (k: string): boolean => isCredentialKey(k) || /^(?:authorization|auth|credentials?|sig|signature|session|sessionid|cookie|bearer)$/i.test(k);

// fg_custom_models holds each model's API key beside its settings. Profiles are shared files and are
// documented as credential-free, so the keys are dropped from every profile and put back on apply.
// A value that is not a JSON list of models (truncated, another shape) is dropped, not passed on: it can still hold a key (codex R199).
// A URL that carries a credential: user info, or a query parameter named like a credential (?key=…, ?api_key=…, ?access_token=…), by the rule stored-credentials.ts uses (review of 75c664a).
export function urlCarriesCredential(v: unknown): boolean {
    if (typeof v !== 'string') return false;
    let t = v.trim();
    // An address written without its scheme (`user:pw@host/path`, `host/v1?api_key=…`) is read as https://, as the endpoint settings do.
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(t)) { if (/^(?:[^\s/?#@:]+:[^\s/?#@]+@|[a-z0-9.-]+\.[a-z]{2,}(?::\d+)?[/?#])/i.test(t)) t = `https://${t}`; else return false; }
    try { const u = new URL(t); return !!u.username || !!u.password || [...u.searchParams].some(([k, val]) => val && isCredentialParam(k)); } catch { return /^[a-z][a-z0-9+.-]*:\/\/[^/\s]*@/i.test(t); }
}

export function stripModelKeys(json: string | null | undefined): string | null | undefined {
    if (json == null) return json;
    try {
        const arr = typeof json === 'string' ? JSON.parse(json) : null;
        if (!Array.isArray(arr)) return undefined;
        // An entry that is not a model record (a string holding a model and its key as JSON text) is dropped: it cannot be told apart from a credential carrier.
        return JSON.stringify(arr.filter((m: any) => m && typeof m === 'object' && !Array.isArray(m)).map((m: any) => {
            const { key: _k, apiKey: _a, ...rest } = m;
            for (const f of Object.keys(rest)) if (urlCarriesCredential((rest as any)[f])) delete (rest as any)[f];   // a model's own url with a credential in it
            return rest;
        }));
    } catch { return undefined; }
}

// One sanitizer for every way a profile is stored or written out: an imported file or a profile saved before keys were dropped can carry scalar keys
// (fg_openai_key, fg_tavily_key), which were stored as given and exported again (codex R140).
export function credentialFreeSettings(settings: Record<string, any>): Record<string, any> {
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(settings ?? {})) {
        // fg_mcp_servers holds auth headers (never in profiles, storage-keys.ts); a URL with user:password@ in it (a search proxy, an endpoint) is a credential too (codex R1066, R1072-R1075).
        if (isCredentialKey(k) || k === 'fg_mcp_servers' || urlCarriesCredential(v)) continue;
        clean[k] = v;
    }
    if ('fg_custom_models' in clean) {
        const models = stripModelKeys(clean.fg_custom_models);
        if (models === undefined) delete clean.fg_custom_models; else clean.fg_custom_models = models;
    }
    return clean;
}

