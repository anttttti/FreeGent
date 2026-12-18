// Central registry of all localStorage keys used by FreeGent.
// Import KEYS (static) or the key-builder functions (dynamic) instead of using raw strings.
// Enables enumeration, prevents typos, and documents the full key surface in one place.

export const KEYS = {
    // ── Session / navigation ────────────────────────────────────────────────
    ACTIVE_CHAT:        'fg_active_chat',
    CHAT_LIST:          'fg_chat_list',

    // ── Checkpoints ─────────────────────────────────────────────────────────
    CKPT_LIST:              'fg_ckpt_list',
    CKPT_LOCAL_WARN_OK:     'fg_ckpt_local_warn_ok',

    // ── Skills / roles / tools ───────────────────────────────────────────────
    ACTIVE_SKILLS:      'fg_active_skills',
    BUILTIN_SKILLS:     'fg_builtin_skills',
    BUILTIN_RULES:      'fg_builtin_rules',
    SKILL_TRIGGERS:     'fg_skill_triggers',
    DISABLED_ROLES:     'fg_disabled_roles',
    DISABLED_TOOLS:           'fg_disabled_tools',
    DISABLED_TOOLS_COWORK:    'fg_disabled_tools_cowork', // separate disabled set for cowork mode
    MCP_SERVERS:              'fg_mcp_servers',           // MCP server entries (mcp.ts); hold auth headers — never in profiles

    // ── API keys ─────────────────────────────────────────────────────────────
    GEMINI_KEY:         'fg_gemini_key',
    OPENAI_KEY:         'fg_openai_key',
    GROQ_KEY:           'fg_groq_key',
    NVIDIA_KEY:         'fg_nvidia_key',
    OPENROUTER_KEY:     'fg_openrouter_key',
    TOKENHARBOR_KEY:    'fg_tokenharbor_key',
    MOONMATH_KEY:       'fg_moonmath_key',
    REQUESTY_KEY:       'fg_requesty_key',
    NUMES_KEY:          'fg_numes_key',
    TOKENROUTER_KEY:    'fg_tokenrouter_key',
    VULTR_KEY:          'fg_vultr_key',
    BRAVE_KEY:          'fg_brave_key',
    TAVILY_KEY:         'fg_tavily_key',
    HF_KEY:             'fg_hf_key',
    GITHUB_TOKEN:       'fg_github_token',
    GIT_NAME:           'fg_git_name',        // display name shown as author on commits made with the shared GitHub account
    STACKEXCHANGE_KEY:  'fg_stackexchange_key',

    // ── Models ────────────────────────────────────────────────────────────────
    PROVIDER:           'fg_provider',
    GEMINI_MODEL:       'fg_gemini_model',
    OPENAI_MODEL:       'fg_openai_model',
    OPENAI_URL:         'fg_openai_url',
    OPENAI_CONTEXT:     'fg_openai_context',
    MAIN_MODELS:        'fg_main_models',
    PRIMARY_MODELS:     'fg_primary_models',   // profile-level alias; runtime reads MAIN_MODELS
    PAUSED_MAIN:        'fg_paused_main',
    MODEL_SUCCESS_COUNTS: 'fg_model_success_counts', // canonical model id → successful main-agent requests
    ENABLED_MODELS:     'fg_enabled_models',
    CUSTOM_MODELS:      'fg_custom_models',
    HIDDEN_MODELS:      'fg_hidden_models',  // built-in models the user has removed
    THINKING_REFUSALS:   'fg_thinking_refusals',       // payload-builder.ts: models that answered 400 to the thinking controls, with the time (one hour)
    TOOL_FORMATS_LEARNED: 'fg_tool_formats_learned', // model-caps.ts: formats observed for models not in _TOOL_FORMATS
    IMAGE_MODEL:        'fg_image_model',
    AUDIO_MODEL:        'fg_audio_model',
    VIDEO_MODEL:        'fg_video_model',
    WORKER_MODEL:       'fg_worker_model',   // model for worker subagent calls; '' = priority list, 'priority' = force #1
    UTILITY_MODEL:      'fg_utility_model',  // single model for title gen, suggestions, tool classify

    // ── Sampling ──────────────────────────────────────────────────────────────
    TEMPERATURE:          'fg_temperature',
    TOP_P:                'fg_top_p',
    TOP_K:                'fg_top_k',
    MIN_P:                'fg_min_p',
    PRESENCE_PENALTY:     'fg_presence_penalty',
    REPETITION_PENALTY:   'fg_repetition_penalty',
    THINKING_LEVEL:       'fg_thinking_level',

    // ── Agent loop ────────────────────────────────────────────────────────────
    AGENT_STEP_BUDGET:                  'fg_agent_step_budget',
    AGENT_MAX_TOOL_RESULT:              'fg_agent_max_tool_result',
    AGENT_TOOL_RESULT_TRUNCATION:       'fg_agent_tool_result_truncation',
    DIRECTOR_MAX_TOOL_RESULT:           'fg_director_max_tool_result',
    AGENT_PROACTIVE_COMPACT:            'fg_agent_proactive_compact',
    AGENT_COMPACT_AT:                   'fg_agent_compact_at',
    AGENT_COMPACT_TOKENS:               'fg_agent_compact_tokens',
    AGENT_MAX_ROUNDS:                   'fg_agent_max_rounds',
    AGENT_LEAN_WORKERS:                 'fg_agent_lean_workers',
    AGENT_WORKER_HISTORY:               'fg_agent_worker_history',
    AGENT_PROMPT_TEMPLATE:              'fg_agent_prompt_template',
    AGENT_CONCISE_PROMPTS:              'fg_agent_concise_prompts',
    AGENT_WORKER_REDUCE:                'fg_agent_worker_reduce',
    AGENT_ROLE_MODEL_ROUTING:           'fg_agent_role_model_routing',
    ENDPOINT_ROTATION:                  'fg_endpoint_rotation',
    SINGLE_REQUEST_PER_ENDPOINT:        'fg_single_request_per_endpoint',
    ROTATION_STEP_N:                    'fg_rotation_step_n',
    AGENT_MAX_DELEGATION_DEPTH:         'fg_agent_max_delegation_depth',
    AGENT_LEDGER:                       'fg_agent_ledger',
    AGENT_REVIEW_LOGS:                  'fg_agent_review_logs',
    INTENT_VALIDATION:                  'fg_intent_validation',
    TOOL_APPROVAL:                      'fg_tool_approval',
    RUNNER_MAX_CONSECUTIVE_FAILS:'fg_agent_loop_max_consecutive_failures',
    RUNNER_MAX_CONTINUES:       'fg_runner_max_continues',
    RATE_LIMIT_COOLDOWN_MIN:            'fg_rate_limit_cooldown_min',
    RUNNER_QA:                      'fg_agent_loop_qa',
    QA_ENABLED:                         'fg_qa_enabled',
    QA_TEST_RUNNER:                     'fg_qa_test_runner',
    QA_PAGE_CHECK:                      'fg_qa_page_check',
    QA_ACCEPTANCE_REVIEW:               'fg_qa_acceptance_review',
    QA_REGRESSION_GUARD:                'fg_qa_regression_guard',
    QA_REWORK_LIMIT:                    'fg_qa_rework_limit',
    SHOW_NUDGES:                        'fg_show_nudges',
    EDIT_REVIEW_ENABLED:                'fg_edit_review_enabled',
    WORKER_THINKING_BUDGET:             'fg_worker_thinking_budget',
    PRESERVE_THINKING:                  'fg_preserve_thinking',

    // ── Voice ─────────────────────────────────────────────────────────────────
    VOICE_STT_LANG:     'fg_voice_stt_lang',
    VOICE_STT_LIST:     'fg_voice_stt_list',
    VOICE_TTS_AUTO:     'fg_voice_tts_auto',
    VOICE_TTS_LIST:     'fg_voice_tts_list',
    VOICE_TTS_PITCH:    'fg_voice_tts_pitch',
    VOICE_TTS_RATE:     'fg_voice_tts_rate',
    VOICE_TTS_VOICE:    'fg_voice_tts_voice',

    // ── Search / sandbox ──────────────────────────────────────────────────────
    SEARCH_PROVIDER:    'fg_search_provider',
    SEARCH_PROXY:       'fg_search_proxy',   // custom CF Worker URL (Settings → Privacy)
    PRIVACY_LEVEL:      'fg_privacy_level',  // 'routed' | 'provider' | 'local'; unset = provider, or routed with a Developer key (privacy.ts)
    GUEST_PAUSED_UNTIL: 'fg_guest_paused_until',  // ms: this network used its guest quota for the day (Worker X-FG-Guest: limit); not offered until then
    SANDBOX_PROVIDER:   'fg_sandbox_provider',
    SANDBOX_NET:        'fg_sandbox_net',   // 'host': the code sandbox reaches the network only through the page's checked channel (execSandboxCspMeta)
    ENDPOINT_COOLDOWNS: 'fg_endpoint_cooldowns', // { 'provider|model': expiry ms } of models cooling down after 429/402 (model-router.ts)

    // ── Geo cache ─────────────────────────────────────────────────────────────
    GEO_CACHE:          'fg_geo_cache',   // { ip, city, region, country, timezone, org, ts }

    // ── Mode ─────────────────────────────────────────────────────────────────
    MODE:               'fg_mode',   // 'chat' (default) | 'cowork'

    // ── Misc ──────────────────────────────────────────────────────────────────
    PROJECT_NAME:       'fg_project_name',
    PROFILES:           'fg_profiles',
    PYODIDE_AUTOLOAD:   'fg_pyodide_autoload',
    RETRY_MODE:         'fg_retry_mode',
    RETRY_FIXED_MS:     'fg_retry_fixed_ms',

    // ── Keys that were only raw strings in their modules, now in the registry ─────────
    ANALYTICS:                  'fg_analytics',
    APINEX_OBSERVED_RPM:        'fg_apinex_observed_rpm',
    CACHE_CAPABLE:              'fg_cache_capable',
    CHAT_AUTOCONTINUE:          'fg_chat_autocontinue',
    CHECK_ISOLATION:            'fg_check_isolation',
    CHECK_PAGE_CRASHED:         'fg_check_page_crashed',
    CHECK_PAGE_RUNNING:         'fg_check_page_running',
    CHECK_SILENT_BLOCKED:       'fg_check_silent_blocked',
    DARK_MODE:                  'fg_dark_mode',
    DEV_KEY:                    'fg_dev_key',
    INTRO_SEEN:                 'fg_intro_seen',   // help.ts: the first-load help popover was dismissed with "Don't show again"
    FETCH_BLACKLIST:            'fg_fetch_blacklist',
    GEO_LOOKUP:                 'fg_geo_lookup',
    KEY_VAULT:                  'fg_key_vault',
    KILO_KEY:                   'fg_kilo_key',
    LOCAL_COL_MIN:              'fg_local_col_min',
    LOCALSYNC_BASE:             'fg_localsync_base',
    LOCALSYNC_FOLDER:           'fg_localsync_folder',
    LOCALSYNC_IMPORTED:         'fg_localsync_imported',
    MODEL_CREATED:              'fg_model_created',
    MSGS_STORE:                 'fg_msgs_store',
    NOUS_KEY:                   'fg_nous_key',
    OPENROUTER_OAUTH:           'fg_openrouter_oauth',
    PROJECT_EPOCH:              'fg_project_epoch',
    QA_TESTS:                   'fg_qa_tests',
    RUNNER_ACTIVE:              'fg_runner_active',
    RUNNER_AUTORESUME:          'fg_runner_autoresume',
    SERVER_TOKEN:               'fg_server_token',
    SUPPRESSED_REMOVES:         'fg_suppressed_removes',
    SUPPRESSED_REMOVES_V2:      'fg_suppressed_removes_v2',
    TOOL_CRASHES:               'fg_tool_crashes',
    TOOLBAR_COLLAPSED:          'fg_toolbar_collapsed',
    TOOLS_RUNNING:              'fg_tools_running',
    TURN_SOUND:                 'fg_turn_sound',
    VERCEL_KEY:                 'fg_vercel_key',
    WS_SORT:                    'fg_ws_sort',
} as const;

