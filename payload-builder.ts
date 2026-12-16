// payload-builder.ts — FreeGent: single builder for OpenAI-compatible request payloads.
//
// Every OAI-format call site (main streaming loop, worker/judge calls, compaction) MUST
// build its request body through buildChatPayload. The per-provider quirks — thinking
// kwargs, reasoning budgets, cache keys, tool_choice suppression — live here and nowhere
// else. History sanitization, token clamping, and fetch/retry stay with the callers.
//
// Why this module exists: the enable_thinking bug (v0.10 — ~55% of DSAEval wasted, the
// 陪着 repetition loops) was three call sites constructing the same payload and one of
// them missing a provider quirk. Payload divergence is a bug class, not a bug.
//
// Follows the step-validator/nudge-emitter pattern: ES module, exports, window bridge.

// A "custom" endpoint is vLLM/llama.cpp/LM Studio-style: explicit provider 'custom' or
// 'vllm'. These run Qwen3-style chat templates where thinking MUST be controlled
// explicitly — omitting enable_thinking means thinking ON (the v0.10 bug).
// Detection used to be heuristic (any URL endpoint with a context window tightened below
// the 50k default); 1b50ce8 replaced that with explicit provider routing when the 'vllm'
// provider was added, and the bench configs were moved to `"provider": "vllm"`.
// Consequence, deliberate (a947e08): an endpoint declared 'openai'/'openrouter' that
// actually serves a Qwen3 template will NOT get chat_template_kwargs. Declare it 'vllm'
// or 'custom' instead.
import { KEYS } from './storage-keys.js';
import { modelSupportsThinking } from './config.js';

export function isCustomEndpoint(ep: any): boolean {
    if (!ep) return false;
    return ep.provider === 'custom' || ep.provider === 'vllm';
}

