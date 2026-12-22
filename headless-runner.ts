// headless-runner.js — runs the FreeGent agent loop in Node.js without a browser.
//
// Import order matters: bootstrap-jsdom.js MUST be the first import in the parent
// entry point (fg-run.js) so globalThis.window = dom.window is set before any ES
// module body runs. The ES module imports below then set properties on dom.window,
// which the classic scripts (loaded via dom.window.eval) see as globals.
//
// Never imported by browser code — Node.js only.

import { _stripTerminal } from './turn-terminal.js';   // the pure part: turn-protocol.js imports the model layer, which needs the window this file's next import makes
import { dom, virtualConsole } from './bootstrap-jsdom.js';
import { credentialFreeSettings } from './profile-keys.js';
import { expandCount } from './panel-defs.js';
import { KEYS, isChatDataKey } from './storage-keys.js';
import { newVerification, noteStep, verdict } from './verification.js';
import { checkChangedFiles, type ChangedFile } from './finish-summary.js';
import { appendLedger } from './request-ledger.js';
import { readFileSync, writeFileSync, existsSync, statSync, renameSync, unlinkSync, readdirSync } from 'node:fs';
import { logAppend, defaultLogPath } from './safe-log.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { loadDotenv } from './dotenv.js';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { NodeSqliteAdapter } from './node-sqlite-adapter.js';

// ── ES modules (same set as tests/setup.js) ──────────────────────────────────
// These run their module body, setting window.X properties via Object.assign(window,{}).
// Each property also lands on globalThis.window = dom.window, so the classic scripts
// (evaluated in dom.window context below) can access them as free variables.
import { createSession, setCurrentUserIntent } from './state.js';
import { getDefaultMainModelList, getMainModelList } from './config.js';
import './models/model-caps.js';
import './ast.js';
import './history-util.js';
import './fetch-blacklist.js';
import { runtime } from './runtime.js';
import { parseFetchAllow, setFetchAllow, checkFetchAllowed } from './fetch-allow.js';
import { parseWriteAllow, setWriteAllow } from './write-allow.js';
import { createNativeExec } from './native-exec.js';
import './search-providers.js';
import './skill-guidance.js';
import './turn-context.js';
import './step-validator.js';
import './nudge-emitter.js';
import './payload-builder.js';
import './detectors.js';
import './tool-call-repair.js';
import './history.js';
import './models/model-router.js';
import './stream-decode.js';
import './retry.js';
import './turn-protocol.js';
import './system-prompt.js';
import './tool-schemas.js';
import './mcp.js';
import './browser-tools.js';
import './deep-research.js';
import './post-turn.js';
import './llm-shared.js';
import './tools.js';
import './chat-render.js';
import { setDirectorHeadlessTools } from './workers.js';
import './workspace.js';
import './qa.js';
// Former classic scripts — now ES modules imported like the rest. Their window bridges
// run through the bootstrap windowProxy, so their exports land on BOTH dom.window and
// globalThis. The old dom.window.eval() loading left their functions invisible to module
// free-variable reads: run_workers was silently broken headless since the R1 refactor
// ("_updateBlankSteps is not defined") because workers.js could not see llm-loops' helpers.
import './chat-state.js';
import './session-store.js';
import { setConvoLogWriter, convoLogTurn, setMetricsWriter, redactSecrets, storedSecretValues } from './convo-log.js';
import { envConfigEdits } from './llm-loops.js';
import './chat-attachments.js';
import './agent-core.js';
import './skills.js'; // populates BUILTIN_RULES/BUILTIN_SKILLS; loadSkills() called in run()

import { NodeFsAdapter, DockerFsAdapter } from './node-fs-adapter.js';
import { setReplyChannelHint } from './reply-channel.js';
import { registry, initPersistence } from './session-registry.js';
import { NULL_TASK_HANDLE } from './render-adapter.js';
import { directorLoop } from './loop-director.js';
import { runAgentTurn } from './agent-core.js';

const __dir  = dirname(fileURLToPath(import.meta.url));
const _ls    = dom.window.localStorage; // shorthand used throughout
// Signal to model-router._customEndpoint that we're running headless (no CORS proxy server).
dom.window._fgHeadless = true;

// Stub UI functions that agent-core.js or skills.js may call but don't matter headlessly.
const _noop = () => {};
for (const fn of ['showSettings', 'renderModelCatalogTable',
                   'refreshTasks', 'notifyLocalFileChanged', 'scheduleArtifactRefresh',
                   'maybeRunInitAgent', 'openArtifactTab',
                   'renderSkillsChecklist', 'addVoiceButtons']) {
    // Assign through globalThis (not dom.window directly) so ES-module code that
    // resolves these as bare free variables (via the windowProxy mirror) sees the stub too —
    // writing straight to dom.window bypasses the proxy's mirroring set trap.
    (globalThis as any)[fn] = _noop;
    dom.window[fn] = _noop;
}

function _makeCapturingPlaceholder(onFinalize: any) {
    return {
        div:             dom.window.document.createElement('div'),
        addThinkingTask: ()       => NULL_TASK_HANDLE,
        addToolStep:     (labels: any) => (Array.isArray(labels) ? labels : [labels]).map(() => NULL_TASK_HANDLE),
        addCompactStep:  ()       => NULL_TASK_HANDLE,
        addSystemStep:   _noop,
        finalize:        (text: any)   => onFinalize(text ?? ''),
    };
}

// ── Provider / model configuration ───────────────────────────────────────────
// Config getters read from localStorage (not DOM inputs), so we write there.

const _KEY_MAP = {
    google:       'fg_gemini_key',
    groq:         'fg_groq_key',
    nvidia:       'fg_nvidia_key',
    openrouter:   'fg_openrouter_key',
    tokenharbor:  'fg_tokenharbor_key',
    nous:         'fg_nous_key',
    kilo:         'fg_kilo_key',
    vercel:       'fg_vercel_key',
    moonmath:     'fg_moonmath_key',
    requesty:     'fg_requesty_key',
    numes:        'fg_numes_key',
    tokenrouter:  'fg_tokenrouter_key',
    vultr:        'fg_vultr_key',
};

// All known env-var → localStorage-key mappings, applied at startup so
// multi-provider model lists work without specifying a single --provider.
const _ENV_KEY_MAP: Record<string, string> = {
    GEMINI_API_KEY:        'fg_gemini_key',
    GOOGLE_API_KEY:        'fg_gemini_key',
    OPENAI_API_KEY:        'fg_openai_key',
    ANTHROPIC_API_KEY:     'fg_openai_key',  // Anthropic uses openai-compat endpoint
    GROQ_API_KEY:          'fg_groq_key',
    NVIDIA_API_KEY:        'fg_nvidia_key',
    OPENROUTER_API_KEY:    'fg_openrouter_key',
    TOKENHARBOR_API_KEY:   'fg_tokenharbor_key',
    KILO_API_KEY:          'fg_kilo_key',
    VERCEL_API_KEY:        'fg_vercel_key',
    MOONMATH_API_KEY:      'fg_moonmath_key',
    REQUESTY_API_KEY:      'fg_requesty_key',
    NUMES_API_KEY:         'fg_numes_key',
    NUMES_AI_KEY:          'fg_numes_key',
    TOKENROUTER_API_KEY:   'fg_tokenrouter_key',
    VULTR_API_KEY:         'fg_vultr_key',
    VULTR_INFERENCE_API_KEY: 'fg_vultr_key',
    NOUSPORTAL_API_KEY:  'fg_nous_key',
    NOUS_API_KEY:        'fg_nous_key',  // alias
    TAVILY_API_KEY:        'fg_tavily_key',
    HF_API_KEY:            'fg_hf_key',
    BRAVE_API_KEY:         'fg_brave_key',
    STACKEXCHANGE_API_KEY: 'fg_stackexchange_key',
};