// ── Dynamic key builders (per-chat, per-checkpoint, per-role) ─────────────────

export const chatKey = {
    oh:      (id: string) => `fg_chat_${id}_oh`,
    rev:     (id: string) => `fg_chat_${id}_rev`,   // freshness stamp of the _oh cache (see convo-log chooseHistory)
    msgs:    (id: string) => `fg_chat_${id}_msgs`,
    gh:      (id: string) => `fg_chat_${id}_gh`,
    role:    (id: string) => `fg_chat_${id}_role`,
    raw:     (id: string) => `fg_chat_${id}_raw`,
    log:     (id: string) => `fg_chat_${id}_log`,
    runCkpt: (id: string) => `fg_chat_${id}_run_ckpt`,
    draft:   (id: string) => `fg_draft_${id}`,   // unsent composer text
    all:     (id: string): string[] => [
        `fg_chat_${id}_gh`, `fg_chat_${id}_oh`, `fg_chat_${id}_rev`, `fg_chat_${id}_msgs`,
        `fg_chat_${id}_role`, `fg_chat_${id}_raw`, `fg_chat_${id}_log`,
        `fg_chat_${id}_run_ckpt`, `fg_draft_${id}`,
    ],
} as const;

/** A key that holds one chat's own data (its history, log, messages, run state, unsent draft), as the builders above write it: not a setting, so no profile carries it.
 *  `fg_chat_autocontinue` and `fg_chat_list` do not match. */
