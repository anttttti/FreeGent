// providers.ts — the one table of API-key providers: the environment names a key may come from, the settings slot it is stored in, the hosts a server-held key
// may be sent to, and the Worker's name for it. dev-api.ts (KEY_MAP, KEY_HOSTS), settings-ui.ts (the .env paste box) and the tests read it; cf-worker/worker.js cannot import
// app code, so tests/providers-drift.test.ts holds the Worker's tables to this one. Before this, ten files kept their own copy and drifted (2026-12-15 deep review §1.4).
// Pure data, no imports.

export interface ProviderKey {
    /** The settings (localStorage) key. */
    settingsKey: string;
    /** Environment variable names, the first one canonical; the first one found wins. */
    env: string[];
    /** Exact hosts a server-held key may be sent to (no subdomains: a key must not reach a user-content subdomain of a provider's domain). */
    hosts: string[];
    /** The Worker's secret name for it, when the Worker holds one. */
    workerSecret?: string;
    /** The Worker hosts that key is injected for (a Worker allows more hosts than it holds keys for). */
    workerHosts?: string[];
    /** Settings → Credentials: the input id, the label and the prefixes that identify a bare pasted key. Absent: no input of its own. */
    input?: string;
    label?: string;
    prefixes?: string[];
}

export const PROVIDER_KEYS: readonly ProviderKey[] = [
    { settingsKey: 'fg_gemini_key',        env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],             hosts: ['generativelanguage.googleapis.com'], workerSecret: 'GEMINI_API_KEY',      workerHosts: ['generativelanguage.googleapis.com'], input: 'gemini-key',        label: 'Gemini',         prefixes: ['AIza'] },
    { settingsKey: 'fg_groq_key',          env: ['GROQ_API_KEY'],                                 hosts: ['api.groq.com'],                      workerSecret: 'GROQ_API_KEY',        workerHosts: ['api.groq.com'],                      input: 'groq-key',          label: 'Groq',           prefixes: ['gsk_'] },
    { settingsKey: 'fg_nvidia_key',        env: ['NVIDIA_API_KEY'],                               hosts: ['integrate.api.nvidia.com'],          workerSecret: 'NVIDIA_API_KEY',      workerHosts: ['integrate.api.nvidia.com'],          input: 'nvidia-key',        label: 'NVIDIA',         prefixes: ['nvapi-'] },
    { settingsKey: 'fg_openrouter_key',    env: ['OPENROUTER_API_KEY'],                           hosts: ['openrouter.ai', 'api.openrouter.ai'], workerSecret: 'OPENROUTER_API_KEY', workerHosts: ['openrouter.ai', 'api.openrouter.ai'], input: 'openrouter-key',    label: 'OpenRouter',     prefixes: ['sk-or-'] },
    { settingsKey: 'fg_tokenharbor_key',   env: ['TOKENHARBOR_API_KEY'],                          hosts: ['tokenharbor.ai', 'api.tokenharbor.ai'], workerSecret: 'TOKENHARBOR_API_KEY', workerHosts: ['tokenharbor.ai', 'api.tokenharbor.ai'], input: 'tokenharbor-key', label: 'TokenHarbor',    prefixes: ['thk_'] },
    { settingsKey: 'fg_kilo_key',          env: ['KILO_API_KEY'],                                 hosts: ['api.kilo.ai'],                       workerSecret: 'KILO_API_KEY',        workerHosts: ['api.kilo.ai'],                       input: 'kilo-key',          label: 'Kilo',           prefixes: ['sk-kilo-'] },
    { settingsKey: 'fg_vercel_key',        env: ['VERCEL_API_KEY'],                               hosts: ['ai-gateway.vercel.sh'],              workerSecret: 'VERCEL_API_KEY',      workerHosts: ['ai-gateway.vercel.sh'],              input: 'vercel-key',        label: 'Vercel',         prefixes: ['aig_'] },
    { settingsKey: 'fg_moonmath_key',      env: ['MOONMATH_API_KEY'],                             hosts: ['zro.moonmath.ai'],                   workerSecret: 'MOONMATH_API_KEY',    workerHosts: ['zro.moonmath.ai'],                   input: 'moonmath-key',      label: 'MoonMath',       prefixes: [] },   // sk- is not provider-specific
    { settingsKey: 'fg_requesty_key',      env: ['REQUESTY_API_KEY'],                             hosts: ['router.requesty.ai'],                workerSecret: 'REQUESTY_API_KEY',    workerHosts: ['router.requesty.ai'],                input: 'requesty-key',      label: 'Requesty',       prefixes: ['rqsty-'] },
    { settingsKey: 'fg_numes_key',         env: ['NUMES_API_KEY', 'NUMES_AI_KEY'],                hosts: ['api.numes.ai'],                      workerSecret: 'NUMES_API_KEY',       workerHosts: ['api.numes.ai'],                      input: 'numes-key',         label: 'Numes',          prefixes: [] },
    { settingsKey: 'fg_tokenrouter_key',   env: ['TOKENROUTER_API_KEY'],                         hosts: ['api.tokenrouter.com'],               workerSecret: 'TOKENROUTER_API_KEY', workerHosts: ['api.tokenrouter.com'],              input: 'tokenrouter-key',   label: 'TokenRouter',    prefixes: [] },
    { settingsKey: 'fg_vultr_key',         env: ['VULTR_API_KEY', 'VULTR_INFERENCE_API_KEY'],     hosts: ['api.vultrinference.com'],            workerSecret: 'VULTR_API_KEY',       workerHosts: ['api.vultrinference.com'],            input: 'vultr-key',         label: 'Vultr',          prefixes: [] },   // the second name is the one in Vultr's own docs
    { settingsKey: 'fg_nous_key',          env: ['NOUSPORTAL_API_KEY', 'NOUS_API_KEY'],           hosts: ['inference-api.nousresearch.com'],    workerSecret: 'NOUS_API_KEY',        workerHosts: ['inference-api.nousresearch.com'],    input: 'nous-key',          label: 'Nous Portal',    prefixes: ['sk-nous-', 'nsk-'] },
    { settingsKey: 'fg_openai_key',        env: ['OPENAI_API_KEY'],                               hosts: ['api.openai.com'] },
    { settingsKey: 'fg_tavily_key',        env: ['TAVILY_API_KEY'],                               hosts: ['api.tavily.com'],                    workerSecret: 'TAVILY_API_KEY',      workerHosts: ['api.tavily.com'],                    input: 'tavily-key',        label: 'Tavily',         prefixes: ['tvly-'] },
    { settingsKey: 'fg_hf_key',            env: ['HF_API_KEY', 'HUGGINGFACE_API_KEY'],            hosts: ['router.huggingface.co'],                                                                                                  input: 'hf-key',            label: 'HuggingFace',    prefixes: ['hf_'] },
    { settingsKey: 'fg_brave_key',         env: ['BRAVE_API_KEY'],                                hosts: ['api.search.brave.com'],              workerSecret: 'BRAVE_API_KEY',       workerHosts: ['api.search.brave.com'],              input: 'brave-key',         label: 'Brave',          prefixes: ['BSA'] },
    { settingsKey: 'fg_github_token',      env: ['GITHUB_TOKEN'],                                 hosts: ['api.github.com'],                    workerSecret: 'GITHUB_TOKEN',        workerHosts: ['api.github.com'],                    input: 'github-token',      label: 'GitHub',         prefixes: ['ghp_', 'github_pat_'] },
    { settingsKey: 'fg_stackexchange_key', env: ['STACKEXCHANGE_API_KEY'],                        hosts: ['api.stackexchange.com'],                                                                                                  input: 'stackexchange-key', label: 'Stack Exchange', prefixes: [] },
];

/** Environment variable → settings key, first variable found wins per key (dev-api's KEY_MAP). */
export const providerKeyMap = (): Array<[string, string]> => PROVIDER_KEYS.flatMap(p => p.env.map(e => [e, p.settingsKey] as [string, string]));
/** Settings key → the hosts a server key may be sent to. */
export const providerKeyHosts = (): Record<string, string[]> => Object.fromEntries(PROVIDER_KEYS.map(p => [p.settingsKey, p.hosts]));
/** The .env paste box's table: variable name → slot, input, label, prefixes (only keys that have an input). */
export const providerEnvInputs = (): Record<string, { ls: string; input: string; label: string; prefixes: string[] }> =>
    Object.fromEntries(PROVIDER_KEYS.filter(p => p.input).flatMap(p => p.env.map(e => [e, { ls: p.settingsKey, input: p.input!, label: p.label ?? p.settingsKey, prefixes: p.prefixes ?? [] }])));