const GOOGLE_MAX_THINKING_BUDGET = 24576;   // the most a Google Flash model takes
// Thinking-control fields for the payload. The rule, in one place:
// - NVIDIA with a budget → reasoning_budget + enable_thinking:true (their contract).
// - provider 'vllm': vLLM endpoint with --reasoning-parser configured. Sends both
//   chat_template_kwargs.enable_thinking (template-level) and thinking_token_budget
//   (sampler-level enforcement that forces </think> at exactly `budget` tokens,
//   preventing infinite thinking loops). Unknown to non-vLLM endpoints, ignored safely.
//   When preserveThinking is true (default), also sends preserve_thinking:true so the
//   chat template re-inserts reasoning_content as <think> in subsequent turns.
// - provider 'custom': generic local endpoint (llama.cpp, LM Studio, etc.).
//   Only chat_template_kwargs — no thinking_token_budget since no reasoning parser.
//   preserve_thinking not sent: no reasoning parser → no reasoning_content field.
// - provider 'openai': cloud OpenAI or any endpoint explicitly declared as 'openai'.
//   These are assumed NOT to use a Qwen3 chat template — chat_template_kwargs is not sent.
// - MoonMath maps the shared budget to its documented reasoning_effort levels (low, high, max).
// - Requesty takes reasoning_effort on every model; its 'none' disables or minimises reasoning, and it documents none, low, medium, high, xhigh and max
//   (docs.requesty.ai/features/reasoning; not 'minimal', which is sent as low).
// - Google: the budget becomes reasoning_effort (Off is "none" on 2.5 models only); XHigh and Max send what High sends.
// - Vultr: Off only (below).
// - All other hosted providers → emit nothing (unknown fields risk strict-API 400s).
function _thinkingFields(provider: string, isCustom: boolean, budget: number, preserveThinking: boolean, model: string): object {
    // Sentinel -1 = 'default' thinking level: no thinking field sent at all so the endpoint
    // uses its own built-in default behaviour. Distinct from 'off' (budget 0) which actively
    // disables thinking on custom/vLLM endpoints via chat_template_kwargs.enable_thinking:false.
    if (budget < 0) return {};
    // MoonMath supports low/high/max, not medium. GLM Flash cannot disable reasoning; none maps to low there.
    if (provider === 'moonmath') return { reasoning_effort: budget === 0
        ? (model.replace(/^zro\//, '').startsWith('glm-') ? 'low' : 'none')
        : budget >= 24576 ? 'max' : budget >= 8192 ? 'high' : 'low' };
    if (provider === 'requesty')
        return { reasoning_effort: budget === 0 ? 'none' : budget >= 49152 ? 'max' : budget >= 32768 ? 'xhigh' : budget >= 24576 ? 'high' : budget >= 8192 ? 'medium' : 'low' };
    // Vultr: "Off" is reasoning.enabled:false (api.vultrinference.com/docs/concepts/reasoning; probed 2026-12-09, both free models then answer with 0 reasoning tokens).
    // Other levels stay the model's own: Vultr takes effort names per model and answers a level a model does not take with a 400.
    // A model the catalog does not mark as thinking refuses the field, so Off sends it only to a thinking model (utility calls pass 0 for every model).
    if (provider === 'vultr') return budget === 0 && modelSupportsThinking('vultr', model) ? { reasoning: { enabled: false } } : {};
    // Google's OpenAI-compatible endpoint takes `reasoning_effort` (ai.google.dev/gemini-api/docs/openai: minimal, low, medium = 8,192 tokens, high = 24,576) and ignores
    // the Anthropic-shaped `thinking` field this used to send. "none" turns thinking off on 2.5 models; Gemini 3 and 4 cannot be turned off, so Off sends nothing there (R26c-1, R14a-2).
    if (provider === 'google') {
        if (budget <= 0) return /gemini-2\.5-(?!pro)/.test(model) ? { reasoning_effort: 'none' } : {};
        return { reasoning_effort: Math.min(budget, GOOGLE_MAX_THINKING_BUDGET) >= 24576 ? 'high' : budget >= 8192 ? 'medium' : budget >= 1024 ? 'low' : 'minimal' };
    }
    if (provider === 'nvidia')
        return budget > 0 ? { reasoning_budget: budget, chat_template_kwargs: { enable_thinking: true } }
            : { chat_template_kwargs: { enable_thinking: false } };   // Off: omitting the field leaves thinking ON on a Qwen3 template (this module's own v0.10 lesson); a model that refuses it is resent without (hasThinkingFields; ZE38)
    if (provider === 'vllm')
        return budget > 0
            ? { chat_template_kwargs: { enable_thinking: true, ...(preserveThinking && { preserve_thinking: true }) }, thinking_token_budget: budget }
            : { chat_template_kwargs: { enable_thinking: false, ...(preserveThinking && { preserve_thinking: true }) } };   // preserve_thinking is part of how earlier replies are rendered: leaving it out re-renders the whole history and loses the server's prefix cache (a compaction request is the case; harness review 2.1)
    // Hosted cloud providers are not local vLLM endpoints — they must NOT receive
    // chat_template_kwargs (a vLLM-internal field). Same for any other hosted provider.
    if (isCustom && provider !== 'openai')
        return { chat_template_kwargs: budget > 0
            ? { enable_thinking: true }
            : { enable_thinking: false } };
    return {};
}

// History → request messages, as every main-loop request sends them. Shared by callOAI and
// compaction so a compaction request repeats the main loop's messages byte for byte (the
// endpoint's prefix cache then covers the whole history).
//   1. drop bare assistant messages (content null, no tool_calls) — strict providers 400 on them
//   2. sanitize tool names to [a-zA-Z0-9_-]
//   3. non-NVIDIA: mid-conversation system messages (nudges) become <nudge> user messages
// The text-tag tool format ('fn-tag'): the model never sees tool_calls or role:'tool' messages.
// An assistant message keeps only its text, and the results of one step become one user message
// of <tool_response> blocks. The event log holds the native shape (one tool/result per call), so
// this is a projection applied to a request, not a second copy of the history.
export function fnTagMessages(hist: any[]): any[] {
    const out: any[] = [];
    let results: string[] = [];
    const flush = () => {
        if (results.length) out.push({ role: 'user', content: results.join('\n\n') });
        results = [];
    };
    for (const m of hist) {
        if (m.role === 'tool') {
            results.push(`<tool_response>\n<tool_name>${m.name}</tool_name>\n<result>\n${m.content}\n</result>\n</tool_response>`);
            continue;
        }
        flush();
        if (m.role === 'assistant' && m.tool_calls?.length) {
            // The calls go back as the text tags the model writes them in. Dropping them left only the results, and two calls with the same output (a
            // different path, a different query) were indistinguishable in the request (codex R38-001).
            const { tool_calls: _tc, ...rest } = m;
            const calls = m.tool_calls.map((tc: any) => `<function=${tc.function?.name ?? ''}>${tc.function?.arguments || '{}'}</function>`).join('\n');
            const text = typeof rest.content === 'string' ? rest.content : '';
            out.push({ ...rest, content: text ? `${text}\n${calls}` : calls });
        }
        else out.push(m);
    }
    flush();
    return out;
}

// Models that answered a request with "no images" (vLLM started with --language-model-only: "At most 0 image(s) may be provided").
// Their requests carry an attached image as a text note instead; the refusal is remembered for the session.
// The refusal expires: restarting the server with a vision model (or switching what a custom model points at) must not leave
// images replaced by notes for the rest of the page's life.
const IMAGE_REFUSAL_TTL_MS = 10 * 60_000;
const _noImageModels = new Map<string, number>();
export const markModelRefusesImages = (key: string) => { _noImageModels.set(key, Date.now()); };
export const clearImageRefusals = () => { _noImageModels.clear(); };
export const modelRefusesImages = (key: string) => {
    const at = _noImageModels.get(key);
    if (at === undefined) return false;
    if (Date.now() - at > IMAGE_REFUSAL_TTL_MS) { _noImageModels.delete(key); return false; }
    return true;
};
// Models whose endpoint answered 400 to the thinking controls we sent (a hosted model that takes no `reasoning_budget`, a template without
// `enable_thinking`). Their requests go without the controls from then on; the answer is remembered for the session, and expires so that an
// endpoint upgraded in the meantime gets them again.
const THINKING_REFUSAL_TTL_MS = 60 * 60_000;
const _noThinkingFieldModels = new Map<string, number>();
// Kept in localStorage too, so a reload within the hour does not pay the 400 again, once per model and per worker (Q21). A page without storage keeps the in-memory map only.
let _thinkingRefusalsLoaded = false;
const _loadThinkingRefusals = () => {
    if (_thinkingRefusalsLoaded) return;
    _thinkingRefusalsLoaded = true;
    try {
        const saved = JSON.parse(localStorage.getItem(KEYS.THINKING_REFUSALS) || '{}');
        for (const [k, at] of Object.entries(saved)) if (typeof at === 'number' && Date.now() - at <= THINKING_REFUSAL_TTL_MS && !_noThinkingFieldModels.has(k)) _noThinkingFieldModels.set(k, at);
    } catch { /* no storage, or damaged: the map starts empty */ }
};
const _saveThinkingRefusals = () => { try { localStorage.setItem(KEYS.THINKING_REFUSALS, JSON.stringify(Object.fromEntries(_noThinkingFieldModels))); } catch { /* full or blocked */ } };
export const markModelRejectsThinkingFields = (key: string) => { _loadThinkingRefusals(); _noThinkingFieldModels.set(key, Date.now()); _saveThinkingRefusals(); };
export const clearThinkingFieldRefusals = () => { _noThinkingFieldModels.clear(); _thinkingRefusalsLoaded = true; try { localStorage.removeItem(KEYS.THINKING_REFUSALS); } catch {} };
export const modelRejectsThinkingFields = (key: string) => {
    _loadThinkingRefusals();
    const at = _noThinkingFieldModels.get(key);
    if (at === undefined) return false;
    if (Date.now() - at > THINKING_REFUSAL_TTL_MS) { _noThinkingFieldModels.delete(key); return false; }
    return true;
};
// Models that need the reasoning of every earlier assistant message sent back (Vercel's Beam: HTTP 400 "Missing required parameter:
// 'messages[1].reasoning_content'. This model needs the reasoning of every earlier assistant message"). The known ones are listed; another
// is learned from that 400 (llm-loops _send) for the session. Their replies keep reasoning_content in the chat history, and the payload sends it.
const _REASONING_ECHO_MODELS: ReadonlySet<string> = new Set(['vercel|reflection/beam-free', 'vercel|reflection/beam', 'vercel|reflection/beam-contributor']);   // beam-contributor: two user sessions of 2026-12-07/08 (v1.0.159, v1.0.161) learned it from the same 400 after a first failed request
const _learnedReasoningEcho = new Set<string>();
export const markModelNeedsReasoningEcho = (key: string) => { _learnedReasoningEcho.add(key); };
export const clearReasoningEchoModels = () => { _learnedReasoningEcho.clear(); };
export const modelNeedsReasoningEcho = (key: string) => _REASONING_ECHO_MODELS.has(key) || _learnedReasoningEcho.has(key);
// Where an earlier reply's reasoning_content goes back to the endpoint. DEFAULT: NOWHERE. A provider or model is listed only when its own documentation
// says it takes the field on assistant messages, because strict APIs refuse an unknown field (Mistral/Devstral: HTTP 422) and a wrong guess costs context for nothing.
// When adding a provider or endpoint, find out whether it takes reasoning_content (or an alias) back, and add it here only if the docs say so:
//  - vllm: the chat template re-inserts it as <think> (preserve_thinking).
//  - openrouter: "reasoning_content" is documented as an alias of "reasoning" on assistant messages (openrouter.ai/docs/use-cases/reasoning-tokens); listed for the model
//    families whose own vendor says to pass it back: DeepSeek (thinking mode with tools: HTTP 400 without it, api-docs.deepseek.com/guides/thinking_mode), Kimi, Xiaomi MiMo.
//  - nvidia: the Kimi endpoints list reasoning_content on assistant messages (docs.api.nvidia.com); no other NVIDIA model is confirmed.
//  Not confirmed in the docs, so not sent: groq (answers in "reasoning"; nothing on sending it back), requesty, kilo, nous, tokenharbor, moonmath, google (Gemini wants
//  thought signatures in extra_content, a different mechanism), vercel (Beam only, learned above).
const _REASONING_BACK_MODEL: Record<string, RegExp> = {
    openrouter: /deepseek|moonshotai\/|kimi|xiaomi\/|mimo/i,
    nvidia:     /moonshotai\/|kimi/i,
};
export function reasoningGoesBack(key: string): boolean {
    const i = key.indexOf('|');
    if (i < 0) return false;
    const provider = key.slice(0, i), model = key.slice(i + 1);
    if (provider === 'vllm') return true;
    return !!_REASONING_BACK_MODEL[provider]?.test(model);
}
// What was learned about a model's endpoint (no images, no thinking controls, wants reasoning back) is keyed by provider|model, which a
// custom model keeps when its URL is changed: saving the model list forgets all of it, so a new server is asked again (codex R328).
export const clearLearnedRefusals = () => { _noImageModels.clear(); clearThinkingFieldRefusals(); _learnedReasoningEcho.clear(); };
if (typeof window !== 'undefined') (window as any).clearLearnedRefusals = clearLearnedRefusals;   // config.ts saveCustomModels
// The stand-in for a reply whose reasoning was not kept (said before the model was known, or replaced by a repair or truncation):
// the endpoint refuses an empty reasoning_content but takes any text. A reply with text of its own goes back with that text as its reasoning
// (cut to STAND_IN_CHARS), never this constant: a model that sees the same canned line as the reasoning of every earlier reply writes it as its own
// (Vercel reflection/beam-free, 2026-12-01: every step's Thinking read "(earlier reasoning not kept)" and its Output tab stayed empty).
export const REASONING_NOT_KEPT = '(earlier reasoning not kept)';
const STAND_IN_CHARS = 300;
/** Every assistant message with a reasoning_content: its own, or a stand-in made from the reply's text, or the constant for a reply without text. */
export function withReasoningEcho(messages: any[]): any[] {
    // A reply that begins with the stand-in is a copy of it (the model went on writing after it): never sent back as reasoning, or it primes the next copy.
    const _text = (v: unknown) => typeof v === 'string' && v.trim() && !v.trim().startsWith(REASONING_NOT_KEPT) ? v : '';
    return messages.map(m => m.role !== 'assistant' ? m
        : { ...m, reasoning_content: _text(m.reasoning_content) || Array.from(_text(m.content).trim()).slice(0, STAND_IN_CHARS).join('') || REASONING_NOT_KEPT });   // by code point: a cut inside an emoji left a lone surrogate
}
/** The request without the thinking controls (the resend after a model refused them). */
const _THINKING_TOP = ['reasoning_budget', 'reasoning_effort', 'reasoning', 'thinking', 'thinking_token_budget', 'include_reasoning'];
const _THINKING_KWARGS = ['enable_thinking', 'preserve_thinking'];
// Does the request still carry a thinking control? A refusal of a request that does is worth one resend without them, even when the model was already
// marked: a parallel worker's request built before the mark gets its 400 after it (nvidia glm-5.3-flash, bursts of 3-5 dead worker turns, 2026-12).
export const hasThinkingFields = (p: any): boolean =>
    _THINKING_TOP.some(k => k in p) || _THINKING_KWARGS.some(k => p.chat_template_kwargs && k in p.chat_template_kwargs);
export function stripThinkingFields(payload: any): any {
    const rest = { ...payload };
    for (const k of _THINKING_TOP) delete rest[k];
    if (rest.chat_template_kwargs) {
        const kw = { ...rest.chat_template_kwargs };
        for (const k of _THINKING_KWARGS) delete kw[k];
        if (Object.keys(kw).length) rest.chat_template_kwargs = kw; else delete rest.chat_template_kwargs;
    }
    return rest;
}
export function stripImageParts(hist: any[]): any[] {
    return hist.map(m => Array.isArray(m?.content) && m.content.some((p: any) => p?.type === 'image_url')
        ? { ...m, content: m.content.map((p: any) => p?.type === 'image_url' ? { type: 'text', text: '[image omitted: this model does not accept images]' } : p) }
        : m);
}

export function buildRequestMessages(hist: any[], provider: string): any[] {
    const _clean = (n: string) => (n || '').replace(/[^a-zA-Z0-9_-]/g, '_');
    const raw = hist
        .filter(m => !(m.role === 'assistant' && (m.content == null || m.content === '') && !m.tool_calls?.length))   // an empty string is as bare as null: strict providers answer 400 to either (ZE06)
        .map(m => {
            if (m.role === 'assistant' && m.tool_calls?.some((tc: any) => tc.function?.name?.match(/[^a-zA-Z0-9_-]/)))
                return { ...m, tool_calls: m.tool_calls.map((tc: any) => tc.function?.name?.match(/[^a-zA-Z0-9_-]/)
                    ? { ...tc, function: { ...tc.function, name: _clean(tc.function.name) } } : tc) };
            if (m.role === 'tool' && m.name?.match(/[^a-zA-Z0-9_-]/))
                return { ...m, name: _clean(m.name) };
            return m;
        });
    return provider !== 'nvidia'
        ? raw.map(m => m.role === 'system' ? { role: 'user', content: `<nudge>${m.content ?? ''}</nudge>` } : m)
        : raw;
}

// Each earlier tool call goes back with a JSON object as its arguments: Nous refuses the whole request otherwise (HTTP 400 "messages[20].tool_calls[5]
// .function.arguments must be a JSON object encoded as a string", Ornith 1.5), and the history keeps a call as the model sent it ("" for no arguments,
// or text that is not JSON). Messages whose calls are all objects are passed through unchanged.
const _isObjectJson = (s: unknown) => { if (typeof s !== 'string') return false; try { const v = JSON.parse(s); return !!v && typeof v === 'object' && !Array.isArray(v); } catch { return false; } };
// Fields starting with "_" are the harness's own bookkeeping on a history message (callOAI's _maxTokens): never sent. Groq refuses the
// whole request for an unknown field (HTTP 400 "'messages.3' : property '_maxTokens' is unsupported", worker console uploads v0.96.53).
const _withoutInternalFields = (m: any) => m && typeof m === 'object' && Object.keys(m).some(k => k.startsWith('_'))
    ? Object.fromEntries(Object.entries(m).filter(([k]) => !k.startsWith('_'))) : m;

// Gemini 3 and later check every function call of the current turn: the first call of each step must come back with the thought signature the model sent in
// tool_calls[].extra_content.google.thought_signature, or the request is refused with HTTP 400 "Function call is missing a thought_signature"
// (aistudio.google.com/docs/thought-signatures; reproduced on gemini-3.5-flash-lite, while 2.5 does not care). The decoder keeps extra_content on the call; here it goes
// back to Google unchanged, a call without one (history from another model, a summarised tail) gets Google's documented stand-in on the first call, and every other
// provider gets the field stripped, since a strict API refuses what it does not know.
const _GEMINI_SIGNED = /^gemini-(?:[3-9]|\d\d)/;
const _SKIP_SIGNATURE = 'skip_thought_signature_validator';
const _hasSignature = (tc: any) => !!tc?.extra_content?.google?.thought_signature;
export function withThoughtSignatures(messages: any[], provider: string, model: string): any[] {
    return messages.map(m => {
        if (m?.role !== 'assistant' || !Array.isArray(m.tool_calls) || !m.tool_calls.length) return m;
        if (provider !== 'google')
            return m.tool_calls.some((tc: any) => tc && 'extra_content' in tc)
                ? { ...m, tool_calls: m.tool_calls.map(({ extra_content: _x, ...rest }: any) => rest) } : m;
        if (!_GEMINI_SIGNED.test(model) || m.tool_calls.some(_hasSignature)) return m;
        return { ...m, tool_calls: m.tool_calls.map((tc: any, i: number) => i === 0 ? { ...tc, extra_content: { google: { thought_signature: _SKIP_SIGNATURE } } } : tc) };
    });
}

export function withObjectArgs(messages: any[]): any[] {
    return messages.map(m => m.role !== 'assistant' || !Array.isArray(m.tool_calls) || m.tool_calls.every((tc: any) => _isObjectJson(tc?.function?.arguments)) ? m
        : { ...m, tool_calls: m.tool_calls.map((tc: any) => _isObjectJson(tc?.function?.arguments) ? tc : { ...tc, function: { ...tc?.function, arguments: '{}' } }) });
}

const _isOpenAIHost = (ep: any): boolean => { try { return new URL(String(ep?.url ?? '')).hostname === 'api.openai.com'; } catch { return false; } };

export function buildChatPayload(ep: any, {
    messages,               // full messages array including system prompt — caller-sanitized
    tools = null,           // tool schema array, or null/[] for no tools
    temperature,            // number — callers own their default (settings / 0.1 / arg)
    maxTokens,              // number — caller-clamped where context windows apply
    stream = false,
    thinkingBudget = 0,     // 0 = thinking off (custom endpoints get an explicit false)
    preserveThinking = true, // vllm only: send preserve_thinking:true so the template re-inserts
                             // reasoning_content as <think> in subsequent turns (multi-turn continuity)
    sampling = null,        // { temperature?, top_p?, repetition_penalty?, presence_penalty? }
                            // one-shot overrides, e.g. runaway-recovery retries
    forceToolCall = false,  // set tool_choice:'required' to enforce a tool call on this step
}: {
    messages: any[];
    tools?: any[] | null;
    temperature: number;
    maxTokens: number;
    stream?: boolean;
    thinkingBudget?: number;
    preserveThinking?: boolean;
    sampling?: any;
    forceToolCall?: boolean;
}): any {
    const provider = ep?.provider ?? (typeof getProvider === 'function' ? getProvider() : 'custom');
    const isCustom = isCustomEndpoint(ep);

    // reasoning_content on assistant messages: a model that demands it back (modelNeedsReasoningEcho: Beam, a DeepSeek learned from its 400) gets it on every
    // one, with a stand-in where it was not kept; with "Preserve thinking" on, a provider documented to take it (reasoningGoesBack) gets what was kept; every other
    // provider, including strict ones like Mistral/Devstral that refuse unknown fields with HTTP 422, gets none.
    const _rkey = `${provider}|${ep?.model ?? ''}`;
    const _messages = withThoughtSignatures(withObjectArgs(modelNeedsReasoningEcho(_rkey) ? withReasoningEcho(messages)
        : reasoningGoesBack(_rkey) && preserveThinking ? messages
        : messages.map(m => (m.role === 'assistant' && m.reasoning_content != null)
            ? (({ reasoning_content: _rc, ...rest }) => rest)(m)
            : m)).map(_withoutInternalFields), provider, ep?.model ?? '');

    const payload: any = {
        model: ep?.model ?? '',
        messages: _messages,
        ...(tools?.length && {
            tools,
            // OpenRouter rejects tool_choice for some routed models — omit entirely.
            // NVIDIA NIM fn-tag models don't support native tool_choice; they parse tool calls
            // from output text. Sending 'required' to them is at best ignored, at worst a 400.
            // vLLM/custom: send 'required' when forceToolCall (director turns). xgrammar may
            // fail intermittently on EOS/non-JSON first token — these are retried as 422s.
            // Blocking 'required' entirely causes the model to output prose instead of tool
            // calls in director multi-turn loops, which is far more damaging than rare retries.
            ...(provider !== 'openrouter' && provider !== 'nvidia' && {
                tool_choice: forceToolCall ? 'required' : 'auto',
            }),
        }),
        ...(provider === 'openrouter' && thinkingBudget !== 0 && { include_reasoning: true }),   // not when thinking is switched off
        ..._thinkingFields(provider, isCustom, modelRejectsThinkingFields(`${provider}|${ep?.model ?? ''}`) ? -1 : thinkingBudget, preserveThinking, ep?.model ?? ''),
        // No value (the user cleared the field): the key is left out, so the server uses its own default.
        ...(temperature != null && { temperature }),
        // Opt-in sampling seed for OpenAI-compatible servers (FREEGENT_SAMPLING_SEED). The benchmark's
        // suite --seed selects tasks and environments only; this is what makes two runs of one task
        // comparable when the server is run at concurrency 1. Off unless set.
        ...(isCustom && Number.isFinite(Number((globalThis as any).process?.env?.FREEGENT_SAMPLING_SEED))
            && (globalThis as any).process?.env?.FREEGENT_SAMPLING_SEED !== ''
            && { seed: Number((globalThis as any).process.env.FREEGENT_SAMPLING_SEED) }),
        ...(provider === 'nvidia' && { top_p: 0.95 }),
        // Nous Portal requires a "user=…" tag from API-key callers on some models (400 "missing
        // user tag" otherwise — e.g. step-3.7-flash, solar-pro4, 2026-09-27). Undocumented; the
        // value after "user=" is free-form.
        ...(provider === 'nous' && { tags: ['user=freegent'] }),
        // api.openai.com's reasoning models (o-series, gpt-5) refuse `max_tokens` ("use max_completion_tokens") and its other chat models take the new name too; other servers keep the old one,
        // which most OpenAI-compatible servers do not know the new name of (R20a-4).
        ...(_isOpenAIHost(ep) ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens }),
        stream,
        ...(stream && { stream_options: { include_usage: true } }),
        ...(sampling ?? {}),
    };
    return payload;
}

// Window bridge for free-variable access from sibling modules (house pattern).
Object.assign(window, { buildChatPayload, isCustomEndpoint });
