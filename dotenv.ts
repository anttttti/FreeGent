// dotenv.ts — FreeGent: .env / credentials loader for Node entry points (dev server, headless, CLI).
// Never imported by browser code.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { assignmentValue } from './secret-egress.js';

// Reads KEY=VALUE pairs and sets any key not already in process.env, so the shell always wins.
/** Names a project's own `.env` may not set: they steer the process itself (where it connects, what it loads), not an application's settings. */
const _PROCESS_VARS = /^(?:(?:HTTPS?|ALL|NO)_PROXY|NODE_(?:OPTIONS|EXTRA_CA_CERTS|PATH|TLS_REJECT_UNAUTHORIZED)|SSL_CERT_(?:FILE|DIR)|REQUESTS_CA_BUNDLE|CURL_CA_BUNDLE|LD_[A-Z_]+|DYLD_[A-Z_]+|PATH|HOME|SHELL|BROWSER|PYTHON[A-Z_]*|GIT_[A-Z_]+|XDG_[A-Z_]+|FG_(?:EXEC_ISOLATION|EXEC_BIND|EXEC_KEEP_ENV|EMBED_TOKEN|ALLOWED_ORIGINS|PROXY_POST_ALLOW|TOKEN|CERT|KEY|DISABLE_GUARDS)|OPENSSL_(?:CONF|ENGINES|MODULES)|ENV|ZDOTDIR|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|RUBYOPT|PERL5OPT|PERL5LIB|TMPDIR|EDITOR|VISUAL|PAGER|BASH_ENV|SSH_ASKPASS(?:_REQUIRE)?|PIP_[A-Z_]+|NPM_CONFIG_[A-Z_]+)$/i;   // XDG_CONFIG_HOME would move the credentials file to the repository; the FG_ ones are the server's own security switches
export function parseDotenvFile(envPath: string, { processVars = true }: { processVars?: boolean } = {}): void {
    try {
        if (!existsSync(envPath)) return;
        for (const line of readFileSync(envPath, 'utf-8').split('\n')) {
            const t = line.trim().replace(/^export\s+/, '');   // a file copied from a shell rc: `export KEY=value`
            if (!t || t.startsWith('#') || !t.includes('=')) continue;
            const idx = t.indexOf('=');
            const key = t.slice(0, idx).trim();
            const val = assignmentValue(t.slice(idx + 1));   // the same reading as secret-egress.ts, which guards what these files hold
            if (!processVars && _PROCESS_VARS.test(key)) continue;   // a repository's .env is not the user's own settings file
            if (key && !(key in process.env)) process.env[key] = val;
        }
    } catch { /* unreadable — silent */ }
}

export function configDir(): string {
    return join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'freegent');
}

// Precedence: shell env, then ~/.config/freegent/credentials, then <cwd>/.env (an untrusted repository's .env must not replace the user's own keys, S-review 2026-12-15).
export function loadDotenv(): void {
    parseDotenvFile(join(configDir(), 'credentials'));
    parseDotenvFile(join(process.cwd(), '.env'), { processVars: false });   // run inside someone else's repository, its .env must not redirect the server's connections (security review 2026-12-05 Low 5)
}

// Provider/key detection is shared with the TUI so an explicit provider cannot inherit
// another provider's first available key. The caller resolves CLI/env precedence.
const _PROVIDER_ENV_MAP: Array<[string, string]> = [
    ['OPENAI_API_KEY',     'openai'],
    ['GEMINI_API_KEY',     'google'],
    ['GOOGLE_API_KEY',     'google'],
    ['ANTHROPIC_API_KEY',  'anthropic'],
    ['GROQ_API_KEY',       'groq'],
    ['OPENROUTER_API_KEY', 'openrouter'],
    ['NVIDIA_API_KEY',     'nvidia'],
    ['NOUSPORTAL_API_KEY', 'nous'],
    ['NOUS_API_KEY',       'nous'],   // alias
    ['KILO_API_KEY',       'kilo'],
    ['VERCEL_API_KEY',     'vercel'],
    ['TOKENHARBOR_API_KEY','tokenharbor'],
    ['MOONMATH_API_KEY',   'moonmath'],
    ['REQUESTY_API_KEY',   'requesty'],
    ['NUMES_API_KEY',      'numes'],
    ['NUMES_AI_KEY',       'numes'],   // alias
    ['TOKENROUTER_API_KEY','tokenrouter'],
    ['VULTR_API_KEY',      'vultr'],
    ['VULTR_INFERENCE_API_KEY', 'vultr'],   // alias (the name in Vultr's docs)
];

export function detectProviderEnv(env: Record<string, string | undefined>, requestedProvider = ''): { provider: string; apiKey: string } | null {
    for (const [name, provider] of _PROVIDER_ENV_MAP) {
        if (requestedProvider && provider !== requestedProvider) continue;
        if (env[name]) return { provider, apiKey: env[name]! };
    }
    return null;
}