function _configureHeadless(provider: any, model: any, apiKey: any, apiUrl: any, contextWindow: any, compactionLimit: any, temperature: any, thinkingLevel: any, preserveThinking: any, retryMode: any, retryFixedMs: any) {
    // QA lifecycle gates default OFF headless. In the browser they default ON, but each
    // gate run costs 3 callMainModelText() calls plus 2 execute_code shell-outs and can
    // BLOCK the transition (qa.ts transitionTask) — silently changing agent behaviour and
    // cost in benchmark runs that only touch update_task_status incidentally.
    // loadProfile() has already run by this point, so an explicit fg_qa_enabled in
    // fg-current-profile.json wins; this only fills in the default when nothing set it.
    if (!_ls.getItem('fg_qa_enabled')) _ls.setItem('fg_qa_enabled', 'false');

    // Apply all known env-var API keys so multi-provider model lists work.
    // A single --api-key / FREEGENT_API_KEY flag still overrides the detected provider's slot below.
    for (const [envVar, lsKey] of Object.entries(_ENV_KEY_MAP)) {
        const v = process.env[envVar];
        // Don't overwrite a key that was already set (e.g. from the loaded profile)
        if (v && !_ls.getItem(lsKey)) _ls.setItem(lsKey, v);
    }

    if (provider === 'zro') provider = 'moonmath';   // Zro was renamed MoonMath: the old name keeps its key slot and its endpoint (ea43c80#4)
    // A provider that was removed is refused before its key is written: it fell to the generic slot, and the next request could send it to another endpoint (4a71646#3).
    if (String(provider) === 'apinex') throw new Error(`the provider "${provider}" is no longer supported; choose another provider`);
    // Explicit --api-key or FREEGENT_API_KEY always wins for the selected provider
    const keyName = (_KEY_MAP as Record<string, string>)[provider] || 'fg_openai_key';
    if (apiKey) _ls.setItem(keyName, apiKey);

    // Endpoint URL (openai-compatible providers)
    if (apiUrl) _ls.setItem('fg_openai_url', apiUrl);

    // Context window: compaction handles headroom, input and output share the full window.
    // The runtime loop already clamps max_tokens to (contextWindow - estimatedInput - 512) per-turn.
    if (contextWindow > 0) {
        _ls.setItem('fg_openai_context', String(contextWindow));
    }
    // Compaction limit: compact history before hitting the context wall.
    // Cap the limit so the compact call itself has room for a quality summary.
    // At compaction time: input ≈ (history + sysPrompt + compactInstruction) * 1.1 estimation buffer.
    // We want at least MIN_SUMMARY tokens of output headroom.
    // Safe limit = (contextWindow - MIN_SUMMARY - 512) / 1.1 - SYS_OVERHEAD
    // where SYS_OVERHEAD ≈ 6500 (system prompt ~6k + compact instruction ~300 + margin).
    if (compactionLimit < 0) _ls.setItem('fg_agent_proactive_compact', 'false');   // --compaction-limit 0
    if (compactionLimit > 0) {
        const MIN_SUMMARY  = 4000;
        const SYS_OVERHEAD = 6500;
        const safeLimit = contextWindow > 0
            ? Math.max(4000, Math.min(compactionLimit,
                Math.floor((contextWindow - MIN_SUMMARY - 512) / 1.1) - SYS_OVERHEAD))
            : compactionLimit;
        _ls.setItem('fg_agent_compact_tokens',    String(safeLimit));
        _ls.setItem('fg_agent_proactive_compact', 'true');
    }
    if (temperature != null)     _ls.setItem('fg_temperature',       String(temperature));
    if (thinkingLevel)           _ls.setItem('fg_thinking_level',    thinkingLevel);
    if (preserveThinking != null) _ls.setItem('fg_preserve_thinking', preserveThinking ? 'true' : 'false');
    if (retryMode)               _ls.setItem('fg_retry_mode',        retryMode);
    if (retryFixedMs > 0)    _ls.setItem('fg_retry_fixed_ms', String(retryFixedMs));
    else if (retryMode === 'fixed') _ls.setItem('fg_retry_fixed_ms', '120000');   // the documented default, not a profile's leftover (codex R1178)

    if (!model) return; // no model override — leave existing config

    // Ensure the model spec passes getAllModels() validation by registering it
    // as a custom model if it isn't already in the built-in catalog.
    const spec   = `${provider}|${model}`;
    let   custom = [];
    try   { custom = JSON.parse(_ls.getItem('fg_custom_models') || '[]'); } catch {}
    if (!custom.find((m: any) => `${m.provider}|${m.model}` === spec) && !dom.window.getAllModels().some((m: any) => `${m.provider}|${m.model}` === spec)) {   // a catalog model needs no entry, and is not dropped from the ranking at exit
        custom.push({ provider, model, label: model, released: '', contextK: 128,
                      params: 0, media: ['text'], tools: true, thinking: false, note: 'headless' });
        _ls.setItem('fg_custom_models', JSON.stringify(custom));
        if (dom.window._fgTui) {   // the terminal UI saves its settings on exit: a model named on the command line is for this run, not a standing entry
            _runOnlySpecs.add(spec);
            _rankingUnstored ||= _ls.getItem(KEYS.MAIN_MODELS) === null;
        }
    }
    // In the TUI, a startup model takes first place just like /model does. A scripted
    // run with an explicit model still uses that model alone.
    const ranking = dom.window._fgTui ? getMainModelList() : [];
    _ls.setItem(KEYS.MAIN_MODELS, JSON.stringify([spec, ...ranking.filter(item => item !== spec)]));
}

// ── Profile file (fg-current-profile.json in repo root) ──────────────────────
// Shares the same JSON format as the browser's profileDownload():
//   { name, version, savedAt, settings: { fg_*: value, ... } }
// API keys are never written (blocklist below).
export const PROFILE_PATH = join(__dir, 'fg-current-profile.json');
// The compaction threshold the endpoint probe chose, as opposed to one the user or a profile set: never written to the profile, so a
// later run against a different model works it out again.
let _autoCompactTokens: string | null = null;
// Models this run registered from --model / --llm (terminal UI only): left out of the saved profile, as --detect-local's model is.
const _runOnlySpecs = new Set<string>();
let _rankingUnstored = false;

function loadProfile(): void {
    try {
        const raw      = readFileSync(PROFILE_PATH, 'utf8');
        const profile  = JSON.parse(raw);
        const settings = profile.settings ?? profile;
        for (const [k, v] of Object.entries(settings)) {
            if (isChatDataKey(k)) continue;   // an older profile carries every chat's history (5 MB of it filled the storage quota: the run then died on its first write)
            if (typeof v === 'string')              _ls.setItem(k, v);
            else if (v !== null && v !== undefined) _ls.setItem(k, JSON.stringify(v));
        }
        // PRIMARY_MODELS is the profile key; the runtime reads MAIN_MODELS
        const primaryModels = _ls.getItem(KEYS.PRIMARY_MODELS);
        const runtimeModels = _ls.getItem(KEYS.MAIN_MODELS);
        if (primaryModels && !runtimeModels)
            _ls.setItem(KEYS.MAIN_MODELS, primaryModels);
        // Older TUI launches with --model saved a singleton runtime ranking on exit.
        // Keep that model first and recover the profile ranking or the defaults behind it.
        if (dom.window._fgTui && runtimeModels) {
            const saved = JSON.parse(runtimeModels);
            const spec = Array.isArray(saved) && saved.length === 1 ? saved[0] : null;
            if (spec && dom.window.getCustomModels().some((entry: any) =>
                entry?.note === 'headless' && spec === `${entry.provider}|${entry.model}`) && getMainModelList().includes(spec)) {
                const profileRanking = JSON.parse(primaryModels || 'null');
                const ranking = Array.isArray(profileRanking) ? profileRanking : getDefaultMainModelList();
                _ls.setItem(KEYS.MAIN_MODELS, JSON.stringify([spec, ...ranking.filter(item => item !== spec)]));
            }
        }
    } catch (e: any) { if (e?.code !== 'ENOENT') console.error(`[profile] ${PROFILE_PATH} could not be read (${String(e?.message ?? e).slice(0, 120)}); this run uses the defaults.`); }   // no file is normal; a truncated one is not
}