export const isChatDataKey = (k: string): boolean => /^fg_chat_.+_(?:gh|oh|rev|msgs|role|raw|log|run_ckpt)$|^fg_draft_./.test(k);

// Checkpoint entries carry a chatId (older ones may not) so they can be counted and deleted per chat.
export const ckptKey         = (id: string) => `fg_ckpt_${id}`;
export const roleBodyKey     = (name: string) => `fg_role_body_${name}`;
// Saved JS source for body_fn roles — stored as the full function string, executed at runtime.
export const roleBodyFnKey   = (name: string) => `fg_role_body_fn_${name}`;   // JavaScript a person saved for a dynamic role: no longer run (role-template.ts); kept so Settings can show it
export const roleBodyTplKey  = (name: string) => `fg_role_body_tpl_${name}`;   // the text template that replaces it
/** Voice models a provider has retired, with what a saved list entry for one becomes (it would fail on every use and stop the list from reaching the next entry). */
const _RETIRED_VOICE_MODELS: Record<string, string> = {
    'groq|distil-whisper-large-v3-en': 'groq|whisper-large-v3-turbo',
    'openrouter|qwen/qwen3-asr-flash': 'openrouter|qwen/qwen3-asr-1.7b',
};
export const renameRetiredVoiceModels = (list: string[]): string[] => [...new Set(list.map(k => _RETIRED_VOICE_MODELS[k] ?? k))];
/** A saved speech list as the microphone, the speaker and the Settings editor read it: a value that is not an array (null, an object) is the default; an entry that is not a string is dropped, the rest keep their order (an empty list stays empty); retired models are renamed (codex M27). */
export const voiceListOf = (saved: unknown, dflt: string[]): string[] =>
    Array.isArray(saved) ? renameRetiredVoiceModels(saved.filter((x): x is string => typeof x === 'string')) : dflt;
export const voiceApivKey    = (entryKey: string) => `fg_voice_apiv_${entryKey}`;

// sessionStorage keys (page-lifetime only, not persisted across reloads)
export const SESSION_KEYS = {
    CONVO_LOG: 'fg_convo_log',
    STALE_RELOAD: 'fg_stale_reload',   // time of the one reload index.html makes when its /assets/ files 404 (a stale page restored from history); the inline script there cannot import this
} as const;
