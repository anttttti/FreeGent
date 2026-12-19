// secret-env.ts — FreeGent: strip credentials from environments handed to agent-run commands.
//
// The dev server and the headless runner load API keys into process.env. Commands the agent runs
// (execute_code on the host) inherit the environment, so without this a single `env` prints every
// key. Imported by dev-api.ts and native-exec.ts; no Node or DOM dependencies.
//
// This removes keys from the environment only. A command running on the host as the user can
// still read files the user can read, including ~/.config/freegent/credentials — host execution
// needs approval (see getToolApproval in config.ts) or real isolation (a container).

// Matches whole underscore-separated segments, case-insensitively: GEMINI_API_KEY, GITHUB_TOKEN,
// CLOUDFLARE_API_TOKEN, AWS_ACCESS_KEY_ID, DB_PASSWORD — but not TOKENIZERS_PARALLELISM.
const _SECRET_NAME_RE = /(^|_)(API_?KEY|KEY|TOKEN|SECRET|WEBHOOKS?|HOOK_URL|PASSWORD|PASSWD|CREDENTIALS?|SERVICE_ACCOUNT(?:_JSON|_KEY|_FILE|_CREDENTIALS?)?|CONNECTION_STRING|CONN_STR)(_|$)/i;

// Names with no separator, or a segment of their own: the standard database password variables (PGPASSWORD, MYSQL_PWD; set so a password stays off
// the command line), the cloud SDKs' secrets, and *_PWD / *_PASS / *_PASSPHRASE. A bare PWD is the working directory every shell exports, not a secret
// (hermes C4). A name that ends in PASSWORD / PASSWD / SECRET / TOKEN without a separator (DBPASSWORD, GITHUBTOKEN, SLACKSECRET) is one too (exploration X09);
// KEY is not in that list: HOTKEY and MONKEY are not credentials.
const _SECRET_EXTRA_RE = /^(PGPASSWORD|PGPASSFILE|PGSSLKEY|MYSQL_PWD|REDISCLI_AUTH|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AZURE_CLIENT_SECRET|GOOGLE_APPLICATION_CREDENTIALS|NPM_CONFIG__AUTH|SSH_AUTH_SOCK|GPG_AGENT_INFO|HTTP_AUTHORIZATION|PROXY_AUTHORIZATION|AUTHORIZATION|COOKIE|HTTP_COOKIE|JWT|BEARER)$|(^|_)(PWD|PASS|PASSPHRASE|PRIVATE_?KEY|AUTH_?TOKEN|AUTH|AUTH_CONFIG|PAT)$|(PASSWORD|PASSWD|SECRET|TOKEN|COOKIE)$/i;
function isSecretEnvName(name: string): boolean {
    if (name.toUpperCase() === 'PWD' || name.toUpperCase() === 'OLDPWD') return false;
    return _SECRET_NAME_RE.test(name) || _SECRET_EXTRA_RE.test(name);
}

// FG_EXEC_KEEP_ENV=HF_TOKEN,GH_TOKEN passes the named variables through anyway, for tasks that
// genuinely need one (and whose runs you trust with it).
// Credentials whose name holds no secret word (codex R143/R144): DOCKER_AUTH_CONFIG (registry auth as JSON) is caught by the AUTH_CONFIG segment
// above; Bundler's host-specific variables (BUNDLE_GEMS__EXAMPLE__COM="user:password", the host's dots written as "__") by their shape here.
// Bundler's other double-underscore settings (BUNDLE_BUILD__NOKOGIRI="--use-system-libraries") hold no "user:secret" and are kept.
function isBundlerCredential(name: string, value: string): boolean {
    if (/^BUNDLE_(?:BUILD|LOCAL)__/i.test(name)) return false;   // build flags and local-path overrides: a value with a colon there is a path list, not a login (fbec64e#6)
    return /^BUNDLE_[A-Z0-9_]*[A-Z0-9]__[A-Z0-9]/i.test(name) && /^[^\s:]+:\S+$/.test(value);
}

// A value that carries a password in a URL: scheme://user:password@host (DATABASE_URL, REDIS_URL,
// a DSN). The name says nothing, so these passed the name filter with their passwords.
// The user name may be empty (redis://:password@host).
// user:password@host, and a long token alone in the user slot (a Sentry DSN, redis://<token>@host); a short user name (git@github.com) is not one.
const _URL_CREDENTIAL_RE = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/:@]*:[^\s/@]+|[A-Za-z0-9_.~%-]{20,})@/i;
// A value that holds a secret whatever its name: a PEM private key (a service-account JSON), or an Azure-style connection string with its key.
const _INLINE_SECRET_RE = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:AccountKey|SharedAccessKey|SharedAccessSignature)=[^;\s]{8,}|hooks\.slack\.com\/services\/\w+\/\w+\/\w+|discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+|\bhttps?:\/\/[^\s?]*\?(?:[^\s&]*&)*(?:api_?key|access_?token|client_secret|token|secret|sig|signature)=[^&\s]{8,}/i;   // a webhook URL is a bearer credential; so is a secret in a URL's query string (R111-1)
export function hasUrlCredential(value: string): boolean {
    return _URL_CREDENTIAL_RE.test(value) || _INLINE_SECRET_RE.test(value);
}

export function scrubEnv(env: Record<string, string | undefined>): Record<string, string> {
    const keep = new Set((env.FG_EXEC_KEEP_ENV ?? '').split(',').map(s => s.trim()).filter(Boolean));
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
        if (v === undefined || ((isSecretEnvName(k) || hasUrlCredential(v) || isBundlerCredential(k, v)) && !keep.has(k))) continue;
        out[k] = v;
    }
    return out;
}