export function saveProfile(): void {
    const all: Record<string, string> = {};
    for (let i = 0; i < _ls.length; i++) {
        const k = _ls.key(i)!;
        if (!k.startsWith('fg_') || isChatDataKey(k)) continue;   // a profile is settings; the chats are in the session store (resumeSession)
        if (k === 'fg_agent_compact_tokens' && _autoCompactTokens !== null && _ls.getItem(k) === _autoCompactTokens) continue;
        all[k] = _ls.getItem(k)!;
    }
    for (const spec of _runOnlySpecs) {
        for (const k of [KEYS.CUSTOM_MODELS, KEYS.MAIN_MODELS, KEYS.PRIMARY_MODELS]) {
            if (!(k in all)) continue;
            try {
                const list = JSON.parse(all[k]);
                if (Array.isArray(list)) all[k] = JSON.stringify(list.filter((x: any) => (typeof x === 'string' ? x : `${x?.provider}|${x?.model}`) !== spec));
            } catch {}
        }
    }
    // A ranking the profile never stored stays unstored while it is still the default, so later changes of the defaults reach it.
    if (_rankingUnstored && all[KEYS.MAIN_MODELS] === JSON.stringify(getDefaultMainModelList())) delete all[KEYS.MAIN_MODELS];
    // The same sanitizer as the WebUI's profiles: no credential keys, no MCP auth headers, no custom-model keys, no URL with a password in it.
    const settings = credentialFreeSettings(all);
    // Written beside the profile and renamed over it: a write that fails half way (a full disk) used to leave the old profile truncated, and the next run read
    // the damaged file as empty (codex M08). Owner-only: the file sits in the module directory, where the umask would make it group-readable (codex R1074).
    const tmp = `${PROFILE_PATH}.${process.pid}.tmp`;
    // A run killed between the write and the rename leaves its temp file behind under its own pid: those of runs that are gone are removed here.
    try {
        for (const n of readdirSync(dirname(PROFILE_PATH))) {
            const m = /^fg-current-profile\.json\.(\d+)\.tmp$/.exec(n);
            if (!m || Number(m[1]) === process.pid) continue;
            let alive = true; try { process.kill(Number(m[1]), 0); } catch (e: any) { alive = e?.code === 'EPERM'; }
            if (!alive) { try { unlinkSync(join(dirname(PROFILE_PATH), n)); } catch {} }
        }
    } catch {}
    try {
        writeFileSync(tmp,
            JSON.stringify({ name: 'current', version: 1, savedAt: new Date().toISOString(), settings }, null, 2), { mode: 0o600 });
        renameSync(tmp, PROFILE_PATH);
    } catch { try { unlinkSync(tmp); } catch { /* none written */ } /* read-only fs or permissions — the old profile stays */ }
}

// ── Logging ───────────────────────────────────────────────────────────────────
// Installed once per process when the first run() / setup() call has a logFile.
let _runsInProcess = 0;
let _loggingInstalled = false;
let _sessionAdapter: NodeSqliteAdapter | null = null;
let _workspacePrefix = '';   // 16-char hex prefix for the active workspace

// ── Shared opts parsing ───────────────────────────────────────────────────────
// An option the CLI did not get arrives as '' or 0, which must fall through to the environment like undefined (a `??` kept the empty default over FREEGENT_WRITE_ALLOW, R1090/R1117).
function _parseOpts(opts: any) {
    const e = process.env;
    return {
        workspaceRoot   : opts.workspaceRoot   ?? (e.WORKSPACE_ROOT || process.cwd()),
        provider        : opts.provider        ?? (e.FREEGENT_PROVIDER || 'openai'),
        model           : opts.model           ?? (e.FREEGENT_MODEL    || ''),
        apiKey          : opts.apiKey          ?? (e.FREEGENT_API_KEY  || ''),
        apiUrl          : opts.apiUrl          ?? (e.FREEGENT_API_URL  || ''),
        timeoutMs       : opts.timeoutMs       ?? (parseInt(e.FREEGENT_TIMEOUT_MS ?? '') || 30 * 60 * 1000),
        // null is an explicit "no log" (--no-log); only undefined falls back to the environment and the default.
        logFile         : opts.logFile === null ? null : (opts.logFile ?? e.FREEGENT_LOG_FILE ?? defaultLogPath('fg-agent.log')),
        sidecarDir      : opts.sidecarDir      || e.FREEGENT_SIDECAR_DIR || '',
        contextWindow   : opts.contextWindow   || (parseInt(expandCount(e.FREEGENT_CONTEXT_WINDOW  ?? ''), 10) || 0),
        compactionLimit : opts.compactionLimit || (/^\s*0+$/.test(e.FREEGENT_COMPACTION_LIMIT ?? '') ? -1 : (parseInt(expandCount(e.FREEGENT_COMPACTION_LIMIT ?? ''), 10) || 0)),   // 0 = only at the model's hard limit, as the flag
        disabledTools   : opts.disabledTools   || e.FREEGENT_DISABLED_TOOLS || '',
        mainRole        : opts.mainRole        || e.FREEGENT_MAIN_ROLE || '',
        workflowMode    : opts.workflowMode    ?? e.FREEGENT_WORKFLOW_MODE === '1',
        resumeSessionId : opts.resumeSessionId ?? '',
        sessionDbPath   : opts.sessionDbPath   ?? e.FREEGENT_SESSION_DB ?? join(homedir(), '.freegent', 'sessions.db'),
        temperature     : opts.temperature     ?? (e.FREEGENT_TEMPERATURE != null ? parseFloat(e.FREEGENT_TEMPERATURE) : null),
        thinkingLevel   : opts.thinkingLevel   || e.FREEGENT_THINKING_LEVEL || '',
        preserveThinking: opts.preserveThinking ?? (e.FREEGENT_PRESERVE_THINKING != null ? e.FREEGENT_PRESERVE_THINKING !== '0' : null),
        retryMode       : opts.retryMode       || e.FREEGENT_RETRY_MODE || '',
        retryFixedMs    : opts.retryFixedMs    || (parseInt(e.FREEGENT_RETRY_FIXED_MS ?? '') || 0),
        maxRounds: opts.maxRounds || (parseInt(e.FREEGENT_MAX_ROUNDS ?? '') || 0),
        harness:   opts.harness   ?? e.FREEGENT_HARNESS ?? 'freegent',
        fetchAllow:      opts.fetchAllow      || e.FREEGENT_FETCH_ALLOW || '',
        writeAllow:      opts.writeAllow      || e.FREEGENT_WRITE_ALLOW || '',
        enableTools:     opts.enableTools     || e.FREEGENT_ENABLE_TOOLS || '',
        browserUrl: opts.browserUrl ?? '',
        replyChannelHint: opts.replyChannelHint || e.FREEGENT_REPLY_CHANNEL_HINT || '',
        mcpServers: opts.mcpServers ?? null,
    };
}

// ── Public API ────────────────────────────────────────────────────────────────

/** Resolve the initial model without starting an agent or writing session logs. */
export function getHeadlessPrimaryModel(opts: Record<string, any> = {}): string | null {
    loadDotenv();
    loadProfile();
    const { provider, model, apiKey, apiUrl, contextWindow, compactionLimit,
        temperature, thinkingLevel, preserveThinking, retryMode, retryFixedMs } = _parseOpts(opts);
    _configureHeadless(provider, model, apiKey, apiUrl, contextWindow, compactionLimit,
        temperature, thinkingLevel, preserveThinking, retryMode, retryFixedMs);
    const ep = dom.window.firstFreeEndpoint();
    return ep ? `${ep.provider}|${ep.model}` : null;
}

/** The file writers a headless run turns on by itself, less the disabled ones. A caller who disabled both write_file and replace_in_file asked for no
 *  file edits: adding apply_patch then handed a worker the writer they had not thought to name (s6-readonly-mode). */
export function headlessWriteTools(disabled: readonly string[]): string[] {
    const named = ['write_file', 'replace_in_file'].filter(t => !disabled.includes(t));
    return named.length && !disabled.includes('apply_patch') ? [...named, 'apply_patch'] : named;
}

/**
 * Bootstrap the agent environment (workspace, config, skills) without running a task.
 * Idempotent — safe to call multiple times; only executes on the first call.
 * Used by fg-tui.tsx to prepare for an interactive session before the first user message.
 */
