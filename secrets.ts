// secrets.ts — FreeGent: the one text-redaction core. Pure (no DOM, no Node), so the page, the
// MCP client and tests share it.
//
// Two complementary mechanisms, both applied by redactText():
//   - verbatim values the caller knows are secret (stored API keys, MCP header values), in every
//     form they can appear in: as given, without a Bearer/Basic/Token prefix, URL-encoded;
//   - shapes of well-known credential formats, for secrets the caller does not know about
//     (a key the user pasted into the chat).
// Channels differ only in where their known values come from (convo-log.ts: localStorage keys and
// MCP headers; mcp.ts: the server's own headers). Environment scrubbing is by variable *name*, a
// different mechanism, and lives in secret-env.ts.

export const REDACTED = '[redacted]';
const MIN_SECRET_LEN = 8;   // shorter values would mangle ordinary text

// Built from parts so this file holds no secret-shaped literal (deploy.sh scans for those).
const SECRET_SHAPES: RegExp[] = [
    /\b(?:sk|gsk|xai|pplx|cfut|hf|nvapi|tvly)[-_][A-Za-z0-9_-]{16,}/g,   // OpenAI/Anthropic/OpenRouter/Groq/xAI/Perplexity/Cloudflare/HF/NVIDIA/Tavily
    /\bAIza[0-9A-Za-z_-]{30,}/g,                                          // Google
    /\bgh[pousr]_[A-Za-z0-9]{30,}/g,                                      // GitHub tokens
    /\b(?:thk_live|aig|vck|rqsty|nsk)[-_][A-Za-z0-9_-]{16,}/g,           // TokenHarbor, Vercel, Requesty, Nous (nsk-): the other prefixes of ENV_KEY_MAP (settings-ui.ts)
    /\bgithub_pat_[A-Za-z0-9_]{30,}/g,                                    // GitHub fine-grained PAT
    /\bxox[baprs]-[A-Za-z0-9-]{10,}/g,                                    // Slack
    /\bAKIA[0-9A-Z]{16}\b/g,                                              // AWS access key id
    /\bglpat-[A-Za-z0-9_-]{20,}/g,                                       // GitLab PAT
    /\bnpm_[A-Za-z0-9]{30,}/g,                                           // npm token
    /\bya29\.[A-Za-z0-9_-]{20,}/g,                                       // Google OAuth access token
    /\bxapp-[A-Za-z0-9-]{10,}/g,                                         // Slack app-level token
    /\bSG\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g,                    // SendGrid
    /\bdop_v1_[a-f0-9]{40,}/g,                                           // DigitalOcean
    /\bBSA[A-Za-z0-9_-]{20,}/g,                                           // Brave Search
    /\bwhsec_[A-Za-z0-9]{16,}/g,                                          // Stripe webhook signing secret
    /\bhooks\.slack\.com\/services\/[A-Za-z0-9\/]+/g,                     // Slack incoming webhook URL (the URL is the credential)
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,   // JWT (Kilo and others)
    /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,   // a PEM private key block of any type; one cut off before its END line goes to the end of the text
];
const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+\/=-]{16,}/gi;
const BASIC_RE = /\b(Authorization\\?["']?\s*:\s*\\?["']?Basic\s+)[A-Za-z0-9+\/=]{8,}/gi;   // only in a header (also as a JSON key, quoted or escaped in a stringified payload): "Basic" is also a word

/** Every form a known secret value can take in text: as given, bare token, URL-encoded. */
export function secretForms(value: unknown): string[] {
    const val = String(value ?? '').trim();
    const out = new Set<string>();
    for (const s of [val, val.replace(/^(Bearer|Basic|Token)\s+/i, '')]) {
        if (s.length < MIN_SECRET_LEN) continue;
        out.add(s);
        out.add(JSON.stringify(s).slice(1, -1));   // as it stands inside stringified JSON (a chat export)
        try { out.add(encodeURIComponent(s)); } catch { /* an unpaired surrogate has no URL form: the raw value is still redacted */ }
    }
    return [...out];
}

/** Redact known values (every form, longest first) and then anything shaped like a credential. */
export function redactText(text: string, knownValues: Iterable<unknown> = []): string {
    if (!text) return text;
    const forms = new Set<string>();
    for (const v of knownValues) for (const f of secretForms(v)) forms.add(f);
    let out = text;
    for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join(REDACTED);
    for (const re of SECRET_SHAPES) out = out.replace(re, REDACTED);
    return out.replace(BEARER_RE, (_m, g1) => g1 + REDACTED).replace(BASIC_RE, (_m, g1) => g1 + REDACTED);
}