let _setupP: Promise<void> | null = null;
let _setupScope: Record<string, any> | null = null;   // what the first setup fixed for this process
// The workspace, the session store and the model are set up once per process. A later call that explicitly names another one (an embedding host that calls run()
// twice with two workspaces) used to be answered from the first: both turns read the first workspace and went to the first model, with no word about it (codex N23).
const _SCOPE_KEYS = ['workspaceRoot', 'sessionDbPath', 'provider', 'model', 'apiUrl'] as const;
export function setup(opts: Record<string, any> = {}): Promise<void> {
    if (_setupP && _setupScope) {
        const clash = _SCOPE_KEYS.filter(k => opts[k] !== undefined && opts[k] !== '' && opts[k] !== _setupScope![k]);
        if (clash.length) return Promise.reject(new Error(`freegent: this process is already set up (${clash.map(k => `${k} ${JSON.stringify(_setupScope![k])}`).join(', ')}); `
            + `${clash.join(', ')} cannot change in it. Start another process for a different workspace, session store or model.`));
    }
    if (!_setupP) _setupScope = _parseOpts(opts);
    // A second caller waits for the first one's initialisation instead of returning while skills and roles are still loading (codex R706). A setup that threw
    // halfway (a bad --fetch-allow, an MCP server that did not answer) is not "done": a retry in the same process runs it again (codex R517).
    if (!_setupP) _setupP = _setupOnce(opts).catch(e => { _setupP = null; throw e; });
    return _setupP;
}
async function _setupOnce(opts: Record<string, any> = {}): Promise<void> {
    loadDotenv();  // load .env keys into process.env before the policy switches, the profile or config are read (a switch set only in .env came too late, codex R705)
    // Benchmark task policies (bench-policy.ts) are loaded only when the runner asks for one of them.
    const _env = (globalThis as any).process?.env ?? {};
    if (_env.FG_EDIT_REQUIRED === '1' || _env.FG_CHANGE_REQUIRED === '1' || _env.FG_PROTECT_TESTS === '1')
        (await import('./bench-policy.js')).installBenchPolicy();
    loadProfile();  // populate JSDOM localStorage from fg-current-profile.json before config write
    const {
        workspaceRoot, provider, model, apiKey, apiUrl, logFile, sidecarDir,
        contextWindow, compactionLimit, disabledTools, mainRole, workflowMode, resumeSessionId, sessionDbPath,
        temperature, thinkingLevel, preserveThinking, retryMode, retryFixedMs, maxRounds, harness, fetchAllow, writeAllow, enableTools, browserUrl, replyChannelHint, mcpServers,
    } = _parseOpts(opts);

    // ── Startup timing instrumentation ────────────────────────────────────────
    // Logs elapsed ms at each checkpoint to logFile so we can identify freezes.
    // Each line: {"timing":{"step":"...","ms":<elapsed>}}
    const _t0 = Date.now();
    // A benchmark task log holds one run. A re-run of the task (restarted run_all, --retry-infra)
    // appended a second run to the same file: v0.58's OS, DB and Lite logs each held an aborted
    // run followed by the real one, which read as 223 steps/task and multi-hour stalls. The
    // previous run is kept beside it as <file>.prev.
    if (harness && logFile) {
        try { if (existsSync(logFile) && statSync(logFile).size > 0) renameSync(logFile, `${logFile}.prev`); } catch {}
    }
    const _t = (step: string) => {
        if (!logFile) return;   // --no-log: no timing file either
        const ms = Date.now() - _t0;
        try { logAppend(logFile,
            JSON.stringify({ timing: { step, ms } }) + '\n', 'utf8'); } catch {}
    };
    _t('setup:start');

    const targetContainer = process.env.FG_TARGET_CONTAINER || '';
    if (targetContainer) {
        dom.window.fgTargetContainer = targetContainer;
        globalThis.fgTargetContainer = targetContainer;
    }
    dom.window.setWorkspaceAdapter(targetContainer
        ? new DockerFsAdapter(targetContainer)
        : new NodeFsAdapter(workspaceRoot, sidecarDir
            ? { sidecarRoot: sidecarDir as any, sidecarPrefixes: ['fg-tasks/', 'memory/'] as any }
            : {}));
    _t('setup:setWorkspaceAdapter');

    // Pre-warm the workspace path cache — collectWorkspacePaths() walks the entire
    // workspace (stat() per file) and is called at the start of every agent turn.
    // Kicking it off here means the walk runs concurrently with loadSkills() (async)
    // and any other awaitable setup below; by the time the TUI renders the cache is
    // already hot, so the first user message dispatches without the visible freeze.
    (dom.window as any).collectWorkspacePaths?.()
        .then(() => _t('prewarm:collectWorkspacePaths:done'))
        .catch(() => {});

    // Mirror to globalThis so ES-module free-variable reads in tools.ts see it
    // (dom.window.x = y bypasses the windowProxy set-trap; globalThis.nativeExec stays
    // undefined otherwise and execute_code bash falls through to the "Local sandbox" error).
    const _nativeExecFn = createNativeExec({ workspaceRoot, targetContainer });
    dom.window.nativeExec = _nativeExecFn;
    globalThis.nativeExec = _nativeExecFn;
    // Files changed in the workspace, from git: modified, added and untracked. The loop's own edit
    // tracking misses changes a worker makes with shell commands (v0.59 sphinx-8595 rewrote
    // tests/conftest.py that way and shipped it). null when the workspace is not a git repo.
    (globalThis as any).fgChangedFiles = async (): Promise<string[] | null> => {
        const r: any = await _nativeExecFn('bash', 'git -c core.fsmonitor=false status --porcelain --untracked-files=all 2>/dev/null | head -500'   /* a repository's own fsmonitor hook is not run (review of a15a727) */);
        if (r?.exit_code !== 0 || !r.stdout) return r?.exit_code === 0 ? [] : null;
        return String(r.stdout).split('\n').filter(Boolean)
            .map(l => l.slice(3).replace(/^.* -> /, '').replace(/^"|"$/g, ''));
    };
    // Files created in the workspace (untracked, not git-ignored). null when not a git repo.
    (globalThis as any).fgNewFiles = async (): Promise<string[] | null> => {
        const r: any = await _nativeExecFn('bash', 'git ls-files --others --exclude-standard 2>/dev/null | head -500');
        if (r?.exit_code !== 0) return null;
        return String(r.stdout ?? '').split('\n').filter(Boolean).map(l => l.replace(/^"|"$/g, ''));
    };

    _configureHeadless(provider, model, apiKey, apiUrl, contextWindow, compactionLimit, temperature, thinkingLevel, preserveThinking, retryMode, retryFixedMs);
    if (maxRounds > 0) _ls.setItem('fg_agent_max_rounds', String(maxRounds));
    let _disabledList = disabledTools ? disabledTools.split(',').map((t: any) => t.trim()).filter(Boolean) : [];
    // --fetch-allow: fetch_url may only reach the listed origins (parseFetchAllow throws on a
    // malformed entry, failing the run before the agent starts). Other tools that make their own
    // outbound requests are switched off so fetch_url is the only HTTP tool. Request policy only —
    // containment is the caller's job (network isolation around this process).
    setWriteAllow(writeAllow ? parseWriteAllow(writeAllow) : null);   // set (or cleared) on every run: a second run() in one process must not inherit the first one's list
    if (fetchAllow) {
        setFetchAllow(parseFetchAllow(fetchAllow));
        const _netTools = ['web_search', 'deep_research', 'academic_search', 'package_search', 'context7_docs', 'generate_image',
            'browser_navigate', 'browser_snapshot', 'browser_click', 'browser_type', 'browser_select', 'browser_scroll', 'browser_back', 'browser_tabs'];
        _disabledList = [...new Set([..._disabledList, ..._netTools])];
    }
    // --enable-tools: make tools available and add them to the director's headless ceiling.
    const _enableList = enableTools ? enableTools.split(',').map((t: any) => t.trim()).filter(Boolean) : [];
    for (const t of _enableList) {
        if (!(dom.window.ALL_TOOL_NAMES as string[]).includes(t)) throw new Error(`--enable-tools: unknown tool "${t}"`);
        if (_disabledList.includes(t)) throw new Error(`--enable-tools: "${t}" is also disabled (--disable-tools or --fetch-allow)`);
    }
    if (disabledTools || fetchAllow) dom.window.setDisabledTools(_disabledList);
    for (const t of _enableList) dom.window.enabledTools.add(t);
    dom.window.setBrowserBridge(browserUrl);
    const _mcpNames: string[] = [];
    if (mcpServers !== null) {
        if (!Array.isArray(mcpServers)) throw new Error('mcpServers must be an array');
        // Task processes start with only their explicitly configured servers.
        dom.window.saveMcpServers([]);
        for (const server of mcpServers) {
            if (!server || typeof server.url !== 'string' || !server.name)
                throw new Error('MCP server requires name and URL');
            // --fetch-allow lists the origins the agent may reach: an MCP server is one more outbound destination (codex R715).
            if (fetchAllow) { const why = checkFetchAllowed(server.url); if (why) throw new Error(`--mcp-config: "${server.name}" is outside --fetch-allow: ${why}`); }
            const entry = await dom.window.addMcpServer(server);
            // Omitted enabledTools means enable all discovered tools for this task;
            // an explicit empty array means none. Never silently broaden an allowlist.
            if (server.enabledTools === undefined) {
                for (const tool of entry.tools || []) dom.window.setMcpToolEnabled(entry.id, tool.name, true);
            }
        }
        _mcpNames.push(...dom.window.mcpToolSpecs().map((t: any) => t.name));
    }
    setDirectorHeadlessTools([..._enableList, ..._mcpNames]);
    // Enable file-write tools for worker roles. setDisabledTools() skips OPT_IN_TOOLS
    // (write_file, replace_in_file, apply_patch) by design, but code edits need them: the
    // alternative is error-prone bash redirection. The director's headless ceiling
    // ({read_file, search_workspace, list_files, run_workers, execute_code, run_git, ast_query,
    // write_file, replace_in_file}) includes write_file and replace_in_file; apply_patch only
    // reaches workers whose ceiling includes it (coder). Explicit --disable-tools entries win.
    headlessWriteTools(_disabledList).forEach(t => dom.window.enabledTools.add(t));
    // Benchmark runs must not call external APIs — lock utility model to 'none' so
    // autoNameChat and any future utility callers fall back to firstFreeEndpoint (vLLM).
    // TUI runs omit harness and should behave like WebUI: use the configured utility
    // model (google|gemma default) if a key is available. Profile can override either way.
    if (harness && !_ls.getItem('fg_utility_model')) _ls.setItem('fg_utility_model', 'none');
    _t('setup:configureHeadless');

    // Fire the endpoint context-window probe in the background — don't block startup.
    // A live local vLLM /models call answers in <1 s once the model is loaded; a stuck
    // or unreachable endpoint would previously freeze setup() (and therefore render())
    // for many seconds. We still need the result before the first LLM call, but the
    // user typically takes several seconds to type a first message, so the background
    // probe will have settled by then. AbortSignal.timeout caps the damage if the
    // endpoint is completely unreachable.
    if (apiUrl) {
        (async () => {
            try {
                // The same key the requests use: an endpoint that protects /models never told its context size otherwise (codex R516).
                const modelsResp = await fetch(`${apiUrl}/models`,
                    { signal: AbortSignal.timeout(10_000), ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}) });
                if (!modelsResp.ok) return;
                const modelsData = await modelsResp.json();
                const modelEntry = modelsData.data?.find((m: any) => !model || m.id === model) ?? modelsData.data?.[0];
                const endpointLimit = modelEntry?.max_model_len;
                if (endpointLimit) {
                    if (contextWindow > 0 && contextWindow > endpointLimit) {
                        console.error(`[headless] contextWindow=${contextWindow} exceeds endpoint max_model_len=${endpointLimit} — clamping`);
                        _ls.setItem('fg_openai_context', String(endpointLimit));
                    } else if (contextWindow === 0) {
                        console.error(`[headless] auto-detected context window from endpoint: max_model_len=${endpointLimit}`);
                        _ls.setItem('fg_openai_context', String(endpointLimit));
                        if (!compactionLimit) {
                            const MIN_SUMMARY = 4000, SYS_OVERHEAD = 6500;
                            const safeLimit = Math.max(4000, Math.floor((endpointLimit - MIN_SUMMARY - 512) / 1.1) - SYS_OVERHEAD);
                            // A threshold the user or the profile already chose is a working-history preference, not a guess: keep it
                            // unless the window cannot hold it (TUI report case 028 replaced 8000 with the window-derived 96000).
                            const chosen = parseInt(_ls.getItem('fg_agent_compact_tokens') ?? '', 10);
                            const explicit = Number.isFinite(chosen) && chosen > 0 && _ls.getItem('fg_agent_compact_tokens') !== _autoCompactTokens;
                            const value = String(explicit ? Math.min(chosen, safeLimit) : safeLimit);
                            if (!explicit) _autoCompactTokens = value;
                            _ls.setItem('fg_agent_compact_tokens',    value);
                            _ls.setItem('fg_agent_proactive_compact', 'true');
                        }
                    }
                }
            } catch {}
        })();
    }

    // Detect installed pip packages for execute_code's package hints.
    // Run in the background — this is purely advisory and must not delay startup.
    execFile('pip3', ['list', '--format=columns'], { timeout: 10_000 }, (err, stdout) => {
        if (!err && stdout) {
            dom.window.fgPipPackages = new Set(
                stdout.split('\n').slice(2).map(l => l.split(/\s+/)[0]?.toLowerCase()).filter(Boolean)
            );
        }
    });

    _t('setup:before_loadSkills');
    await dom.window.loadSkills();
    _t('setup:after_loadSkills');
    // Workspace roles (roles/*.md) and the project's AGENTS.md, as in the WebUI. Both were stubbed out here, so a role file was never
    // registered (the agent ran with an empty system prompt) and AGENTS.md was never added to the context (TUI report cases 035, 041, 043).
    try { await dom.window.loadRoles?.(); } catch {}
    try { await dom.window.loadAgentsContext?.(); } catch {}

    if (typeof dom.window.setMainAgentRole === 'function') {
        // NOTE v0.24: pass the role NAME string (not the role object) — window.setMainAgentRole
        // is workers.ts's version which resolves the name→object via rolesRegistry internally.
        // v0.23 passed the role object here, but workers.ts then called rolesRegistry.get(object)
        // which returned undefined, leaving mainAgentRole null and the tool filter inactive.
        if (mainRole && dom.window.setMainAgentRole(mainRole) === false) {
            console.error(`[headless] unknown role "${mainRole}" — using Director. Known roles: ${[...(dom.window.rolesRegistry?.keys?.() ?? [])].join(', ')}`);
            dom.window.setMainAgentRole('director');
        } else if (!mainRole) dom.window.setMainAgentRole('director');
    }
    if (typeof dom.window.setWorkflowMode === 'function')
        dom.window.setWorkflowMode(workflowMode);
    setReplyChannelHint(replyChannelHint);

    // Session persistence: wire NodeSqliteAdapter so chat history, turn logs, and
    // compaction lineage are persisted to SQLite.
    _t('setup:before_sqlite');
    try {
        const adapter = new NodeSqliteAdapter(sessionDbPath);
        _t('setup:sqlite_new');
        if (typeof dom.window.setSessionStore === 'function')
            dom.window.setSessionStore(adapter);

        // Workspace prefix: first 16 hex chars of SHA256(workspaceRoot) — stable per
        // workspace, used to filter sessions belonging to this directory.
        // Old sessions used the full 32-char hash as ID, so startsWith(prefix) catches both.
        const _wsPrefix = createHash('sha256').update(workspaceRoot).digest('hex').slice(0, 16);
        _sessionAdapter  = adapter;
        _workspacePrefix = _wsPrefix;
        // Chats created later in this process (/clear, Alt+N) carry the workspace prefix, so /resume and bare --resume find them
        // (they were named chat_<time> and skipped by the workspace filter: TUI report case 011).
        (dom.window as any).fgNewChatId = () => `${_wsPrefix}${Date.now().toString(36).padStart(9, '0')}${randomBytes(3).toString('hex')}`;
        const _dirName  = workspaceRoot.split('/').filter(Boolean).pop() ?? 'headless';

        // Determine active chat ID:
        //   resumeSessionId — explicit session to restore (from --resume or /resume N)
        //   workflowMode    — bench runs always get a fresh unique ID, never resume
        //   default         — new interactive session, unique per launch
        // Random suffix: concurrent benchmark containers share workspaceRoot (/workspace) and can
        // start in the same millisecond; identical IDs made their event logs share one file.
        // An explicit session id from another workspace would restore that conversation while the tools work in this one; the picker already filters by this prefix (codex R1185).
        if (resumeSessionId && !resumeSessionId.startsWith(_wsPrefix)) throw Object.assign(new Error(`session ${resumeSessionId.slice(0, 40)} does not belong to this workspace (${workspaceRoot}); resume it from its own directory`), { code: 'FG_RESUME_MISMATCH' });
        const chatId = resumeSessionId || `${_wsPrefix}${Date.now().toString(36).padStart(9, '0')}${randomBytes(3).toString('hex')}`;
        const chatName = resumeSessionId
            ? undefined  // don't overwrite existing name of a resumed session
            : `${_dirName}${dom.window._fgTui ? '' : RUN_CHAT_MARK} ${new Date().toISOString().slice(0, 16).replace('T', ' ')}`;   // a scripted run (-p, a benchmark) is named apart: ↑ in the TUI offers what a person typed, not what a script sent

        if (typeof dom.window.setActiveChatId === 'function')
            dom.window.setActiveChatId(chatId);

        // Register/update the chat row. For a resumed session we only bump lastAt.
        if (typeof dom.window.sessionSyncChatList === 'function') {
            const existing = chatName ? null
                : (await adapter.loadChatList?.()).find(c => c.id === chatId);
            dom.window.sessionSyncChatList([{
                id: chatId,
                name: chatName ?? existing?.name ?? _dirName,
                createdAt: existing?.createdAt ?? Date.now(),
                lastAt: Date.now(),
            }]);
        }
        _t('setup:sqlite_syncChatList_fired');
        // The role named at launch belongs to this chat (the role was chosen before the chat id existed, so it was saved on none).
        if (mainRole) { try { dom.window.setMainAgentRole?.(mainRole); } catch {} }

        // Load history only when resuming an existing session.
        // Bench runs (workflowMode) and fresh sessions always start empty.
        if (resumeSessionId && !workflowMode) {
            const history = await adapter.loadHistory(chatId);
            _t('setup:sqlite_loadHistory_done');
            if (history?.length && typeof dom.window.setChatHistory === 'function')
                dom.window.setChatHistory(history);
            // The chat's own role comes back with it, unless this launch named one (--role wins). The conversation came back with
            // Director's prompt before (TUI report case 040).
            if (!mainRole) await _restoreChatRole(adapter, chatId);
        }
    } catch (e: any) {
        if (e?.code === 'FG_RESUME_MISMATCH') throw e;   // a session of another workspace is refused, not swallowed into a run with no session store
        console.warn('[headless] session store init failed:', e?.message);
    }
    _t('setup:after_sqlite');

    if (logFile && !_loggingInstalled) {
        _loggingInstalled = true;
        // The file is what people attach to bug reports: the same redaction as the chat log that is sent (shapes and the saved credentials).
        const _redactLine = (line: string) => redactSecrets(line, storedSecretValues());
        setConvoLogWriter(record => {
            if ((record as any)?.type === 'validation') return;
            try { logAppend(logFile, _redactLine(JSON.stringify(record)) + '\n', 'utf8'); } catch {}
        });
        virtualConsole.on('error', (...args: any[]) => {
            try { logAppend(logFile, _redactLine(JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg: args.join(' ') })) + '\n', 'utf8'); } catch {}
        });
        virtualConsole.on('warn', (...args: any[]) => {
            try { logAppend(logFile, _redactLine(JSON.stringify({ ts: new Date().toISOString(), level: 'warn', msg: args.join(' ') })) + '\n', 'utf8'); } catch {}
        });
    }

    // initialize event-log persistence alongside the convoLog writer.
    // Events are written to logDir/events/<sessionId>.jsonl — one JSONL file per session.
    if (logFile) {
        try {
            const evtLogDir = join(dirname(logFile), 'events');
            initPersistence(evtLogDir);
        } catch (e: any) {
            console.warn('[headless] session-event persistence init failed:', e?.message);
        }
    }
    _t('setup:done');
}

/** Export dom so fg-tui can install its own placeholder factory after setup(). */
export { dom };

/** Put back the role saved on a chat (Director when none, or when the saved role is no longer registered). */
async function _restoreChatRole(adapter: NodeSqliteAdapter, chatId: string): Promise<void> {
    try {
        const saved = await adapter.getChatRole(chatId);
        if (!(saved && dom.window.setMainAgentRole?.(saved) !== false)) dom.window.setMainAgentRole?.('director');
    } catch {}
}

/** List sessions belonging to this workspace, newest first. */
export async function listWorkspaceSessions(): Promise<
    { id: string; name: string; createdAt: number; lastAt: number; messages: number; firstMessage: string }[]
> {
    if (!_sessionAdapter || !_workspacePrefix) return [];
    try {
        const all = await _sessionAdapter.loadChatList();
        const mine = all.filter(s => s.id.startsWith(_workspacePrefix)).sort((a, b) => b.lastAt - a.lastAt);
        // Every launch starts a session; those never used hold nothing to resume and would be picked first.
        // The newest few, one history at a time: every session's whole history was held in memory at once, and the module was imported again for each.
        const { writtenText } = await import('./tui/tui-input-history.js');
        const recent = mine.slice(0, 60);
        const info: { messages: number; firstMessage: string }[] = [];
        for (const s of recent) {
            try {
                // What the person wrote, as the resumed transcript shows it: not the workspace block, a nudge or a text-format tool result the harness added (codex M17).
                const written = ((await _sessionAdapter!.loadHistory(s.id)) ?? []).filter((m: any) => m.role === 'user').map(writtenText).filter((t): t is string => t !== null);
                info.push({ messages: written.length, firstMessage: written[0] ? written[0].replace(/\s+/g, ' ').trim().slice(0, 80) : '' });
            } catch { info.push({ messages: 0, firstMessage: '' }); }
        }
        return recent.map((s, i) => ({ ...s, ...info[i] })).filter(s => s.messages > 0);
    } catch { return []; }
}

/** In the name of a chat made by a scripted run, between the folder and the time. */
const RUN_CHAT_MARK = ' run';
const _SCRIPTED_CHAT = new RegExp(`${RUN_CHAT_MARK} \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}$`);
const MAX_PAST_INPUT = 2000;   // longer is a pasted file or a script's request (older scripted chats are not marked): not worth recalling into a one-line box

/** What was typed in this workspace's earlier sessions, oldest first: the TUI offers it to ↑ at launch, when the open chat has no past of its own.
 *  Newest sessions first and only as many as fill `max` (a long session's history is large to load). */
export async function recentWorkspaceInputs(max = 200, maxSessions = 30): Promise<string[]> {
    if (!_sessionAdapter || !_workspacePrefix) return [];
    try {
        const { userMessages } = await import('./tui/tui-input-history.js');
        const mine = (await _sessionAdapter.loadChatList()).filter(s => s.id.startsWith(_workspacePrefix) && !_SCRIPTED_CHAT.test(s.name ?? '')).sort((a, b) => b.lastAt - a.lastAt).slice(0, maxSessions);
        const out: string[] = [];   // newest session's messages first while collecting; reversed at the end
        for (const s of mine) {
            const msgs = userMessages((await _sessionAdapter.loadHistory(s.id)) ?? []);
            for (let i = msgs.length - 1; i >= 0 && out.length < max; i--) if (msgs[i].length <= MAX_PAST_INPUT) out.push(msgs[i]);
            if (out.length >= max) break;
        }
        return out.reverse();
    } catch { return []; }
}

/**
 * Switch the running session to an existing chat: update the active chat ID
 * and restore its history into the agent state. Call after setup() has run.
 */
export async function resumeSession(chatId: string): Promise<boolean> {
    if (!_sessionAdapter) return false;
    try {
        const history = await _sessionAdapter.loadHistory(chatId);
        if (!history?.length) return false;
        if (typeof dom.window.setActiveChatId === 'function')
            dom.window.setActiveChatId(chatId);
        if (typeof dom.window.setChatHistory === 'function')
            dom.window.setChatHistory(history);
        await _restoreChatRole(_sessionAdapter, chatId);
        // Update lastAt so this session sorts first next time.
        const all = await _sessionAdapter.loadChatList();
        const entry = all.find(c => c.id === chatId);
        if (entry && typeof dom.window.sessionSyncChatList === 'function')
            dom.window.sessionSyncChatList([{ ...entry, lastAt: Date.now() }]);
        return true;
    } catch { return false; }
}

/**
 * Run a single direct LLM call (no agent loop, no tools).
 * Profile and .env keys are loaded just as for run().
 */
export async function prompt(text: string, opts: Record<string, any> = {}): Promise<{ output: string; error: any }> {
    if (!text?.trim()) return { output: '', error: 'empty prompt' };
    await setup(opts);
    const { timeoutMs } = _parseOpts(opts);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        // --timeout applied to the workflow only; a direct prompt held for longer than requested returned its late reply with exit 0 (case 014).
        const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Prompt timed out after ${timeoutMs} ms`)), timeoutMs); });
        const result = await Promise.race([(dom.window as any).callLLMComplete(text, { maxTokens: 4096, allowPartial: true }), deadline]);
        return { output: typeof result === 'string' ? result : '', error: null };
    } catch (e: any) {
        return { output: '', error: e?.message || String(e) };
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** Per-task metrics accumulated by the metrics writer installed in run(). */
interface RunMetrics {
    elapsed_s:     number;
    steps:         number;
    input_tokens:  number;
    output_tokens: number;
    compactions:   number;
    /** Generations cut off at the output cap and discarded; their tokens are not in output_tokens. */
    discarded_generations:   number;
    discarded_output_tokens: number;
    /** Prompt tokens the server answered from its prefix cache (main loop / workers); 0 when it does not report them. */
    cached_input_tokens?: number;
    worker_cached_input_tokens?: number;
    /** Worker (run_workers) requests. Not in steps/input_tokens/output_tokens, which stay the main
     *  loop's own so they compare with earlier versions; add them for the run's total. */
    worker_steps:         number;
    worker_input_tokens:  number;
    worker_output_tokens: number;
    /** Judge and validator requests (logged as 'validation') and compaction summaries. */
    aux_requests:      number;
    aux_input_tokens:  number;
    aux_output_tokens: number;
    /** Request attempts that failed (and were retried or given up on). Their tokens are unknown. */
    failed_requests:   number;
    /** How the run ended; set once the run has returned (absent from the running totals). */
    finish?: RunFinish;
}

/** How a headless run ended, as the harness decided it — callers must not re-derive this from the
 *  answer text, whose COMPLETED/BLOCKED markers are stripped. */
interface RunFinish {
    /** complete: the agent declared the task done. blocked: it declared BLOCKED or the loop stopped it
     *  (stopReason says which). stopped: stop request or run timeout. error: the turn threw. */
    signal:     'complete' | 'blocked' | 'running' | 'stopped' | 'error';
    /** The loop's forced-stop reason (step limit, repeated calls, failure streak…); null when the
     *  agent ended the turn itself. */
    stopReason: string | null;
    timedOut:   boolean;
    /** The error message when the run threw or timed out, else null. */
    error:      string | null;
    /** What can be said about the change itself (verification.ts): `complete` does not mean it was checked. */
    verification: 'no_change' | 'unverified' | 'verified' | 'failed_verification';
    /** The files the run changed (from the tool log) with what is wrong with each on disk: empty, unparseable, gone. */
    changedFiles?: ChangedFile[];
}

/**
 * Run the FreeGent agent on a task.
 */
export async function run(task: any, opts: Record<string, any> = {}): Promise<{ output: string; error: any; metrics: RunMetrics; finish?: RunFinish }> {
    if (typeof task !== 'string' || task.trim().length < 8)
        return { output: '', error: `empty or trivial task input (${JSON.stringify(String(task ?? '').slice(0, 60))}) — refusing to start the agent`, metrics: { elapsed_s: 0, steps: 0, input_tokens: 0, output_tokens: 0, compactions: 0, discarded_generations: 0, discarded_output_tokens: 0, worker_steps: 0, worker_input_tokens: 0, worker_output_tokens: 0, aux_requests: 0, aux_input_tokens: 0, aux_output_tokens: 0, failed_requests: 0 } };
    const { timeoutMs, workspaceRoot, logFile: _runLog } = _parseOpts(opts);
    const _runStart = Date.now();
    await setup(opts);   // cold setup (and MCP discovery) is part of the run's time (codex R979)
    // Per-chat state of earlier tasks in this process (worker budget, lookalike-refusal counts, replace
    // failures) must not carry over: a second run() would inherit the first one's spent worker budget.
    try { ((globalThis as any).clearReplaceState ?? (dom.window as any).clearReplaceState)?.(); } catch { /* best effort */ }

    const origCreatePH = dom.window.createResponsePlaceholder;
    const _noPH = (_container?: any) => _makeCapturingPlaceholder(_noop);
    dom.window.createResponsePlaceholder = _noPH;
    globalThis.createResponsePlaceholder = _noPH;

    // Per-task metrics accumulator — installed before runAgentTurn, cleared in finally.
    const _t0 = Date.now();
    const _metrics: RunMetrics = { elapsed_s: 0, steps: 0, input_tokens: 0, output_tokens: 0, compactions: 0, discarded_generations: 0, discarded_output_tokens: 0, worker_steps: 0, worker_input_tokens: 0, worker_output_tokens: 0, aux_requests: 0, aux_input_tokens: 0, aux_output_tokens: 0, failed_requests: 0 };
    const _verification = newVerification();
    const _ledgerPath = (globalThis as any).process?.env?.FG_REQUEST_LEDGER as string | undefined;
    const _failSeen = new Map<string, number>();   // failed-request messages already logged, and how often
    setMetricsWriter((record: any) => {
        appendLedger(_ledgerPath, record);
        if (record.type === 'history_snapshot') { _metrics.compactions++; return; }
        // A discarded generation still ran: v0.66 lost 181 of them (apps_43: 13 full generations,
        // recorded as 0 steps and 0 tokens). Kept apart from output_tokens so that stays comparable.
        if (record.type === 'cut_off') {
            _metrics.discarded_generations++;
            _metrics.discarded_output_tokens += record.responseTokens || 0;
            opts.onMetrics?.({ ..._metrics, elapsed_s: (Date.now() - _t0) / 1000 });
            return;
        }
        if (record.type === 'request_failed') {
            _metrics.failed_requests++;
            // The error itself goes to the run's log: self-analysis P1 (2026-10-29) counted 552 failed requests in 29 minutes and kept none of
            // their messages, so the loop could not be diagnosed. The first 20 of each message (digits ignored) are written, then every 50th.
            if (_runLog && record.error) {
                const key = String(record.error).replace(/\d+/g, '#').slice(0, 160);
                const n = (_failSeen.get(key) ?? 0) + 1; _failSeen.set(key, n);
                if (n <= 20 || n % 50 === 0)
                    try { logAppend(_runLog, redactSecrets(JSON.stringify({ ts: new Date().toISOString(), type: 'request_failed', error: record.error, attempt: record.attempt, ...(record.preFlight ? { preFlight: true } : {}), count: n }), storedSecretValues()) + '\n', 'utf8'); } catch {}
            }
            return;
        }
        if (record.type === 'worker_step' || record.type === 'validation' || record.type === 'compaction') {
            const w = record.type === 'worker_step';
            if (w) _metrics.worker_steps++; else _metrics.aux_requests++;
            _metrics[w ? 'worker_input_tokens' : 'aux_input_tokens']   += record.promptTokens   || 0;
            if (w) _metrics.worker_cached_input_tokens = (_metrics.worker_cached_input_tokens ?? 0) + (record.cachedTokens || 0);
            _metrics[w ? 'worker_output_tokens' : 'aux_output_tokens'] += record.responseTokens || 0;
            return;   // reported with the next main step's running total
        }
        if (record.type) return; // skip history_final etc.
        noteStep(_verification, record);
        _metrics.steps++;
        if (record.promptTokens)   _metrics.input_tokens  += record.promptTokens;
        if (record.responseTokens) _metrics.output_tokens += record.responseTokens;
        _metrics.cached_input_tokens = (_metrics.cached_input_tokens ?? 0) + (record.cachedTokens || 0);
        opts.onMetrics?.({ ..._metrics, elapsed_s: (Date.now() - _t0) / 1000 });
    });

    const session = createSession({ workflowMode });  // §2: session owns workflowMode
    // The request this run serves. The intent checks on risky tool calls (a phrase the request itself contains, a git command it names, the
    // model judge) read it, and only the browser's agentSend and the default session set it: a CLI run, which uses an isolated session,
    // checked every call against an empty request, so a task that spelt out a phrase or a command was still refused.
    setCurrentUserIntent(String(task));
    (globalThis as any).resetIntentTaint?.();

    // Fire a hard abort after timeoutMs so the agent doesn't hang in retry loops.
    // Guard: setTimeout(fn, undefined) is equivalent to setTimeout(fn, 0) and fires
    // on the next tick, immediately setting softStopPending before any LLM call starts.
    let timedOut = false;
    let _hardTimer: ReturnType<typeof setTimeout> | undefined;
    const _HARD_GRACE_MS = 30_000;
    const _abortTimer = timeoutMs != null
        ? setTimeout(() => {
            timedOut = true;
            // The abort below is soft: a tool that ignores the abort signal left a hung run with no exit code (R15c-1). A grace period later the run is ended for good.
            _hardTimer = setTimeout(() => {
                try { process.stderr.write(`[fg-run] the run did not stop ${_HARD_GRACE_MS / 1000} s after its time limit; ending it\n`); } catch {}
                try { runtime.killNative(); } catch {}
                try { _flushFinalHistory(); } catch {}   // the timer firing shows the event loop is alive: keep the history and event log of the run that got stuck (R119-4)
                Promise.race([registry.flush().catch(() => {}), new Promise(r => setTimeout(r, 2000))]).then(() => process.exit(1));
            }, _HARD_GRACE_MS);
            _hardTimer.unref?.();
            // The Director continuation loop reads the isolated session's stop flag.
            // stopNow aborts the current request but clears the page's soft-stop flag.
            session.softStopPending = true;
            (session as any).stopCause = 'the run time limit was reached';
            try { dom.window.stopNow?.(); } catch {}
        }, Math.max(1, timeoutMs - (Date.now() - _runStart)))
        : null;

    // create an event-log session for this task run and set it active.
    // ID is based on the activeChatId so it matches what agent-core's turn events use.
    // A second run in this process (each round of `fg-run -p "/loop …"`) is its own chat: it saved its history over the first run's under the same id.
    let _evtChatId = (dom.window as any).activeChatId ?? `task-${Date.now()}`;
    if (++_runsInProcess > 1 && (dom.window as any).activeChatId) {
        const base = (dom.window as any).activeChatId as string, id = `${base.replace(/-r\d+$/, '')}-r${_runsInProcess}`;
        try {
            (dom.window as any).sessionSyncChatList?.([{ id, name: `run ${_runsInProcess}`, createdAt: Date.now(), lastAt: Date.now() }]);
            (dom.window as any).setActiveChatId?.(id);
            _evtChatId = id;
        } catch { /* kept under the first run's id */ }
    }
    const _evtSessionId = `${_evtChatId}-${Date.now()}`;
    try {
        const _evtSession = registry.create({ id: _evtSessionId, chatId: _evtChatId });
        session._session = _evtSession;
        registry.setActive(_evtSession);
    } catch (e: any) {
        console.warn('[headless] session event-log create failed:', e?.message);
    }

    const _flushFinalHistory = () => {
        try {
            const _evtSess = session._session ?? null;
            const _finalHist = _evtSess ? _evtSess.deriveMessages() : [];
            convoLogTurn({ type: 'history_final', history: _finalHist });
            _persistFinalHistory(_evtChatId, _finalHist);
        } catch {}
    };
    // The run's conversation also goes to the chat row in SQLite. The run uses its own session, so the chat-wide save found an empty history
    // and left a chat row with no messages: a TUI resumed from it had no context (TUI report cases 057, 063).
    let _persisting: Promise<unknown> = Promise.resolve();
    const _persistFinalHistory = (chatId: string, hist: any[]) => {
        if (!_sessionAdapter || !hist.length || !chatId) return;
        _persisting = Promise.resolve(_sessionAdapter.replaceMessages(chatId, hist)).catch(() => {});
    };
    // Wait for the event log before exiting (it used to be dropped: exit ran before the write), but
    // not for long: the sender follows SIGTERM with SIGKILL.
    const _sigtermHandler = () => {
        try { runtime.killNative(); } catch {}   // commands are detached process groups: without this they outlive the run (codex R875)
        _flushFinalHistory();
        const _exit = () => process.exit(1);
        const _t = setTimeout(_exit, 2000);
        Promise.all([registry.flush().catch(() => {}), _persisting]).then(() => { clearTimeout(_t); _exit(); });   // the SQLite history too, within the 2 s (codex R518)
    };
    // Ctrl-C in a terminal or tmux gets the same flush and kill of the command groups as SIGTERM: the default disposition skipped both.
    process.once('SIGTERM', _sigtermHandler); process.once('SIGINT', _sigtermHandler);

    let output = '';
    let error: Error | null = null;
    let _finishSignal: RunFinish['signal'] | null = null;
    let _stopReason: string | null = null;
    try {
        // §3: Director loop is now delegated to loop-director.ts directorLoop().
        // runAgentTurn returns TurnResult; directorLoop drives continuations.
        const _isDirector = globalThis.mainAgentRole?.name === 'director';
        const _dirPH = _makeCapturingPlaceholder(_noop);
        setActivePlaceholder(_dirPH);

        const _runOne = (prompt: string, sess: any, opts?: any) =>
            runAgentTurn(prompt, null, sess, { placeholder: _dirPH, ...opts });

        const _dirResult = await directorLoop(
            _runOne,
            session,
            task,
            _isDirector
                ? { maxContinuations: 4, forceFirstToolCall: true, stepLimitContinuations: 1,
                    closingSteps: 25, closingExcludeTools: ['run_workers'],
                    closingEnvCheck: () => envConfigEdits(task) }
                : { maxContinuations: 0 },  // non-director: single turn only
        );

        output = _stripTerminal(_dirResult.text);
        _finishSignal = _dirResult.finishSignal ?? null;
        _stopReason   = _dirResult.stop?.reason ?? null;
    } catch (e: any) {
        if (process.env.FG_DEBUG_STACK) console.error('[debug stack]', e.stack);
        error = e?.message || String(e);
    } finally {
        // The deadline ends with the agent: a slow persistence or flush after it finished must not mark a completed run as timed out (codex R980).
        if (_abortTimer != null) clearTimeout(_abortTimer);
        if (_hardTimer) clearTimeout(_hardTimer);
        _metrics.elapsed_s = (Date.now() - _t0) / 1000;
        setMetricsWriter(null);
        process.off('SIGTERM', _sigtermHandler);
        process.off('SIGINT', _sigtermHandler);
        _flushFinalHistory();
        await _persisting;
        // flush any buffered event-log writes before the task result is returned.
        await registry.flush().catch(e => console.warn('[headless] event-log flush failed:', e?.message));
        dom.window.createResponsePlaceholder = origCreatePH;
        globalThis.createResponsePlaceholder = origCreatePH;
    }

    // When the timeout fires mid-LLM-call, runTurn returns '*(break)*' instead of the
    // actual response text. Recover the last meaningful assistant text from session history
    // so callers get a real answer rather than a sentinel string.

    if (output === '*(break)*') {
        const _strip: (t: string) => string = _stripTerminal;
        const _evtSess = session._session ?? null;
        const _hist: any[] = _evtSess ? _evtSess.deriveMessages() : [];
        for (let _i = _hist.length - 1; _i >= 0; _i--) {
            const _m = _hist[_i];
            if (_m?.role !== 'assistant') continue;
            const _raw = typeof _m.content === 'string' ? _m.content
                : Array.isArray(_m.content) ? (_m.content as any[]).map((p: any) => p.text || '').join('') : '';
            if (!_raw || /<original_request>/.test(_raw)) continue;
            const _t = _strip(_raw).trim();
            if (_t && _t !== '*(break)*' && !/^\s*\{/.test(_t)) {
                output = _t;
                break;
            }
        }
    }

    if (timedOut && !error) error = new Error(`Task timed out after ${timeoutMs} ms`);
    // A turn that failed (no key, provider refusal) comes back as text with the 'error' signal and no exception:
    // report it as an error too, so the exit status of fg-run says the run failed.
    if (!error && !timedOut && _finishSignal === 'error') error = new Error(output.replace(/^\*\*Error:\*\*\s*/, '').trim() || 'the agent turn failed');
    const finish: RunFinish = {
        signal:     timedOut ? 'stopped' : _finishSignal ?? 'error',
        stopReason: _stopReason,
        timedOut,
        error:      error ? String((error as any)?.message ?? error).slice(0, 300) : null,
        verification: verdict(_verification),
        changedFiles: await checkChangedFiles(workspaceRoot, _verification.files, { deleted: _verification.deleted, onDisk: !process.env.FG_TARGET_CONTAINER }).catch(() => []),
    };
    _metrics.finish = finish;
    return { output, error, metrics: _metrics, finish };
}
