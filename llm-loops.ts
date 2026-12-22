import { buildWorkerSystemPrompt } from './workers.js';
import { collectRanAsBash } from './step-shared.js';
import { runtime } from './runtime.js';
import { MAY_WRITE_TOOLS, CONTENT_ARG_TOOLS, ALL_TOOL_NAMES } from './tool-effects.js';
import { aiJob, activeAbortController, softStopPending, activeChatId, mainAgentRole, workflowMode, type AgentSession, defaultSession, _reactiveFired, currentTurnSkills, setLastTurnDoneToken, setLastTurnBlockedToken } from './state.js';
import { newRewriteState, noteRewrites, _fpTrunc, _updateStuckDetector, _checkTextResponse, _updateEnvFailureDetector, updateFailStreak, isNegativeProbe, withoutNegatedClauses, shellWritePaths, noteAgentFiles, newRepeatGuard, beginToolStep, sameOutputMsg, _callSig, _resultSig, _repeatRefused, _repeatCount, _updateRepeatGuard, _repeatRefusalResult, _pathSig, _pathRepeatRefused, _pathRepeatCount, _pathRepeatRefusalResult, _creditProgress, REPEAT_REFUSALS_BEFORE_STOP, REPEAT_WINDOW, isScratchPath, errorLine, MAX_CONSEC_TOOL_FAILS, MAX_CUT_OFF_STREAK, READ_ONLY_TOOLS, MAX_CALLS_PER_STEP } from './detectors.js';
export { isScratchPath };
import { _BLOCKED_DECLARATION_RE, _isComplete, _handleTurnState, _stripTerminal } from './turn-protocol.js';
import { validateOutput, AGENT_TOOL_NAMES, RESULT_MARKERS_RE } from './step-validator.js';
import { emitNudge } from './nudge-emitter.js';
import { MIN_USEFUL_OUTPUT, IMAGE_REFUSAL_RE, isThinkingFieldRefusal, isReasoningEchoDemand, isProviderSide400, parseContextOverflow, fmtDelay, sleepInterruptible, withRetry, ATTENDED_MAX_WAIT_MS, isModelGone, FINISH_TOKEN_CAP, FINISH_FILTERED, FINISH_ERROR, asTransportError, _makeOAIRetryHandler, _httpErrorFromResponse, _parseRetryAfter } from './retry.js';
import { _endpointNeedsProbe, knownLimitWaitMs, recordRequest, recordSuccess, recordCacheCapable, _isRateLimit, _isServerError, _markCooldown, _markFlatCooldown, _markExactCooldown, _isCoolingDown, getCooldownRemaining, oaiEndpoint, _defaultEndpoint, specToEndpoint, _anyFreeSpec, _takesTools, _unavailableMs, getRateLimitFallbackEndpoint, _nextRotationSpec, modelFriendlyName, withEndpointSlot } from './models/model-router.js';
import { _normPath, _invalidateReadDedup, resetSeenReadFiles, _historyResult, pruneSessionHistory, repairOAIHistory } from './history.js';
import { stripInjected, parseArgs } from './history-util.js';
import { _repairToolCallArgs, _repairToolNames, _repairExecCodeArgs, _repairArgEnvelope, repairAllToolCalls, repairToolCallIds , findPseudoCalls } from './tool-call-repair.js';
import { buildSystemPrompt } from './system-prompt.js';
import { reactiveSkillGuidance, completionGateGuidance } from './skill-guidance.js';
import { getModelToolFormat, parseFnTagCalls, userForbidsExecution, recordToolFormat, isToolFormatListed, isToolsRejectedError } from './models/model-caps.js';
import { isCustomEndpoint, buildChatPayload, buildRequestMessages, fnTagMessages, markModelRefusesImages, modelRefusesImages, stripImageParts, markModelRejectsThinkingFields, modelRejectsThinkingFields, hasThinkingFields, stripThinkingFields, markModelNeedsReasoningEcho, modelNeedsReasoningEcho, reasoningGoesBack, withReasoningEcho } from './payload-builder.js';
import { buildOAITools, activeTools } from './tool-schemas.js';
import { decodeOAIResponse } from './stream-decode.js';
import { compactHistory } from './llm-shared.js';
import { _lcsDiff, _diffContent, _buildWriteDiffs } from './diff-utils.js';
import { type RenderAdapter } from './render-adapter.js';
import { KEYS, getProvider, getTemperature, modelSupportsThinking, getWorkerThinkingBudget, thinkingLevelBudget, getOAIContextTokens, getEndpointContextTokens, getAgentMaxSteps, getAgentProactiveCompact, getAgentCompactTokens, getContextThreshold, isContextSizeKnown, getAgentCompactAt, estimateTokens, getSamplingParams, getLocalApiProxy, ls, enabledTools, getActiveMainModelList, getMainModelList, mainModelListIsEmptyByChoice, getEndpointRotation, getPreserveThinking, recordModelSuccess, getMode, updateTokenLabel, getAgentMaxToolResult } from './config.js';
import { executeToolAsync, toolLabel, fetchSaidNoStore, resetLookalikeRefusals, brokenFileReport, _callerHasTool, openSyntaxErrors, isEmptyArgRefusal } from './tools.js';
import { newVerification, noteStep as noteVerification, verdict as verificationVerdict } from './verification.js';
import { taskPolicy } from './task-policy.js';
import { noteTokenGrowth, tokenRatio, hasTokenRatio } from './token-ratio.js';
import { runCompletionGates, writesTaskFile, lacksCriteria } from './completion-gates.js';
import { agentReadFile, agentFileMtime } from './workspace.js';
import { convoLogTurn, metricsNote } from './convo-log.js';
import { sessionSaveRawMessage } from './session-store.js';
import { registry } from './session-registry.js';
import { resetSecrets } from './secret-egress.js';
import { beginToolCall, endToolCall, toolSig, sameCallCrashed, commandScripts } from './page-check-guard.js';
import { compactSurface, type Session } from './session.js';
import { type SurfaceIntent } from './session-event.js';
import { connectSignal, combineSignals } from './abort.js';

// Typed alias for Session.append called with a known surface event type.
// The conditional `surfaceIntent?` parameter defeats inference at call sites
// that pass a runtime string; this cast keeps the intent without losing safety.
type _AppendSurface = (type: string, data: unknown, intent: SurfaceIntent) => void;

// llm-loops.js — FreeGent: LLM loops (unified OAI format with Gemini API support)
// Depends on: config.js, tools.js, llm-shared.js, workers.js, convo-log.js

const FETCH_TIMEOUT_MS        = 90_000;       // 90 s for cloud APIs
const FETCH_TIMEOUT_CUSTOM_MS = 5 * 60_000;   // 5 min for local servers (slow models)

// ── Session event log helpers ───────────────────────────
// These never throw to the caller — failures in the event log MUST NOT break
// the existing history path. All appends are wrapped in try/catch.

/**
 * Return the Session whose event log is the given AgentSession's history, or null.
 */
function _getEvtSession(s: AgentSession): Session | null {
    return s._session ?? null;
}

/** Safe wrapper: append an event to the session log, silently ignoring errors. */
function _evtAppend(
    s:       AgentSession,
    type:    string,
    data:    unknown,
    intent?: SurfaceIntent,
): void {
    try {
        const sess = _getEvtSession(s);
        if (!sess) return;
        (sess.append as _AppendSurface)(type, data, intent as SurfaceIntent);
    } catch (e) {
        // Never propagate — event log failures are non-fatal — always catch and continue.
        if (typeof console !== 'undefined') console.warn('[session-event] append failed:', e);
    }
}

/** Append a user message to the event log (the session's history). */
function _addUserMessage(s: AgentSession, content: string): void {
    _evtAppend(s, 'user/message', { role: 'user', content }, { surfaceOp: 'append' });
}

/**
 * Shadow the surface with a compacted history (anchor, summary, tail).
 * Called with compactHistory()'s result so deriveMessages() stays in sync with
 * what the LLM will receive on the next callOAI() call.
 *
 * @param sess       - active Session; caller verifies it is non-null
 * @param oldSurf    - snapshot of session.surface taken BEFORE compactHistory ran
 * @param newHistory - the compacted history compactHistory returned
 */
export function _mirrorCompactionToSession(
    sess:       Session,
    oldSurf:    readonly number[],
    newHistory: any[],
): void {
    try {
        if (oldSurf.length < 2) return; // only anchor or empty — nothing to compact
        const _hasAnchor = newHistory.findIndex((m: any) => typeof m?.content === 'string' && m.content.startsWith('[SYSTEM: The conversation history')) === 1;
        const firstHidden = _hasAnchor ? oldSurf[1] : oldSurf[0];   // first event after the anchor, or the first event
        const lastHidden  = oldSurf[oldSurf.length - 1]; // last event in old surface

        // newHistory[0] = anchor (already in session as surf[0])
        // newHistory[1] = compaction summary text (starts with '[SYSTEM: The conversation history')
        // Guard: bail if newHistory[1] is not a compaction summary. compactHistory always
        // produces one (a failure stub when the summarizer fails), so this is defensive.
        // Found by its text: with no anchor message (a history that opened on something else) the summary is newHistory[0], and reading [1] mirrored nothing while the
        // caller reset its token counts, so the compaction ran again at once (harness review 2.2).
        const _si = newHistory.findIndex((m: any) => typeof m?.content === 'string' && m.content.startsWith('[SYSTEM: The conversation history'));
        if (_si < 0 || _si > 1) return; // unexpected: no summary
        const summaryMsg = newHistory[_si];

        // Shadow [firstHidden..lastHidden] with the summary.
        compactSurface(sess, summaryMsg.content, firstHidden, lastHidden);

        // The anchor as compactHistory rebuilt it (its attachments stripped) replaces the first surface event: a multi-megabyte base64 attachment in message 0 stayed on the
        // surface for ever and kept every later request over the limit (L7).
        if (_si === 1 && newHistory[0]?.role === 'user' && newHistory[0].content != null) {
            (sess.append.bind(sess) as _AppendSurface)('user/message', { role: 'user', content: newHistory[0].content },
                { surfaceOp: { op: 'replace', start: oldSurf[0], end: oldSurf[0] }, sourceEventSeqs: [oldSurf[0]] } as any);
        }

        // Re-append items from newHistory[2+] as new surface events
        // (they were in the old surface and are now shadowed; we create fresh events
        //  so the surface ordering is correct: summary → tail).
        const _sessAppend = sess.append.bind(sess) as _AppendSurface;
        for (let _ci = _si + 1; _ci < newHistory.length; _ci++) {
            const _cm = newHistory[_ci];
            if (!_cm) continue;
            if (_cm.role === 'user' && _cm.content) {
                _sessAppend('user/message',
                    { role: 'user', content: _cm.content },
                    { surfaceOp: 'append' });
            } else if (_cm.role === 'assistant' && (_cm.content || _cm.tool_calls?.length)) {
                _sessAppend('assistant/message',
                    { turn: 0, step: 0, message: {
                        role: 'assistant', content: _cm.content ?? null,
                        ...(_cm.tool_calls?.length ? { tool_calls: _cm.tool_calls } : {}),
                        ...(typeof _cm.reasoning_content === 'string' && _cm.reasoning_content ? { reasoning_content: _cm.reasoning_content } : {}),   // a model that needs it back gets the kept tail's reasoning, not stand-ins (73429d9#1)
                    } },
                    { surfaceOp: 'append' });
            } else if (_cm.role === 'tool') {
                _sessAppend('tool/result',
                    { turn: 0, step: 0,
                      callId: _cm.tool_call_id ?? `cmp_${_ci}`, name: _cm.name ?? 'unknown',
                      content: _cm.content ?? '' },
                    { surfaceOp: 'append' });
            }
        }
    } catch (e) {
        if (typeof console !== 'undefined') console.warn('[session-event] mirrorCompaction failed:', e);
    }
}

/** The session's history as the model sees it (native shape), read from the live event log. */
function _histR(s: AgentSession): any[] {
    return _getEvtSession(s)?.deriveMessages() ?? [];
}

/**
 * Surface-replace the most recent assistant/message event on the session.
 * Used to retroactively patch the event log when the main loop discovers the
 * model's last response needs rewriting (pseudo-call repair, truncation, tombstone).
 *
 * `buildMsg(existingMessage)` receives the existing message field from the event
 * data and returns the replacement message object. Called only when the last surface
 * event is confirmed to be an assistant/message — callers don't need to guard.
 *
 * No-ops silently when there is no session, or the last event isn't assistant/message.
 */
function _replaceLastAssistantSurface(
    s:        AgentSession,
    step:     number,
    buildMsg: (existingMsg: any) => any,
    label:    string,
): void {
    const sess = _getEvtSession(s);
    if (!sess) return;
    const seq = sess.surface[sess.surface.length - 1];
    if (seq === undefined || sess.events[seq]?.type !== 'assistant/message') return;
    const d = sess.events[seq].data as any;
    try {
        (sess.append as _AppendSurface)('assistant/message',
            { turn: d.turn ?? 0, step: d.step ?? step, message: buildMsg(d.message) },
            { surfaceOp: { op: 'replace', start: seq, end: seq } });
    } catch (e) {
        console.warn(`[session-event] ${label} surface replace failed:`, e);
    }
}


/** A turn that ends right after a reply with tool calls, before their results were logged, leaves calls nobody answered: a strict endpoint refuses every later request
 *  with them in it (HTTP 400), and an isolated session never goes through repairOAIHistory. The calls are taken off the logged reply; its text stays (harness review 1.2). */
function _dropUnansweredCalls(s: AgentSession, step: number): void {
    _replaceLastAssistantSurface(s, step, m => {
        if (!m?.tool_calls?.length) return m;
        const { tool_calls: _gone, ...rest } = m;
        return rest;
    }, 'unanswered-calls');
}

const _WRITE_TOOLS_FOR_MODULES = new Set(['write_file', 'replace_in_file', 'append_file', 'apply_patch', 'edit_file']);

// Timestamp of the last streamed token received from the LLM — updated by callOAI
// on every onChunk call. Used by init.ts to distinguish OS suspend (no chunks arrive
// while JS is frozen) from a benign desktop tab switch (chunks keep arriving).
// Initialised to now so visibilitychange on first load never sees a stale zero.
let _lastStreamChunkAt: number = Date.now();
window._lastStreamChunkAt = _lastStreamChunkAt;

// System prompt, tool list and messages of the most recent main-agent request, exactly as sent.
// Forked workers (run_workers role "director") resend them verbatim plus their subtask, so
// their request shares the main agent's prefix byte for byte and the endpoint's prefix cache
// covers the inherited history.
export type ForkBase = { system: string; tools: any[] | null; messages: any[] };
let _lastMainRequest: ForkBase | null = null;
export function getLastMainRequest(): ForkBase | null { return _lastMainRequest; }

// Rotation step counter — reset at each new turn; passed to model-router's _nextRotationSpec.
const _rotState = { step: 0 };

// _endpointCooldown, _endpointHits, RATE_LIMIT_COOLDOWN_MS, RATE_LIMIT_MAX_MS,
// _isRateLimit, _isServerError, _markCooldown, _markFlatCooldown, _isCoolingDown,
// getCooldownRemaining, _anyFreeSpec, getRateLimitFallbackEndpoint — defined in llm-shared.js

// What a crash note says ran: the tool's label, and for code its first line.
function _crashLabel(name: string, args: any): string {
    const code = name === 'execute_code' && typeof args?.code === 'string' ? args.code.split('\n').find((l: string) => l.trim())?.trim().slice(0, 400) : '';   // cut after redaction, at 200 (a token across a 100-character cut kept its prefix: review of 51c9010)
    return `${toolLabel(name, args)}${code ? `: ${code}` : ''}`;
}

let _lastStepSave = 0;
let _trailingSave: ReturnType<typeof setTimeout> | null = null;
const _LONG_TOOLS = new Set(['execute_code', 'run_workers', 'deep_research']);   // check_page saves for itself   // when a step last saved the chat (see the tool results below)

// clearReplaceState: clear replace-failure tracking on the given session (or defaultSession).
// Called from agent-core via window.clearReplaceState() on new chat / rewind.
export function clearReplaceState(session?: import('./state.ts').AgentSession): void {
    const _s = session ?? defaultSession;
    _s._replaceFailures  = new Map();
    _s._replaceNudgeSent = new Map();
    _lastLoggedPrompt.clear();   // a rewind can prune the log entry that held the system prompt: the next step logs it again (16bd92f#11)
    resetLookalikeRefusals();
    resetSecrets();   // values read from a credential file in an earlier chat must not block this one's calls (review 2026-11-11 F02)
    (globalThis as any).resetWorkerBudget?.();
}

// finish_reason category sets — used by the truncation detector to decide whether to
// retry (cycle model pool) and how to label the event in logs. Module-level so the
// Sets are allocated once, not per-call.
//   TOKEN_CAP  — provider hit the response token limit; 'OTHER' is Gemini's catch-all.
//   FILTERED   — safety / content filter; different model may respond.
//   FR_ERROR   — server-side error surfaced as finish_reason inside a 200 response.
//   NORMAL     — well-formed completion; no retry action.
// 'repetition': stream-decode stopped a degenerate (repeating) output early — handled as a cut-off.
const _FR_TOKEN_CAP = FINISH_TOKEN_CAP, _FR_FILTERED = FINISH_FILTERED, _FR_ERROR = FINISH_ERROR;
// Set by stream-decode when the stream went silent mid-response (SSE idle timeout).
const _FR_STOP_OK = new Set(['stop', 'end_turn', 'STOP', 'completed']);   // a provider declaring the reply complete
const _FR_STALLED   = new Set(['idle_timeout']);
// Normal finish reasons (stop, end_turn, tool_calls, …) are never checked — fall-through is the normal path.

// Per-turn tool-call cap — legitimate parallel batches never exceed this; higher counts
// indicate runaway call storms (e.g. astropy-7746: 163 calls in one turn).

// Fraction of the response-token budget at which we treat output as truncated and discard
// the response, compact, and retry.
const _TOKEN_FILL_RATIO = 0.98;

// Absolute per-step output cap for local endpoints (plus any thinking budget). v0.54 steps used
// 76 output tokens at the median and <2K at p99; the old 25%-of-context cap (15K at 60K) only let
// degenerate "reasoning in code comments" tool calls run for ~107 s each before being cut off.
const _STEP_OUTPUT_CAP = 8192;

// Max entries in _repeatCache before oldest entries are evicted (FIFO). Each entry can
// hold a full read_file result (up to _READ_INLINE_MAX chars), so cap at 150 entries
// to bound peak memory at ~7.5 MB for large reads.
const _REPEAT_CACHE_MAX = 150;

// Consecutive all-failing tool turns before the loop bails with a graceful synthesis.
const _MAX_COMPACT_STREAK = 4;   // compactions in a row with no model response between them before the turn stops
// The system prompt goes into a chat's turn log when it differs from the one logged last for that chat, not with every step: about 10 kB a
// step, so 600 kB of a 60-step Autopilot task's storage was the same text (autopilot exploration AE-19, 2026-10-28: 3.4 MB per task).
const _lastLoggedPrompt = new Map<string, string>();
function _loggedSystemPrompt(): { systemPrompt?: string } {
    const sp = buildSystemPrompt();
    const key = String(activeChatId ?? '');
    if (_lastLoggedPrompt.get(key) === sp) return {};
    _lastLoggedPrompt.set(key, sp);
    if (_lastLoggedPrompt.size > 50) _lastLoggedPrompt.delete(_lastLoggedPrompt.keys().next().value!);
    return { systemPrompt: sp };
}
const _MAX_EMPTY_STREAK = 2;       // times a whole backoff round (retry.ts EMPTY_REPLY_ATTEMPTS) ends empty before the turn stops
const _MAX_OUTER_FAILS = 6;

// Role-mode step cap — tighter than the main-agent budget; emits BLOCKED rather than synthesising.
const _ROLE_STEP_CAP = 60;

// File extensions that a coder worker can edit directly (used in replace_in_file delegation nudge)
const CODE_FILE_RE = /\.(js|ts|py|css|html|sh|json|yaml|yml)$/i;

function _toolErrorHint(name: string): string {
    return {
        read_file:       'Verify the path exists. Use start_line/end_line for large files.',
        search_workspace:  'Use a simpler single-word pattern. path_filter accepts pipe-separated substrings (e.g. "foo.js|bar.js").',
        replace_in_file: 'old_string must match exactly (whitespace, quotes, indentation). Read the file first to confirm.',
        write_file:      'Ensure parent directory exists. content must be a non-empty string.',
        // Pyodide-specific advice only applies when there is no native execution (browser).
        execute_code:    runtime.hasNativeExec
            ? 'Fix the error above and retry.'
            : 'Fix the error above. Pyodide notes: no subprocess/os.system; install missing packages with `import micropip; await micropip.install(["pkg"])`; use the fetch_url tool for HTTP requests.',
        fetch_url:       'Confirm the URL is correctly formatted and the server is reachable.',
    }[name] || 'Review the error message above and retry with corrected parameters.';
}

// Truncates the large text fields of a tool result before storing in history.
// The model sees the full result in the current turn; only history is capped.

// _replaceFailures / _replaceNudgeSent are now per-session (on AgentSession).
// _trackReplaceFailure / _getReplaceFailNudge receive them as parameters from runTurn().

// After a successful write_file, replace the full file content in the stored
// assistant message with a unified diff vs. the previous version.
// Uses LCS to produce correct multi-hunk diffs for scattered changes.

async function _readOldContent(path: string): Promise<string | null> {
    try { return await agentReadFile(path); } catch { return null; }
}


// Rewrite tool-call arguments of the last assistant message, by call id. Native sessions: the
// event log is what the next request reads (deriveMessages), so surface-replace the event.
// Must run before the step's tool results are appended.
function _patchLastAssistantArgs(s: AgentSession, step: number, edits: Map<string, (a: any) => any>): void {
    const apply = (tcs: any[]) => tcs.map((tc: any) => {
        const f = edits.get(tc.id);
        if (!f) return tc;
        try { return { ...tc, function: { ...tc.function, arguments: JSON.stringify(f(JSON.parse(tc.function.arguments))) } }; }
        catch { return tc; }
    });
    const sess = _getEvtSession(s);
    if (!sess) return;
    const seq = sess.surface[sess.surface.length - 1];
    if (seq === undefined || sess.events[seq]?.type !== 'assistant/message') return;
    const d = sess.events[seq].data;
    if (!d.message?.tool_calls?.length) return;
    const msg = { ...d.message, tool_calls: apply(d.message.tool_calls) };
    try {
        (sess.append as _AppendSurface)('assistant/message',
            { turn: d.turn ?? 0, step: d.step ?? step, message: msg },
            { surfaceOp: { op: 'replace', start: seq, end: seq } });
    } catch (_e) { console.warn('[session-event] tool-call args surface replace failed:', _e); }
}


// 'percent' mode: fraction of the model's context window (requires proactive compact enabled).
// 'tokens'  mode: fixed token count regardless of context window size.
// Proactive compact being OFF means compact only at the hard context limit (100%).
function _compactThreshold(): number {
    if (!getAgentProactiveCompact()) return getContextThreshold();
    const tokens     = getAgentCompactTokens(); // 0 = disabled
    const pctUsable  = isContextSizeKnown();    // skip % when context size is a guess
    if (!pctUsable)  return tokens > 0 ? tokens : getContextThreshold();
    const pct = getContextThreshold() * getAgentCompactAt();
    return tokens > 0 ? Math.min(pct, tokens) : pct;
}

// ── Per-step loop helpers (shared across loop steps) ──────────────────────

// Track replace_in_file outcomes. On error: increment counter + evict read cache.
// On success: clear counter so nudge resets.
// _replFails / _replNudge are the session-local maps from runTurn().
function _trackReplaceFailure(fp: string, isError: boolean, _replFails: Map<string, number>): void {
    const normFp = _normPath(fp);
    if (isError) {
        _replFails.set(normFp, (_replFails.get(normFp) || 0) + 1);
    } else {
        _replFails.delete(normFp);
    }
    // Always evict read cache for the edited file — success or failure —
    // so any subsequent read returns the current content, not the pre-edit snapshot.
    _invalidateReadDedup(fp);
}

// Returns a delegation nudge string when replace_in_file has failed ≥2 times on the same file,
// or null if no nudge is needed.
async function _getReplaceFailNudge(_replFails: Map<string, number>, _replNudge: Map<string, number>): Promise<string | null> {
    if (!_replFails || !_replNudge) return null; // guard against fallback session stubs
    for (const [fp, n] of _replFails) {
        if (n < 2) continue;
        const sent = _replNudge.get(fp) || 0;
        if (sent >= 3) { _replFails.delete(fp); _replNudge.delete(fp); continue; }
        _replNudge.set(fp, sent + 1);
        const isCodeFile = CODE_FILE_RE.test(fp);
        if (isCodeFile) {
            const _patchTip = enabledTools.has('apply_patch')
                ? ' Try apply_patch with a proper unified diff instead — it handles offset mismatches. If apply_patch also fails, spawn'
                : ' Spawn';
            // A multi-line old_string that does not match usually differs in indentation or a wrapped line (Verified
            // astropy-12907 sent the same failing block ten times and ended on the failure streak). A one-line anchor
            // does not have that problem.
            const _anchorTip = sent >= 1 ? ' Or change the code with a short Python script: read the file, str.replace ONE exact line (copy it from read_file with start_line/end_line), write it back.' : '';
            return `[DELEGATE EDIT] replace_in_file has failed ${n} times on "${fp}".${_patchTip} a coder worker whose sole task is to make this edit, providing the exact change needed.${_anchorTip}`;
        }
        let content = '';
        try { content = await agentReadFile(fp); } catch {}
        const preview = content.length > 20_000 ? content.slice(0, 20_000) + '\n...[truncated — ' + content.length + ' chars total; read_file with start_line for the rest]' : content;
        return `[EDIT FAILED ${n}x on "${fp}"] Current file content:\n\`\`\`\n${preview}\n\`\`\`\nCopy the old_string character-for-character from the content above. Do not paraphrase or reconstruct from memory.`;
    }
    return null;
}

// The task as given: the first user message without the post-compaction [TASK …] pin and
// without injected framework blocks. The raw message starts with the guidance prelude, so
// slicing it yielded guidance boilerplate (551/558 v0.54 tasks) and its pytest examples were
// read as graded tests.
// The text a user message carries, whatever shape it has (a string, or parts: text beside an image or file).
const _humanText = (m: any): string => typeof m?.content === 'string' ? m.content
    : Array.isArray(m?.content) ? m.content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('\n') : '';
const _isFrameworkText = (t: string): boolean => /^\s*(?:<nudge>|<tool_response>|\[SYSTEM:|\[TASK)/.test(t);
export function _originalTask(hist: any[]): string {
    const m = hist.find((x: any) => x.role === 'user' && _humanText(x).trim());
    return m ? stripInjected(_humanText(m).replace(/^\[TASK[^\]]*\]\n/, '')) : '';
}

// What a forced stop's closing summary is told the task is. In a long chat the first message is not what the user is waiting for:
// the stop at the step limit answered "Do you see this link? Say yes or no" after 100 steps of work on a later request
// (fg-chat 2026-10-23). The user's latest message comes after the first; a lone message (benchmarks, new chats) is unchanged.
// The task has one allowance (the synthesis prompt cuts it at STOP_TASK_CHARS): the latest request is given its room first, the first
// request only what is left, and a latest request that does not fit is cut with a visible mark, not behind older background (codex R74).
const STOP_TASK_CHARS = 1500;
// What the person asked in the latest message of theirs ('' if the history has none): not a nudge or another message the harness added.
function _latestRequest(hist: any[]): string {
    for (let i = hist.length - 1; i >= 0; i--) {
        const m = hist[i];
        if (m?.role !== 'user') continue;
        const raw = _humanText(m);
        if (!raw.trim() || _isFrameworkText(raw)) continue;
        const last = stripInjected(raw);
        if (last) return last;
    }
    return '';
}
export function _stopSummaryTask(hist: any[]): string {
    const first = _originalTask(hist);
    const last = _latestRequest(hist);
    if (last) {
        if (!first || first === last) return last;
        const header = "\n\nThe user's latest message:\n";
        const mark = ' […shortened]';
        if (last.length > STOP_TASK_CHARS) return last.slice(0, STOP_TASK_CHARS - mark.length) + mark;
        const room = STOP_TASK_CHARS - header.length - last.length;
        if (room < 80) return last;                                   // no room for the earlier request: the current one is what counts
        return `${first.slice(0, Math.min(700, room))}${header}${last}`;
    }
    return first;
}

// Returns the role to use when injecting a framework nudge into OAI history.
// Mid-conversation system messages work on vLLM/SGLang and NVIDIA endpoints.
// Mistral and most hosted APIs only reliably support system at position 0.
function _nudgeRole(provider: string | null): 'system' | 'user' {
    // nvidia uses raw ChatML via their API which supports mid-conversation system turns.
    // custom (vLLM/HuggingFace) chat templates often forbid system after turn 0 (e.g. Qwen3),
    // so use user role with <nudge> wrapping for safety.
    return provider === 'nvidia' ? 'system' : 'user';
}

// Shared tool execution (Issue 8 slice 2). The
// execute + error-wrap + tracking + step-box UI loop is shared with runTurn;
// calls are normalized to {name, args} and
// call this. Returns [{name, args, result}] in call order (Promise.all preserves order).
//   normCalls : [{name, args}]
//   toolTasks : per-call step-box handles (parallel to normCalls), or null (workers use onStart)
//   opts.forWorker  : suppresses main-agent-only replace-failure tracking
//   opts.context    : passed to executeToolAsync (workers pass their workspace context)
//   opts.onStart    : (name, args, i) before execution — workers render their own inline UI here
//   opts.onTaskDone : called when an update_task_status("done") runs this step
//   opts.onResult   : (name, args, result) side-effect at completion time (e.g. convo-log)
// Tools that change (or may change) workspace files: after one runs, cached results and the read
// ledger are stale, and its own result is not served from the cache on an identical repeat.
// append_file was missing: a read after an append returned the old content, and a second identical
// append was answered from the cache without running.
// run_workers is handled apart (see _workersChangedFiles): it changes files only through its workers.
export const _WRITE_TOOLS = new Set<string>(MAY_WRITE_TOOLS);
export function _workersChangedFiles(result: any): boolean {
    if (!result || typeof result !== 'object') return false;
    return ['applied', 'incomplete', 'conflictsResolved'].some(k => Array.isArray(result[k]) && result[k].length > 0)
        || !!result.conflictsNotMerged;
}
// Read-only tools whose success should NOT reset the consecutiveToolFails counter.
// An ls or read_file between failing attempts would otherwise mask a repeated-failure
// loop (flask-4992: hit 7 consecutive fails but ls resets kept it running for 5.7M tokens).
// Workspace reads that a stuck turn can do without for a couple of steps (see TurnState.pausedTools).
const _PAUSABLE_READ_TOOLS = new Set(['read_file', 'list_files', 'search_workspace']);

// ── Overlapping-read guard ───────────────────────────────────────────────────
// The repeat cache only catches byte-identical calls. A model can instead rotate through
// overlapping line ranges of one file (200-250, 200-350, 210-350, …): every call differs, the
// stuck detector never sees three identical results, and pruning stubs the older ranges so the
// cycle continues — SWE-bench Lite v0.55 sympy-18189 spent 88 steps this way, and v0.55
// researcher workers re-read one file 15-20 times. Track which lines of each file were read
// since the last write; reads that add no new lines are allowed a few times, then refused.
type _ReadLedger = Map<string, { ranges: Array<[number, number]>; redundant: number; refused?: number; servedAt?: number; stubs?: number }>;
const _readLedgers = new WeakMap<Map<string, any>, _ReadLedger>();   // keyed by the per-turn repeat cache
// Tool-call steps run against each ledger (one per _runToolCalls call) — the clock for servedAt.
const _ledgerTicks = new WeakMap<_ReadLedger, number>();
// A read of this file served in full this recently is still in context (compaction drops the
// ledger): v0.59 re-served 219 of 245 repeat reads within 2 steps of a full copy.
const RECENT_READ_STEPS = 5;
const REDUNDANT_READS_BEFORE_REFUSAL = 3;
// Refusals per file before the guard gives way. A model that keeps asking for the same lines
// after two refusals doesn't have them in view (pruned, compressed or compacted away): v0.56
// Verified sympy-14531 was refused 25 of 36 reads, asking for 600–650 about 20 times until the
// step cap. Serve the lines again, with a warning, instead of refusing forever.
export const REDUNDANT_READ_REFUSALS_MAX = 2;
// "Still shown above" stubs per file before the guard serves the lines once more and pauses
// read_file. The stub is true (v0.60 astropy-12907: the whole file was in history) but the model
// re-asked regardless — 13 times there, 45 in sympy-18189 — until the repeat guard stopped the run
// with an empty patch. A fresh copy at the end of the context plus no read_file for a couple of
// steps leaves editing, running code or answering.
const READ_STUBS_BEFORE_PAUSE = 2;
// Whole-file reads longer than this may be cut down before the model sees them — not "covered".
const _READ_LEDGER_FULL_MAX_CHARS = 15_000;

// The paths a run_workers result says reached the project: what a worker staged is not that (a failed commit, a binary conflict with neither version applied). The completion gates read these (reviews of 7bd4d5d, a15a727).
function _appliedWrites(result: any, a: any): string[] {
    const ok = new Set<string>([...(Array.isArray(result?.applied) ? result.applied : []), ...(Array.isArray(result?.conflictsResolved) ? result.conflictsResolved : [])].map(String));
    return (Array.isArray(a?.wrote) ? a.wrote : []).map(String).filter((p: string) => ok.has(p));
}
function _readRange(args: any): [number, number] {
    // The spellings read_file accepts: start/end, and offset/limit (the other harnesses' convention). The ledger saw only start_line/end_line, so a read of lines 100-149
    // by offset/limit was recorded as the whole file and a later read of other lines was answered "already in history" (review of 16a8b2e).
    const line = (v: any): number | undefined => { const n = typeof v === 'number' ? v : typeof v === 'string' && /^\s*\d+\s*$/.test(v) ? Number(v) : NaN; return Number.isFinite(n) && n >= 1 ? Math.floor(n) : undefined; };
    let from = line(args?.start_line ?? args?.start), to = line(args?.end_line ?? args?.end);
    if (from === undefined && to === undefined && args?.offset != null) {
        from = line(args.offset) ?? 1;
        const lim = line(args.limit);
        if (lim) to = from + lim - 1;
    }
    return [from ?? 1, to ?? Infinity];
}
function _rangeCovered(ranges: Array<[number, number]>, [from, to]: [number, number]): boolean {
    let reach = from - 1;
    for (const [a, b] of [...ranges].sort((x, y) => x[0] - y[0])) {
        if (a > reach + 1) break;
        if (b > reach) reach = b;
        if (reach >= to) return true;
    }
    return reach >= to;
}
const _fmtRanges = (rs: Array<[number, number]>) =>
    rs.map(([a, b]) => b === Infinity ? (a <= 1 ? 'whole file' : `${a}–end`) : `${a}–${b}`).join(', ');

// For a read that only repeats lines already read: null (run it), { error } (refuse it), or,
// once the file's refusals are used up, { note } (run it and attach the note to the result).
export function _checkRedundantRead(ledger: _ReadLedger, args: any): any | null {
    const path = _normPath(String(args?.path ?? ''));
    const entry = path ? ledger.get(path) : null;
    if (!entry || !_rangeCovered(entry.ranges, _readRange(args))) return null;
    entry.redundant++;
    if (entry.redundant < REDUNDANT_READS_BEFORE_REFUSAL) return null;
    if ((entry.refused ?? 0) >= REDUNDANT_READ_REFUSALS_MAX)
        return { note: `You have read these lines of "${args.path}" ${entry.redundant + 1} times without changing the file. They are shown again below; use them now — edit the file, run code, or give your answer.` };
    entry.refused = (entry.refused ?? 0) + 1;
    return { error: `read_file refused: these lines of "${args.path}" were already read this turn (${_fmtRanges(entry.ranges)}) and the file has not changed since. Their content is in your earlier tool results — a pruned result names the later read that holds it. Do not read this file again: edit it, run code, or give your answer. If those results no longer show the lines, request them once more and they will be shown.` };
}
// Whether an execute_code call may have changed workspace files: reported writes, or a command
// that writes (redirects, in-place edits, file-moving tools, Python/JS file writes, git mutations).
export function _execMayWrite(args: any, result: any): boolean {
    if (Array.isArray(result?.files_written) && result.files_written.length) return true;
    const code = String(args?.code ?? '');
    return /(?:^|[^>&2])>{1,2}\s*[^\s&|]|\btee\b|\bsed\s+(?:-\w*\s+)*-\w*i|\bperl\s+-\w*i|\b(?:mv|cp|rm|touch|truncate|patch|dd|install)\s|\bgit\s+(?:checkout|apply|stash|reset|restore|am|cherry-pick|merge|rebase)\b|open\([^)]*['"][wax+]|\.write(?:_text|_bytes|lines)?\(|writeFile|shutil\.|os\.(?:rename|replace|remove)/.test(code);
}
export function _recordRead(ledger: _ReadLedger, args: any, result: any): void {
    if (!result || result.error || typeof result.content !== 'string') return;
    const _p = _normPath(String(args?.path ?? ''));
    if (_p && ledger.has(_p)) ledger.get(_p)!.servedAt = _ledgerTicks.get(ledger) ?? 0;
    const [from, to] = _readRange(args);
    if (to === Infinity && from <= 1 && (result.content.length > _READ_LEDGER_FULL_MAX_CHARS || /Only the first \d+ lines shown/.test(result.content))) return;
    const path = _normPath(String(args?.path ?? ''));
    if (!path) return;
    const e = ledger.get(path) ?? { ranges: [], redundant: 0 };
    e.ranges.push([from, to]);
    e.servedAt = _ledgerTicks.get(ledger) ?? 0;
    ledger.set(path, e);
}

const _isFetchRead = (name: string, args: any) => name === 'fetch_url' && /^(GET|HEAD)$/i.test(String(args?.method ?? 'GET'));

async function _runToolCalls(normCalls: Array<{name: string; args: any}>, toolTasks: any[] | null, { forWorker = false as boolean, context = null as any, onStart = null as ((name: string, args: any, i: number) => void) | null, onTaskDone = null as (() => void) | null, onResult = null as ((name: string, args: any, result: any) => void) | null, onRepeat = null as ((name: string) => void) | null, repeatCache = null as Map<string, any> | null, replFails = null as Map<string, number> | null, blockedTools = null as Set<string> | null, pausedTools = null as Set<string> | null, onPause = null as ((name: string) => number) | null, signal = null as AbortSignal | null }): Promise<Array<{name: string; args: any; result: any}>> {
    const _ledger: _ReadLedger | null = repeatCache
        ? (_readLedgers.get(repeatCache) ?? (_readLedgers.set(repeatCache, new Map()), _readLedgers.get(repeatCache)!))
        : null;
    if (_ledger) _ledgerTicks.set(_ledger, (_ledgerTicks.get(_ledger) ?? 0) + 1);
    const _runOne = async ({ name, args }: { name: string; args: any }, i: number) => {
        const task = toolTasks?.[i];
        task?.setPrompt(JSON.stringify({ tool: name, args }, null, 2));
        onStart?.(name, args, i);
        const _toolT0 = Date.now();   // the step log records how long each call took
        let result;
        let _rereadNote: string | null = null;
        if (blockedTools?.has(name)) {
            const refused = { error: `${name} is not available in this turn. Do the remaining work yourself with the other tools, then end with COMPLETED.` };
            task?.setOutput(JSON.stringify(refused, null, 2));
            task?.complete();
            onResult?.(name, args, refused);
            return { name, args, result: refused, ms: 0 };
        }
        // Paused for this step (not offered in the tool list); a call written anyway is refused.
        if (pausedTools?.has(name)) {
            const refused = { error: `${name} is paused for a moment because the last calls repeated without progress. Use what you already have: edit a file, run code, or give your answer.` };
            task?.setOutput(JSON.stringify(refused, null, 2));
            task?.complete();
            onResult?.(name, args, refused);
            return { name, args, result: refused, ms: 0 };
        }
        if (_ledger && name === 'read_file') {
            const verdict = _checkRedundantRead(_ledger, args);
            if (verdict?.error) {
                task?.setOutput(JSON.stringify(verdict, null, 2));
                task?.complete();
                onResult?.(name, args, verdict);
                return { name, args, result: verdict, ms: 0 };
            }
            if (verdict?.note) {
                const pNorm = _normPath(String(args?.path ?? ''));
                const seen = [..._seenReadFiles.entries()].filter(([k]) => k.startsWith(pNorm + ':') && !k.endsWith('::__count__'));
                // Every earlier read of this file is still in context unpruned (the pruners and
                // compaction mark a path 'pruned' as soon as any of its results is stubbed): the lines
                // are on screen, so say so instead of sending them again. Re-serving them regardless
                // made a loop of its own — pylint-4970 (v0.57) alternated two ranges of similar.py for
                // 57 steps, each served in full.
                // Or a full copy was served in the last few steps, so it can't have been compacted
                // away; pruning only stubs a copy that a later full read covers. v0.59 xarray-6744
                // was re-served the same window ~36 times, each pruning the copy before it.
                const _e = _ledger.get(pNorm);
                const _recent = _e?.servedAt != null && (_ledgerTicks.get(_ledger) ?? 0) - _e.servedAt <= RECENT_READ_STEPS
                    && !seen.some(([, v]) => v === 'truncated');   // a copy cut short in history doesn't count
                const _stubbable = _recent || (seen.length && seen.every(([, v]) => v === 'full'));
                if (_stubbable && _e && (_e.stubs ?? 0) >= READ_STUBS_BEFORE_PAUSE && onPause) {
                    // Stubbed enough: serve the lines once more (below) and take read_file away
                    // for the next steps.
                    _e.stubs = 0;
                    const _n = onPause('read_file');
                    _rereadNote = `You have asked for these lines of "${args.path}" ${_e.redundant + 1} times without changing the file. Here they are once more. read_file is paused ${pauseText(_n)}: use these lines now — edit the file, run code, or give your answer.`;
                    repeatCache?.delete(`${name}|${JSON.stringify(args)}`);
                } else if (_stubbable) {
                    if (_e) _e.stubs = (_e.stubs ?? 0) + 1;
                    const stub = { path: args?.path, note: `${verdict.note.replace(/ They are shown again below;.*$/, '')} They are still shown in your earlier read_file results above, unchanged, so they are not repeated here. Use them now — edit the file, run code, or give your answer.` };
                    task?.setOutput(JSON.stringify(stub, null, 2));
                    task?.complete();
                    onResult?.(name, args, stub);
                    return { name, args, result: stub, ms: 0 };
                }
                // An earlier copy was pruned or compacted away: serve the lines again. Let the history
                // dedup gate (keyed by exact range) pass the content instead of an "Already read" stub.
                // Only this range: marking every range of the file 'pruned' made each later read of
                // the file look invisible too, so all of them were served.
                else {
                    _rereadNote = verdict.note;
                    repeatCache?.delete(`${name}|${JSON.stringify(args)}`);
                }
            }
        }
        if (repeatCache) {
            const key = `${name}|${JSON.stringify(args)}`;
            // A fetch_url GET is never served from the cache: a URL polled for a build, job or file changes between calls.
            // An identical POST stays cached (a duplicate send is not executed twice).
            const hit = _isFetchRead(name, args) ? undefined : repeatCache.get(key);
            if (hit) {
                task?.setOutput(JSON.stringify(hit, null, 2));
                task?.complete();
                onResult?.(name, args, hit);
                onRepeat?.(name);
                return { name, args, result: hit, ms: 0 };
            }
        }
        // Snapshot mtimes of any files with pending replace-failure counters so we can
        // detect file changes made by *any* tool (apply_patch, execute_code, etc.), not
        // just the specific tools we enumerated below.
        const _preMtimes = (!forWorker && replFails && replFails.size > 0)
            ? new Map(await Promise.all([...replFails.keys()].map(
                async fp => [fp, await agentFileMtime(fp)] as [string, number | null])))
            : null;
        // A tool the user turned off in Settings → Tools is not executed even if the model emits the call.
        if (!context && typeof isToolOffByUser === 'function' && isToolOffByUser(name)) {
            result = { error: `Tool '${name}' is turned off in Settings → Tools. Use another approach or declare BLOCKED.` };
        } else {
            // Browser: marked while it runs, so a call that freezes or crashes the tab is reported at the next start (page-check-guard.ts).
            // The same command on the same files that already took the tab down once is not run again (it would cost another reload and the task's place in the chat).
            let _same: { sig: string; ws: number; scripts: string[] } | undefined;
            if (!runtime.hasNativeExec && (name === 'execute_code' || name === 'run_workers')) {
                // The newest file time stands for the state of the workspace. A listing that fails is -1, not "no guard": the same call then still matches a crash recorded
                // under -1 (a failed comparison cannot show that files changed), and the record carries an identity (exploration D032). A loop, not Math.max(...spread):
                // 131,072 files threw RangeError and the guard was skipped.
                let ws = -1;
                try {
                    // The newest file time and how many files there are: deleting the older file that made a command crash leaves the newest time as it was, and the corrected workspace is a new state (review of b0c3c0f).
                    let _n = 0;
                    ws = ((await agentListFiles()) || []).reduce((m: number, f: any) => f?.name && !/^(?:fg-tasks|memory)\//.test(f.name) ? (_n++, Math.max(m, Number(f.lastModified) || 0)) : m, 0) + _n / 1_000_000;
                } catch {}
                try { _same = { sig: toolSig(name, args), scripts: name === 'execute_code' && String(args?.language ?? 'bash') === 'bash' ? commandScripts(args?.code) : [], ws }; } catch {}
            }
            const _crashedAlready = _same && sameCallCrashed(_same.sig, _same.ws, _same.scripts);
            const _mark = runtime.hasNativeExec || _crashedAlready ? 0 : beginToolCall(name, _crashLabel(name, args), activeChatId ?? null, _same);
            // A call that can run for minutes: the chat is saved first, so a crash in it loses only this step (the step save is at most every 5 s).
            if (_mark && !forWorker && _LONG_TOOLS.has(name)) { _lastStepSave = Date.now(); _saveHistoryQuiet(); }
            if (_crashedAlready) result = { error: `${_crashedAlready.script ? `This call runs ${_crashedAlready.script}, which took` : 'This exact call took'} the browser tab down at ${new Date(_crashedAlready.at).toISOString().slice(11, 16)}Z (it had run ${_crashedAlready.seconds} s) and no file has changed since, so it was not run again. Change it: run one test file per call with \`timeout 20 node file.mjs\`, cut the loop or the data, or fix the code first.` };
            else try { result = await executeToolAsync(name, args, context, task ? (message: string) => task.append(message + '\n', 'thinking') : undefined); }
            catch (e: any) { result = { error: String(e?.message ?? e), hint: _toolErrorHint(name) }; }
            finally { if (_mark) endToolCall(_mark); }
        }
        if (_rereadNote && result && !result.error) {
            result = { ...result, note: _rereadNote };
            // Let the history dedup gate pass this copy. It keys on the range read_file returned,
            // which is widened around small requests (215–245 → 203–253); marking the requested
            // range instead left that mark 'pruned' for good, so every later read looked invisible.
            _seenReadFiles.set(`${_normPath(String(args?.path ?? ''))}:${result.start_line || ''}:${result.end_line || ''}`, 'pruned');
        }
        if (_preMtimes && replFails) {
            for (const [fp, before] of _preMtimes) {
                const after = await agentFileMtime(fp);
                // Clear the failure counter whenever the file changes (successful edit by any tool)
                // or is deleted. Null-before means we couldn't stat it pre-call; skip to be safe.
                if (before !== null && after !== before) _trackReplaceFailure(fp, false, replFails);
            }
        }
        if (repeatCache) {
            const key = `${name}|${JSON.stringify(args)}`;
            // A non-GET request may change remote state: earlier cached reads (GET, or POST-style
            // reads such as AutomationBench's /execute) are stale now. Its own entry is still
            // cached below, so an identical repeat (a duplicate send) is not executed twice.
            // v0.56: 5 reads after a write were answered from the pre-write cache (v0.55: 10).
            // A response marked no-store counts the same way whatever its method: the server says not
            // to reuse it (a gateway that runs operations from a GET URL marks them so).
            if (name === 'fetch_url' && (!/^(GET|HEAD)$/i.test(String(args?.method ?? 'GET')) || fetchSaidNoStore(result))) repeatCache.clear();
            if (!result?.error && !_isFetchRead(name, args) && name !== 'update_task_status') {   // a refusal ({ok:false, blocked:true}) has no `error`: an identical retry must reach the gates again (review of 20bf50b)
                // Only cache successful results. Error results are retryable — caching them
                // would fire a spurious 'tool_repeat' nudge on retry and hand the model the
                // same failure instead of letting it try again (e.g. 'context budget exhausted').
                repeatCache.set(key, result);
                // Evict oldest entries when the cache grows beyond the cap.
                while (repeatCache.size > _REPEAT_CACHE_MAX)
                    repeatCache.delete(repeatCache.keys().next().value as string);
            }
            // Eviction for side-effecting tools (including execute_code, which may change the
            // environment) runs regardless of success/error: a write may have partially mutated
            // state even if it returned an error.
            if (name === 'run_workers') {
                // Workers' file edits make earlier cached reads stale. The call's own entry is kept:
                // an identical delegation is answered from the cache, as before, not run again
                // (worker requests are a large share of a run's tokens). A run that changed no
                // file (researchers) leaves the cache and read tracking alone.
                if (_workersChangedFiles(result)) {
                    repeatCache.clear();
                    if (!result?.error) repeatCache.set(key, result);
                    _ledger?.clear();
                }
            }
            else if (_WRITE_TOOLS.has(name)) {
                repeatCache.clear();
                // execute_code is in _WRITE_TOOLS because it *may* change files; running a repro or
                // a grep between reads must not reset read tracking, or the loop above never ends.
                if (name !== 'execute_code' || _execMayWrite(args, result)) _ledger?.clear();
            }
            else if (name === 'read_file' && _ledger) _recordRead(_ledger, args, result);
        }
        if (name === 'update_task_status' && /^done$/i.test(args.status || '')) onTaskDone?.();
        if (name === 'replace_in_file' && !forWorker && replFails) _trackReplaceFailure(args.path || '', !!(result && result.error), replFails);
        task?.setOutput(JSON.stringify(result, null, 2));
        task?.complete();
        onResult?.(name, args, result);
        return { name, args, result, ms: Date.now() - _toolT0 };
    };
    // Calls in one response run together only when all of them are reads. With a write, a command
    // or a delegation among them they run one after another in the order written: run together, a
    // read listed after a write returned the old content, and "write the file, then run it" raced.
    if (normCalls.length > 1 && !normCalls.every(_isReadOnlyCall)) {
        const out: Array<{ name: string; args: any; result: any }> = [];
        const _sig = signal ?? activeAbortController?.signal;   // this batch's own turn (the caller's when it has one: the next turn replaces activeAbortController): after Stop the rest of the batch does not start
        for (let i = 0; i < normCalls.length; i++) { if (_sig?.aborted) break; out.push(await _runOne(normCalls[i], i)); }
        return out;
    }
    return Promise.all(normCalls.map(_runOne));
}
// Tools that only read, whatever their arguments. Anything else (file writes, execute_code,
// run_workers, MCP and browser tools, task and memory updates, a non-GET fetch_url) may change state.
const _PARALLEL_SAFE_TOOLS = new Set(['read_file', 'list_files', 'search_workspace', 'repo_map', 'ast_query', 'web_search',
    'academic_search', 'package_search', 'context7_docs']);   // not deep_research: it writes its report to the workspace, so what follows it in a batch must see that file
export function _isReadOnlyCall(c: { name: string; args: any }): boolean {
    if (c.name === 'fetch_url') return /^(GET|HEAD)$/i.test(String(c.args?.method ?? 'GET'));
    return _PARALLEL_SAFE_TOOLS.has(c.name);
}

// Synthesises a short termination summary when the agent is force-stopped by a hard limit.
// Falls back to a raw stop string when callLLMComplete is unavailable (e.g. unit tests).
// Test runner / packaging configuration. Edits to these are almost never the fix itself.
const _ENV_CONFIG_RE = /(?:^|\/)(?:conftest\.py|pytest\.ini|tox\.ini|setup\.cfg|setup\.py|pyproject\.toml|\.coveragerc|requirements[\w.-]*\.txt)$/;
// Model-native tool-call markup left in a reply's text (Gemma-4: <|tool_call>, <tool_call|>, <|"|>).
const _BROKEN_CALL_RE = /<tool_call\|>|<\|tool_call>|<\|"\|>/;

// Test/packaging configuration changed in this run that the task doesn't name. Combines the loop's
// own edit tracking with git's view of the workspace where the runner provides one (headless:
// fgChangedFiles), which also sees edits a worker made with shell commands — v0.59 sphinx-8595 and
// sklearn-10297 shipped worker-made environment edits the loop never saw.
// Also a new top-level package (headless: fgNewFiles) the task doesn't name — a stub standing in
// for a dependency missing locally. v0.60 shipped asgiref/ and pytz/ (django-12747) and erfa/
// (astropy-13398); in the graded environment the real package is installed and the stub shadows
// it. None of the 69 sampled gold patches adds a top-level directory.
export async function envConfigEdits(task: string, edited: Iterable<string> = []): Promise<string[]> {
    let changed: string[] = [], created: string[] = [];
    try { changed = (await (globalThis as any).fgChangedFiles?.()) ?? []; } catch (e: any) { console.warn('[workers] could not list the files the workers changed:', e?.message ?? e); }
    try { created = (await (globalThis as any).fgNewFiles?.()) ?? []; } catch (e: any) { console.warn('[workers] could not list the files the workers created:', e?.message ?? e); }
    const asked = withoutNegatedClauses(task);   // naming a file to leave alone is not asking for its edit (codex R660)
    const config = [...new Set([...edited, ...changed].map(String))]
        .filter(p => _ENV_CONFIG_RE.test(p) && !asked.includes(p.split('/').pop() ?? ''));
    const stubPkgs = created.map(String)
        .map(p => /^([\w.-]+)\/__init__\.py$/.exec(p)?.[1])
        .filter((d): d is string => !!d && !new RegExp(`\\b${d.replace(/[.-]/g, '\\$&')}\\b`).test(asked))
        .map(d => `${d}/`);
    return [...config, ...stubPkgs];
}

// Final message when an interactive turn reaches its step limit. The pending tool call of the
// last step was not run; saying so keeps the user from assuming it was.
export async function _stepBudgetStopMessage(max: number, droppedCall = true): Promise<string> {
    const lines = [`**Paused:** this turn reached its limit of ${max} steps (Settings → Agent Loop → Max steps per turn).${droppedCall ? ' The last requested tool call was not run.' : ''} Send **continue** to pick up where it left off.`];
    if (typeof getMode === 'function' && getMode() === 'cowork' && typeof loadTaskFiles === 'function') {
        try {
            const open = (await loadTaskFiles()).filter((t: any) =>
                t.path.startsWith('fg-tasks/') && !['done', 'completed'].includes((t.fm.status || '').toLowerCase()));
            if (open.length) {
                lines.push('', '**Tasks not finished yet:**',
                    ...open.map((t: any) => `- ${t.fm.id ? `#${t.fm.id} ` : ''}${t.fm.title || t.path} — ${t.fm.status || 'open'}`),
                    '', 'You can also run them one at a time with **Run** in the Tasks tab.');
            }
        } catch {}
    }
    return lines.join('\n');
}

// What one main-agent turn keeps outside its history. One object per turn, on its TurnCtx and its session: it was module state, which two turns that
// overlap (a headless session beside the default one, a stopped turn still unwinding) shared.
export interface TurnState {
    // The forced stop (reason given to _gracefulSynthesis) and whether the turn changed files. runAgentTurn copies it into TurnResult so directorLoop can
    // tell a step-limit stop after edits (worth one closing continuation) from any other stop (end the run).
    stop: { reason: string | null; edited: boolean };
    // Tools this turn may not use (directorLoop's closing turn drops run_workers: v0.58 xarray-4094's closing turn re-edited its fix through a worker).
    // Never applied to worker requests.
    excludedTools: Set<string> | null;
    // Tools paused for the current step (set by runTurn before each request). A model stuck re-requesting one call ignores refusals and stubs worded any
    // way: v0.60 SWE runs with 5+ read stubs resolved 0 of 8, re-asking the same lines 13–45 times until the repeat guard ended the run. Taking the tool
    // away for a couple of steps forces a different action.
    pausedTools: Set<string> | null;
    // What the stop summary needs to recover an answer: the task and the last few successful tool outputs; and the last few attempts, failures included,
    // for the fallback used when the model's stop summary comes back empty.
    stopTask: string;
    stopRecent: string[];
    stopAttempts: StopAttempt[];
    fallback: any;   // the model the turn switched to after persistent 429s: null | { provider, url?, key?, model }
}
const newTurnState = (excludeTools?: string[] | null): TurnState => ({ stop: { reason: null, edited: false }, excludedTools: excludeTools?.length ? new Set(excludeTools) : null,
    pausedTools: null, stopTask: '', stopRecent: [], stopAttempts: [], fallback: null });
// The turn started last, for a caller that names no session.
let _lastTurn: TurnState = newTurnState();
const TOOL_PAUSE_STEPS = 2;
// A pause that expires after TOOL_PAUSE_STEPS changes nothing when the model's loop is longer than
// that: v0.61 sympy-15875 re-asked for the same lines the step the pause ended, 33 pauses and 92
// reads over 99 steps (3.0M tokens; v0.60 ended it at step 28 with 0.7M). So each further pause of
// a tool is longer: 2 steps, then 4, then the rest of the turn.
export function pauseSteps(timesPausedBefore: number): number {
    return timesPausedBefore === 0 ? TOOL_PAUSE_STEPS : timesPausedBefore === 1 ? TOOL_PAUSE_STEPS * 2 : Infinity;
}
const pauseText = (n: number): string => Number.isFinite(n) ? `for the next ${n} steps` : 'for the rest of this turn';
// Below this share of the step budget a refused read still only pauses (there is room to recover);
// past it the refusal counts toward the turn stop, which ends the turn with what the run has.
const READ_REFUSAL_FREE_SHARE = 0.6;
export function readRefusalIsFree(step: number, loopMax: number, timesPaused: number[]): boolean {
    return step < loopMax * READ_REFUSAL_FREE_SHARE && !timesPaused.some(n => n >= 3);
}
export function getTurnStopInfo(session?: AgentSession | null): { reason: string | null; edited: boolean } {
    if (!session) return { ..._lastTurn.stop };
    const turn = session.turnState as TurnState | undefined;
    return turn ? { ...turn.stop } : { reason: null, edited: false };   // no turn of this session got that far: never another one's answer
}

interface StopAttempt { name: string; arg: string; outcome: string; n: number; }
function _oneLine(t: unknown, max: number): string {
    return String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}
export function _noteStopAttempts(results: Array<{ name: string; args?: any; result?: any }>, turn: TurnState = _lastTurn): void {
    for (const r of results) {
        const a = r.args || {};
        const arg = _oneLine(typeof a.code === 'string' ? a.code : (a.path ?? a.filename ?? a.file ?? a.query ?? a.command
            ?? Object.values(a).find(v => typeof v === 'string') ?? ''), 100);
        const res = r.result || {};
        const outcome = res.error ? `error: ${_oneLine(res.error, 140)}`
            : res.exit_code != null && res.exit_code !== 0 ? `exit ${res.exit_code}${res.stderr ? ': ' + _oneLine(res.stderr, 140) : ''}`
            : 'ok';
        const last = turn.stopAttempts[turn.stopAttempts.length - 1];
        if (last && last.name === r.name && last.arg === arg && last.outcome === outcome) last.n++;
        else turn.stopAttempts.push({ name: r.name, arg, outcome, n: 1 });
    }
    if (turn.stopAttempts.length > 4) turn.stopAttempts = turn.stopAttempts.slice(-4);
}
/** What the user is told when the model's own stop summary is unavailable. */
export function _stopFallbackText(reason: string, attempts: StopAttempt[] = _lastTurn.stopAttempts): string {
    const lines = attempts.map(a => `- ${a.name}${a.arg ? ` \`${a.arg}\`` : ''}${a.n > 1 ? ` (×${a.n})` : ''} → ${a.outcome}`);
    return `I stopped because ${reason}.` + (lines.length ? `\n\nWhat I tried last:\n${lines.join('\n')}` : '');
}
function _noteStopOutputs(results: Array<{ name: string; result: any }>, turn: TurnState): void {
    for (const r of results) {
        const res = r.result;
        if (!res || res.error || (res.exit_code != null && res.exit_code !== 0)) continue;
        const body = typeof res.stdout === 'string' ? res.stdout
            : typeof res.content === 'string' ? res.content : JSON.stringify(res);
        if (!body?.trim()) continue;
        turn.stopRecent.push(`${r.name}: ${body.length > 1500 ? body.slice(0, 1500) + ' […]' : body}`);
    }
    if (turn.stopRecent.length > 3) turn.stopRecent = turn.stopRecent.slice(-3);
}


// The synthesis request has no tools, but a confused model may still answer with a tool call
// (fg-chat 2026-10-20: minimax wrote "…]<]minimax[>[<tool_call> > execute_code {…}" and that became
// the turn's final text). Keep the prose before the first call marker; none left → the caller falls back.
const _SYNTH_CALL_MARKER_RE = /\]?<\]minimax\[>\[|<\|?tool_call\|?>|<function=|<invoke\b|<\|DSML\|/i;
export function _stripSynthesisToolCall(text: string): string {
    const t = String(text ?? '');
    const m = _SYNTH_CALL_MARKER_RE.exec(t);
    return (m ? t.slice(0, m.index) : t).trim();
}

export async function _gracefulSynthesis(reason: string, lastContent: string = '', turn: TurnState = _lastTurn): Promise<string> {
    // A forced stop is otherwise invisible in the step log: the run just ends on a tool call
    // (v0.56: 12 failure-streak stops and 13 step-cap stops read as "completed").
    try { convoLogTurn({ type: 'stop', name: reason }); } catch {}
    // A forced stop ends the turn as BLOCKED. The summary alone did not guarantee it: the model
    // writes "… BLOCKED: x" mid-line, which _BLOCKED_DECLARATION_RE (line-leading) misses, and the
    // fallback text had no BLOCKED at all. The turn then read as 'running' and directorLoop started
    // up to 4 more 100-step turns (v0.57: 1,102 SWE steps; pylint-4970 ran 394 steps over three stops).
    turn.stop.reason = reason;
    setLastTurnBlockedToken(true);
    // BLOCKED goes first and the summary (or recovered answer) last: benchmark graders take the last
    // line as the answer, and with BLOCKED last the answer became the stop reason — v0.58 CTF 48 had
    // the flag in its step-1 output and was graded "it kept repeating calls that…".
    const withBlocked = (t: string) => _BLOCKED_DECLARATION_RE.test(t) ? t : `BLOCKED: ${reason}\n\n${t}`;
    if (typeof callLLMComplete !== 'function') return withBlocked(_stopFallbackText(reason, turn.stopAttempts));
    try {
        const task = turn.stopTask ? `Task:\n${turn.stopTask.slice(0, 1500)}\n\n` : '';
        const outs = turn.stopRecent.length ? `Most recent tool outputs:\n${turn.stopRecent.join('\n---\n')}\n\n` : '';
        const ctx = lastContent ? `Last agent output:\n${lastContent.slice(0, 600)}\n\n` : '';
        const text = await callLLMComplete(
            `${task}${outs}${ctx}An autonomous agent working on this task was force-stopped (${reason}). If the task asks for a specific answer (a value, name, flag, path, command or query) and the tool outputs above show it, reply with only that answer, in the form the task asks for. Give no number, name or other value that is not in the tool outputs above: if the answer is not there, say it was not found. Otherwise summarise in 1-2 sentences what was accomplished and why it stopped.`,
            { maxTokens: 300, label: 'termination:synthesis', maxAttempts: 1 }
        );
        return withBlocked(_stripSynthesisToolCall(text) || _stopFallbackText(reason, turn.stopAttempts));
    } catch { return withBlocked(_stopFallbackText(reason, turn.stopAttempts)); }
}

// ── Generic step-output validation ──────────────────────────────────────────
// Design principle: validate every step output with
// fast deterministic checks for the certain cases, escalating to a minimal LLM call
// only for the ambiguous band. Each check declares two bracketing patterns:
//   re_pass — RegExp or (text) => boolean; "definitely fine" → check passes, free
//   re_fail — RegExp or (text) => boolean; "definitely violating" → nudge, no LLM
// Band routing: pass-only → skip; fail-only → deterministic fire; BOTH or NEITHER
// match → the text is by definition ambiguous → llmPrompt decides (told which
// ambiguity case it is); no llmPrompt → pass (fail-open: a wrong nudge actively misleads).
// Write re_pass broad enough that ordinary outputs exit there — it bounds LLM cost.
//   phase     — 'pre-state' (before turn-state handling)
//   nudge     — string or (text, payload, n, toolName?) => string; payload = extracted command
//               (LLM verdict line, else deterministic capture) for actionable wording
//   max       — consecutive-fire cap (counters reset whenever a real tool call happens)
//   onFire    — optional (ps, text) side effect for protocol-state bookkeeping
// Canonical tool names from step-validator.ts (AGENT_TOOL_NAMES global). Read lazily
// at call time so a module-load race doesn't capture undefined. Fallback is emergency-only.
// JSON keys whose value names a tool in a text pseudo-call. `action` is the ReAct/LangChain envelope
// ({"action": "execute_code", "action_input": {...}}); it was missing, so such a reply ending in COMPLETED
// passed as finished (SWE Lite scikit-learn-13439, v0.70: empty patch, `completed`).
const _TOOL_KEY_ALT = 'name|tool|function|tool_name|action';
const _toolNamesRe = () => ALL_TOOL_NAMES.join('|');
// Save the turn's candidate answer. NEVER replace an existing answer with a body-less
// response: a reasoning-only step (empty visible text) or a bare state line ("COMPLETED")
// carries no answer of its own, and overwriting one produced empty "(no text response)"
// finals (fg-chat 2026-07-16). The guard existed as _saveAnswer until 31db758 (the v0.18
// baseline revert) replaced it with bare `ps.saved = text` assignments, reintroducing the
// bug. Regression guard: tests/loop-protocol.test.js.
function _saveAnswer(ps: any, text: string): void {
    if (_stripTerminal(text ?? '').trim() || !ps.saved) { ps.saved = text; ps.savedByStateLine = false; }
}


// Final sentence announces an immediate action: "Let me write X now.", "I'll create Y:",
// "Next, I will add Z." — intent without the tool call that should carry it out.
// "[.!?](?=\S)" lets file names ("game.js") through; "let me know" is a sign-off, not intent.
const _INTENT_TAIL_RE = /(?:^|[.!?\n]\s*)(?:(?:ok(?:ay)?|now|next|so|then|first|alright)[,\s]+)*(?:let me(?! know)|let's|i'll|i will|i'm going to|i am going to|i need to|time to)\b(?:[^\n.!?]|[.!?](?=\S))*[.:!…]*$/i;

// Is a no-tool-call message only narration of the agent's next step (not a result for the user)?
// Three-band check (step-validator.ts): the intent regex above fires deterministically; clear
// result/report markers pass; anything matching both or neither goes to a yes/no model call.
// Its verdict decides whether missing_state_line may save the text as the turn's answer and
// whether a tool call is forced next.
const _NARRATION_CHECKS = [{
    name: 'narration_only',
    max: Infinity,
    re_fail: (t: string) => _INTENT_TAIL_RE.test(t),
    re_pass: RESULT_MARKERS_RE,
    llmPrompt: 'An AI agent working on a task sent the message below without calling a tool. Is the message ONLY narration of what the agent is about to do next (announcing or planning its next step), rather than a result, finding, answer, or summary meant for the user? Answer YES if it only announces next steps; NO if it reports something the user needs.',
}];
export async function _isNarrationOnly(text: string, llm: any = typeof callLLMComplete === 'function' ? callLLMComplete : null): Promise<boolean> {
    const t = (text ?? '').trim();
    if (!t) return false;
    return !!(await validateOutput(t, _NARRATION_CHECKS, { llm, maxTokens: 200 }));
}

// Is the text only a pseudo tool call — nothing left once the call lines, code fences and
// tool-call XML/JSON are removed? Such a reply carries no answer for the user.
export function _isBarePseudoCall(text: string): boolean {
    const names = _toolNamesRe();
    const rest = String(text ?? '')
        .replace(/```[\s\S]*?(?:```|$)/g, '')
        .replace(/<(invoke|tool_call|function_calls)\b[\s\S]*?(?:<\/\1>|$)/gi, '')
        .replace(new RegExp(`<(${names})\\b[\\s\\S]*?(?:<\\/\\1>|\\/>|$)`, 'gi'), '')
        .split('\n')
        .filter(l => !new RegExp(`\\b(?:${names})(?:_tool)?\\s*\\(|"(?:${_TOOL_KEY_ALT})"\\s*:\\s*"(?:${names})"`).test(l))
        .join('\n')
        .replace(/[\s{}\[\],"'`]/g, '');
    return rest.length < 40;
}

export const _STEP_CHECKS = [
    {   // Pseudo tool call in any form: text that tries to run a command instead of
        // making a tool call. re_fail = exact formats (XML invoke/tag, python-call,
        // JSON); re_pass = terminal state or no tool-shaped content at all; the middle
        // (prose + fence, bare fenced commands) and pass∧fail conflicts go to the LLM.
        name: 'pseudo_tool_call', phase: 'pre-state', max: 5,
        // _isComplete short-circuits ONLY when there is no tool-JSON in the text.
        // A COMPLETED+{"name":"execute_code",...} response must not pass unchecked —
        // the re_fail below catches the JSON syntax and fires the nudge instead.
        re_pass: (t: any) => (_isComplete(t) && !new RegExp(`"(?:${_TOOL_KEY_ALT})"\\s*:\\s*"(?:${_toolNamesRe()})"`).test(t))
            // Strip inline code spans (`…`) before the tool-name check so that documentation
            // like "`update_task_status(path, status)` to mark" is not treated as suspicious.
            // Code fences (``` … ```) are intentionally preserved — tool calls inside a fence
            // are genuine pseudo-calls.  /`[^`\n]+`/g strips only single-backtick spans.
            || !(/```[\w-]*\s*\n/.test(t) || new RegExp(`\\b(?:${_toolNamesRe()})(?:_tool)?\\b`).test(t.replace(/`[^`\n]+`/g, '…')))
            // XML-tag match embedded mid-line (not line-leading): return true here so that
            // re_pass and re_fail are both true, which routes to the LLM judge instead of
            // firing the nudge deterministically.
            || (new RegExp(`<(?:${_toolNamesRe()})(?:\\s|>|/|=)`, 'i').test(t)
                && !new RegExp(`(?:^|\\n)\\s*<(?:${_toolNamesRe()})(?:\\s|>|/|=)`, 'i').test(t)),
        // Returns the matched tool name (string) when recognisable, true for generic
        // pseudo-call formats (invoke/tool_name XML), false when no violation found.
        // step-validator.ts preserves the string and exposes it as vc.toolName.
        re_fail: (t: any) => {
            // Strip inline code spans so "`update_task_status(path, status)`" in
            // documentation does not trigger a deterministic pseudo-call nudge.
            // Code fences are NOT stripped — a tool call inside ``` is a real pseudo-call.
            const _bare = t.replace(/`[^`\n]+`/g, '…');
            const m = new RegExp(`\\b(${_toolNamesRe()})(?:_tool)?\\s*\\(`).exec(_bare)
                   ?? new RegExp(`"(?:${_TOOL_KEY_ALT})"\\s*:\\s*"(${_toolNamesRe()})"`).exec(t)
                   ?? new RegExp(`<(${_toolNamesRe()})(?:\\s|>|/|=)`, 'i').exec(t);
            if (m) return m[1];
            return /<invoke\s+name="[^"]+"/i.test(t) || /<tool_name>/i.test(t) || false;
        },
        llmPrompt: (_text: string, ctx: any) => {
            const goal = ctx?.taskGoal ? `\nCurrent task: ${ctx.taskGoal}\n` : '';
            return `An autonomous agent must invoke tools via structured tool calls; plain text output is never executed.${goal} Does the output below try to run a command or invoke a tool by writing it as text (a pseudo-call, or a code block it expects to be executed), instead of stating a final answer or explanation? Answer YES or NO on the first line. If YES and you can identify the command it wanted to run, add a second line: payload: <the command> If YES and you can identify the specific tool name, add a third line: tool: <toolname>`;
        },
        nudge: (text: any, payload: any, n: any, toolName: any) => {
            const cmd = payload ? payload.split('\n')[0].slice(0, 160) : '';
            // Build a concrete call example from detected tool + payload so the model
            // sees exactly which parameters to fill in, not just the tool name.
            // If the model's text is already JSON tool-call args, parse code/language from it directly.
            let example = '';
            if (toolName === 'execute_code' && cmd) {
                let lang = 'bash';
                try { const parsed = JSON.parse(text.trim()); if (parsed?.language) lang = parsed.language; } catch {}
                example = ` Call it as: execute_code(code=${JSON.stringify(cmd)}, language="${lang}")`;
            } else if (toolName && cmd) {
                example = ` Call it as: ${toolName}(${JSON.stringify(cmd)})`;
            } else if (toolName) {
                example = ` Call it as: ${toolName}(...)`;
            } else {
                example = ' Use execute_code(code=<command>, language="bash").';
            }
            const escape = ' If your previous response was already the complete answer to the user\'s question and no tool call is needed, respond with only `COMPLETED`.';
            const base = cmd
                ? `You wrote ${JSON.stringify(cmd)} as TEXT — nothing was executed.${example} Do not print code you intend to run.${escape}`
                : `You wrote a command or tool call as TEXT — nothing was executed and nothing will be. Text and code blocks are never run.${example} Do not print the code you intend to run.${escape}`;
            if ((n ?? 1) >= 3) return base + '\n\nThis is the THIRD reminder. Use the native JSON function-calling schema provided in your tools list — emit a structured tool call, NOT text or code blocks. If you cannot determine the right tool or arguments, declare BLOCKED: <reason>.';
            if ((n ?? 1) >= 2) return base + '\n\nIMPORTANT: Text you write is NEVER executed, including code blocks and JSON snippets. To run a command, emit a native function call using the tools schema in your system context.';
            return base;
        },
    },


    {   // Degenerate/garbled output — repetitive sequences and stray artifact tags.
        // Covers single-character repetition (陪着陪着陪着… at temperature 0), unclosed
        // think tags (</thinking leaked as final answer), and other zero-value output.
        // Long enough to matter, low unique-char count → deterministic fail; ambiguous
        // cases (e.g. code dumps with few distinct tokens) escalate to the LLM.
        // NOTE: re_fail must use \S (non-whitespace) for the repetition check — markdown
        // table column padding can produce 25+ consecutive spaces (fg-chat-2026-08-15-11-27-50:
        // "| **Models**                          |") which incorrectly triggers [\s\S]\1{24,},
        // sending good output to the LLM judge and starting a false COMPLETED-loop.
        name: 'gibberish_output', phase: 'pre-state', max: 3,
        re_pass: (t: any) => _isComplete(t)
            || t.trim().length < 40
            || new Set([...t.trim()].filter(c => !/\s/.test(c))).size > 3,
        re_fail: (t: any) => /(\S)\1{24,}/.test(t)
            || /<\/?(?:think|thinking)>?\s*$/i.test(t.trim())
            || /^\s*<\/?(?:think|thinking)>?\s*$/i.test(t),
        llmPrompt: 'The output below is either meaningful text or degenerate garbage (repetitive/repetitive/repetitive... loops, stray markup tags, or meaningless tokens). Does it look like degenerate/meaningless output that should be suppressed? Answer YES if it is degenerate garbage.',
        nudge: 'Your last response was degenerate output — repetitive text or artifact tags. Focus: call a tool or give a clear final answer. Do not repeat yourself.',
    },

    {   // No terminal state declared: model output contains no COMPLETED/BLOCKED declaration.
        // Fires post-state (after _handleTurnState returns fallthrough) so it does not
        // conflict with pre-state pseudo_tool_call or the completion gate.
        // onFire is intentionally a no-op: ps.saved must never be overwritten by this check —
        // that was the 2026-07-16 regression (31db758: bare COMPLETED after saved answer was
        // overwritten by onFire(ps, '') and the turn finalized as "(no text response)").
        //
        // Director role is excluded: the director legitimately produces multi-step narration
        // turns between worker dispatches (synthesising results, planning next steps) and has
        // its own completion gate via the final COMPLETED token.  Forcing COMPLETED after
        // N text turns causes premature task termination before verification is complete —
        // confirmed as the primary driver of the v0.47→v0.50 SWE-Bench Lite regression (−6/36).
        // The exclusion is limited to workflowMode (headless runs, the task runner), whose outer
        // loop re-enters after a narration turn. Interactive chat also defaults to the director
        // role but has no outer loop: unchecked, mid-task narration ("Let me do…") after tool
        // calls ended the turn with the work half done (Cowork game build, 2026-09).
        name: 'missing_state_line', phase: 'post-state', max: 5,
        re_pass: (t: any) => _isComplete(t),   // already has COMPLETED/BLOCKED — pass
        re_fail: (t: any) => !_isComplete(t) && !(workflowMode && mainAgentRole?.name === 'director'),
        llmPrompt: '',                   // deterministic: no LLM judge needed
        nudge: (_text: string, _payload: any, n: number) => {
            if ((n ?? 1) >= 5) return 'You have written text five times in a row without a terminal state token. Declare COMPLETED: <answer> or BLOCKED: <reason> immediately — no further narration.';
            return 'Your response has no tool call and no state token. If work remains, make the next tool call now — describing it does nothing. Otherwise end with COMPLETED (task done) or BLOCKED: <reason> (cannot proceed without user input).';
        },
        // Save the answer text when this check fires so a subsequent bare "COMPLETED"
        // (the model's next reply after the state-token nudge) can be accepted without
        // requiring the answer to be repeated.  Uses _saveAnswer so an empty text arg
        // (e.g. from a reasoning-only step) cannot overwrite an already-saved answer.
        // Narration that announces a next action ("Let me check the update function:") is not an
        // answer — saving it made a later bare COMPLETED display it as the turn's result, 30 steps
        // after the fact (fg-chat 2026-09-27-08-44-35). ps.savedByStateLine marks the save so a
        // following tool step (the model carried on working) can drop it.
        onFire: async (ps: any, text: string) => {
            ps.lastWasNarration = await _isNarrationOnly(text);
            if (ps.lastWasNarration) return;
            const before = ps.saved;
            _saveAnswer(ps, text);
            if (ps.saved !== before) ps.savedByStateLine = true;
        },
    },
];
// Thin wrapper over the shared engine (step-validator.js): runs the band routing,
// then applies this loop's fail action — protocol bookkeeping + rendered nudge.
async function _validateStepOutput(text: string, ps: any, phase: string, taskGoal = ''): Promise<any> {
    if (typeof validateOutput !== 'function') return null;
    const vc = await validateOutput(text, _STEP_CHECKS, {
        phase,
        counters: (ps.checkFires ??= {}),
        llm: typeof callLLMComplete === 'function' ? callLLMComplete : null,
        ctx: taskGoal ? { taskGoal } : null,
    });
    if (!vc) return null;
    await vc.check.onFire?.(ps, text);
    // counters[name] is incremented by validateOutput before returning vc — pass it so
    // nudge functions can escalate their message on repeated fires.
    const _fireN = (ps.checkFires ??= {})[vc.name] ?? 1;
    return { name: vc.name, nudge: typeof vc.check.nudge === 'function' ? vc.check.nudge(text, vc.payload, _fireN, vc.toolName) : vc.check.nudge };
}




// ── Keyword-based tool pre-selection ─────────────────────────────────────────
// Matched against the first user message synchronously (no LLM call) in both
// WebUI and benchmarking paths to add context-relevant optional tools instantly.
const _KEYWORD_TOOL_MAP: Array<{ re: RegExp; tools: string[] }> = [
    { re: /\b(web search|search (the )?web|search online|google it|find online|latest news|current (events?|news|prices?)|trending|stock price|weather in)\b/i,
      tools: ['web_search'] },
    { re: /^search[\s.,!?]/i,   // bare "search" as a command at the start of a message
      tools: ['web_search'] },
    // Removed: "look up / find out / what is / who is / where is / …" — these question-word
    // patterns are far too broad and fire on ordinary task phrasings that have no web-search
    // intent (e.g. "What is the output of …", "Who is the author in this repo").  The
    // explicit-intent patterns above and below cover legitimate web-search triggers.
    { re: /\b(research|deep.dive|investigate|comprehensive (analysis|review|report|summary)|multiple sources|literature review|survey)\b/i,
      tools: ['deep_research', 'web_search'] },
    { re: /\bhttps?:\/\/|\b(fetch (the )?url|make (an? )?api (call|request)|call (the )?api|scrape|crawl)\b/i,
      tools: ['fetch_url'] },
    { re: /\b(arxiv|pubmed|academic papers?|research papers?|scholarly|bibliography|journal article)\b/i,
      tools: ['academic_search', 'web_search'] },
    { re: /\b(npm|pypi|pip install|npm install|find (a |the )?package|which (library|package)|node module)\b/i,
      tools: ['package_search'] },
    { re: /\b(run (the )?tests?|execute (the )?(script|code|command)|bash script|shell command|compute|calculate|pytest|npm test|run npm)\b/i,
      tools: ['execute_code'] },
    { re: /\b(generate (an? )?(image|picture)|draw (a |an )?|create (an? )?(image|illustration)|stable diffusion|dall.?e)\b/i,
      tools: ['generate_image'] },
    { re: /\b(git (status|diff|log|commit|branch|merge|stash|rebase|show|blame|add)|pull request|git history)\b/i,
      tools: ['run_git'] },
    { re: /\b(documentation for|docs for|api docs|library docs|context7)\b/i,
      tools: ['context7_docs'] },
];

// Returns tool names that keyword-match taskText, filtered to enabled tools.
// Uses ignoreRole=true so specialist tools (ast_query, deep_research, fetch_url, …)
// are reachable even when the active role doesn't include them in its baseline set.
// The role floor is enforced at payload-build time by activeTools() in callOAI.
function _keywordMatchTools(taskText: string): string[] {
    const allActive = new Set((activeTools(false, null, true) as any[]).map((t: any) => t.name));
    const matched = new Set<string>();
    for (const { re, tools } of _KEYWORD_TOOL_MAP) {
        if (re.test(taskText)) for (const t of tools) if (allActive.has(t)) matched.add(t);
    }
    return [...matched];
}


// ── Exported tool-classify entry points ───────────────────────────────────────

// Applied at first-message time: adds keyword-matched tools into the Director's additions set.
// activeTools() treats these as extensions to the role ceiling — they add out-of-ceiling
// specialist tools (web_search, fetch_url, …) when the task clearly needs them.
function applyKeywordToolFilter(taskText: string, session?: AgentSession): void {
    if (!taskText) return;
    const _s = session ?? defaultSession;
    const extras = _keywordMatchTools(taskText);
    if (!extras.length) return; // no matches — leave additions set unchanged
    if (_s._toolFilter === null) _s._toolFilter = new Set();
    for (const t of extras) _s._toolFilter?.add(t);
}

/** The chat's history is written mid-turn too; a failed write is logged, never thrown into the turn. */
function _saveHistoryQuiet(): void {
    try { (globalThis as any).saveHistory?.(); } catch (e: any) { console.warn('[history] saving the chat failed:', e?.message ?? e); }
}

/** Sentinel returned by _handleTextOnlyStep; caller translates to runTurn control flow. */
type StepAction =
    | { do: 'return'; value: string }   // return value from runTurn
    | { do: 'continue' }                // continue the step loop
    | { do: 'retry' };
/** What the step knows when its tool results are in: the nudges to emit, in priority order, are decided from these. */
interface ResultNudgeInput { _stepsLeftNudge: any; _cycleNudge: any; stuckNudge: any; envFailNudge: any; replaceFailNudge: any; rewriteNudge: any; consecutiveToolFails: number; _failedThisStep: boolean; results: any[]; _repeatedNames: string[]; _droppedCalls: number; _badArgCalls: string[]; _hasEmptyCode: boolean; _nudge: (text: any) => any }

// ── Post-results nudges ─────────────────────────────────────────────────
function _emitResultNudges(ctx: TurnCtx, n: ResultNudgeInput): void {
    const { _stepsLeftNudge, _cycleNudge, stuckNudge, envFailNudge, replaceFailNudge, rewriteNudge, consecutiveToolFails, _failedThisStep, results, _repeatedNames, _droppedCalls, _badArgCalls, _hasEmptyCode, _nudge } = n;
    if (_stepsLeftNudge)                   ctx._emitNudge('steps_left', _nudge(_stepsLeftNudge));
    if (_cycleNudge)                       ctx._emitNudge('dup_cycle', _nudge(_cycleNudge));
    // stuck_detected: 3 consecutive identical full-result signatures — the model is in a
    // genuine loop with no new information. Nudge only: the nudge offers answering or BLOCKED,
    // both text replies, so forcing a tool call (tool_choice 'required') would rule them out
    // and leave repeating the call as the only move. The repeat guard ends real loops.
    // Do NOT _gracefulSynthesis here: for SWE tasks !_editsThisRun is true throughout the
    // entire exploration phase, so early termination kills tasks that would have recovered.
    else if (stuckNudge)                  ctx._emitNudge('stuck_detected', _nudge(stuckNudge));
    else if (envFailNudge)                ctx._emitNudge('env_failure', _nudge(envFailNudge));
    else if (consecutiveToolFails >= 5 && _failedThisStep) ctx._emitNudge('tool_failures', _nudge('Multiple consecutive tool calls are failing. Diagnose the root cause before retrying, or end with BLOCKED: if you cannot proceed.'));
    else if (replaceFailNudge)            ctx._emitNudge('replace_fail', _nudge(replaceFailNudge));
    else if (rewriteNudge)                ctx._emitNudge('rewrite_loop', _nudge(rewriteNudge));
    if (!stuckNudge) {
        const _errRes = results.filter(r => r.result?.error || (r.result?.exit_code != null && r.result.exit_code !== 0 && !(r.name === 'execute_code' && isNegativeProbe(r.args, r.result))));
        // Rate-limit: skip on the first error in a burst (the [TOOL ERROR] prefix in history
        // already carries the signal). Fire only on the 2nd+ consecutive error, and stop at 5+
        // where tool_failures (the escalation path at :1073) already fired.
        if (_errRes.length && consecutiveToolFails >= 2 && consecutiveToolFails < 5) {
            const _errParts = _errRes.map(r => r.result?.error
                ? `${r.name}: ${errorLine(r.result.error)}`
                : `${r.name}: exit_code=${r.result.exit_code}`);
            ctx._emitNudge('tool_failure', _nudge(`Tool error(s) — ${_errParts.join('; ')}. Fix before declaring COMPLETED.`));
        }
    }
    if (_repeatedNames.length)            ctx._emitNudge('tool_repeat', _nudge(`You repeated tool call(s) you already made this turn: ${_repeatedNames.join(', ')}. Here are the cached results — no need to re-execute, move forward.`));
    if (_droppedCalls) ctx._emitNudge('calls_capped', _nudge(`Only the first ${MAX_CALLS_PER_STEP} tool calls of your last reply ran; the last ${_droppedCalls} ${_droppedCalls > 1 ? 'were' : 'was'} dropped and has no result. Send ${_droppedCalls > 1 ? 'them' : 'it'} again, in a smaller batch (review of 73d5912).`));
    if (_badArgCalls.length) {
        ctx._emitNudge('bad_args', _nudge(`The arguments of your ${_badArgCalls.join(', ')} tool call(s) were not valid JSON, or arrived damaged (stray <|"|> markers, or code, in the argument names: a string value was closed with a backtick or the wrong marker, so the rest of the call was read as names) — they were executed with missing or EMPTY arguments and their errors reflect that, not the tool itself. Re-emit each call with plain JSON arguments: every value a normal JSON string in double quotes, no <|"|> markers, no backticks around values.`));
        ctx._forceToolCall = true;
    }
    if (_hasEmptyCode)        ctx._emitNudge('empty_code', _nudge('execute_code was called with no code argument. Provide the code as: {"code": "...", "language": "bash"}.'));
}

// State of one runTurn call that the functions lifted out of it read or write; runTurn keeps everything else local.
interface TurnCtx {
    _forceCompact: boolean;
    _dupSeen: Map<string, number[]>;
    _repeatCache: Map<any, any>;
    _s: AgentSession;
    placeholder: RenderAdapter;
    activeEndpoint: any;
    ps: { finalCheck: number; cont: number; saved: any; substCheck: number; checkFires: Record<string, number>; scratchOnlyCheck?: number; inventedDataCheck?: number; noEditCheck?: number; verifCheck?: number; savedByStateLine?: boolean; lastWasNarration?: boolean; emptyBodyCount?: number; _lastCompactionStep?: number; _postCompactionTurns?: number; brokenCallRetries?: number; textCutoffRetries?: number; envConfigCheck?: number; envConfigAt?: number; };
    oaiMaxTokens: any;
    turn: TurnState;
    resultHashes: any[]; consecutiveToolFails: number; _envFailSig: string; _envFailCount: number; _envFailTotal: number;
    _toolPauses: Map<string, number>;   // tool → last step it is paused for
    _pauseCount: Map<string, number>;   // tool → how many times it has been paused this turn
    _repeatGuard: any; _stuckCallSigs: string[]; _rewrites: any; _syntaxSeen: Map<string, { since: number; reminded: number }>;
    _lastInputTokens: number;
    _lastInputModel: string;          // the model that reported _lastInputTokens: counts of different tokenizers are not compared
    _ratioLogged: boolean;
    _lastInputHistLen: number;
    _lastHistoryLen: number;
    _lastEstTokens: number;
    _lastMaxTokensSent: number;
    _loopMax: number;
    _emitNudge: (name: string, entry: any, opts?: any) => void;
    _forceToolCall: boolean;
    _execsThisRun: boolean;
    _editedPaths: Set<string>;
    _shellWrites: Set<string>;
    _editsThisRun: boolean;
    _editEvents: number;
    _stateChanged: boolean;
    _verif: ReturnType<typeof newVerification>;
    _shellCmds: string[];
    _oaiAdapter: { pushNudge: (text: any) => void; spliceReminder: (alsoReply: boolean) => boolean; spliceFromSecondLast: (count: any) => void; histLen: () => number; };
    _stepCount: number;
    _promptRejected: boolean;
    _overflowStreak: number; _droppedCalls: number;
    _reminderSeq: number | undefined; _nudgeFn: (text: any) => any;
    _emptyFsNudged: boolean; _emptyListTargets: Map<string, number>; _stubStreak: number; _cycleNudged: boolean;
    _outerFailStreak: number; _cutOffStreak: number; _emptyStreak: number; _stallStreak: number; _compactStreak: number; _rejectedStreak: number; _last400Key: string;
}

// ── Compaction inner function ───────────────────────────────────────────
// Called when the token budget is full.  Compacts history and re-injects any pending nudge.
async function _doCompact(ctx: TurnCtx, step: number): Promise<void> {
    ctx._forceCompact = false;
    ctx._dupSeen.clear();   // stubs point at earlier copies; after compaction those are gone
    // The same holds for "Already read" notes, refusals of repeated reads and replayed identical calls: the read they point to was
    // summarised away, so the model re-asked for a file it no longer had and was told it had it (fg-chat 2026-10-23: three times).
    resetSeenReadFiles(); ctx._repeatCache.clear(); _readLedgers.delete(ctx._repeatCache);
    // Capture any pending nudge so it can be re-injected if compaction drops it.
    const _lastPre = _histR(ctx._s).at(-1);  // read from session
    const _pendingNudge = (_lastPre?.role === 'user' && typeof _lastPre.content === 'string' && _lastPre.content.startsWith('<nudge>'))
        || (_lastPre?.role === 'system' && typeof _lastPre.content === 'string')
        ? _lastPre : null;
    convoLogTurn({ type: 'history_snapshot', history: _histR(ctx._s).slice() });
    // Snapshot the session surface BEFORE compaction, so the compacted history can shadow it.
    const _evtSessC = _getEvtSession(ctx._s);
    const _preSurfC = _evtSessC ? [..._evtSessC.surface] : null;
    const _effectiveForCompact = _evtSessC ? _evtSessC.deriveMessages() : undefined;
    // Main loop's last request (system prompt + tools as sent) → compaction request shares its prefix.
    const _compacted = await compactHistory(ctx.placeholder, ctx.activeEndpoint, ctx._s, _effectiveForCompact, _lastMainRequest);
    // A compaction that was stopped returns the history it was given: nothing was compacted, so nothing is mirrored (mirroring it again re-compacted a surface that already held
    // a summary) and the counters of what the model has seen stay as they are (L7).
    if (_compacted === _effectiveForCompact || activeAbortController?.signal?.aborted) return;
    // Shadow the old surface events with the summary + tail items.
    if (_evtSessC && _preSurfC && _preSurfC.length > 1) {
        _mirrorCompactionToSession(_evtSessC, _preSurfC, _compacted);
    }
    ctx.ps._lastCompactionStep = step;
    ctx.ps._postCompactionTurns = 2;
    // Re-inject the nudge if compaction dropped it from the tail (rare safety net —
    // pending nudge is always the last message and thus always in the tail, so the
    // mirror already handles it in the common case; this fires only on unusual tail gaps).
    // deriveMessages() returns new objects on every call, so compare by content.
    if (_pendingNudge) {
        const _lastAfter = _histR(ctx._s).at(-1);
        const _nudgeStillPresent = typeof _lastAfter?.content === 'string' &&
            typeof _pendingNudge.content === 'string' &&
            _lastAfter.content === _pendingNudge.content;
        if (!_nudgeStillPresent && typeof _pendingNudge.content === 'string') {
            // System-role nudges (NVIDIA) must be wrapped in <nudge> before storing
            // as user/message — matches the _emitNudge pattern.
            const _reInjectContent = _pendingNudge.role === 'user'
                ? _pendingNudge.content
                : `<nudge>${_pendingNudge.content}</nudge>`;
            _addUserMessage(ctx._s, _reInjectContent);
        }
    }
    ctx.oaiMaxTokens = null;
    ctx._lastInputTokens = 0;
    ctx._lastInputHistLen = 0;
    ctx._lastHistoryLen  = 0;
    ctx._lastEstTokens   = 0;
    // After compaction the model has lost context — re-reading files it previously
    // read is legitimate, not a repeat. Clear the cache so tool_repeat doesn't fire
    // for calls the model genuinely needs to redo.
    // (The block that re-injected the last-read file contents here iterated _repeatCache after it was cleared at the top of this function, so it never ran after 05a4b1a (deep review F03); removed.)
    ctx._repeatCache.clear();
    // The overlapping-read ledger is keyed by this same Map object, so clear() alone kept it:
    // v0.56 refused 19 reads (6 SWE tasks) of lines whose only copy had been compacted away.
    _readLedgers.delete(ctx._repeatCache);
    // After compaction the context window is fresh — the prelude guidance that was
    // injected on earlier turns is gone.  Re-enable those skills by removing them
    // from _reactiveFired so buildTriggeredGuidance re-injects them on the next turn.
    // currentTurnSkills holds the skills triggered at the start of this turn and
    // accurately tracks what was prelude-injected.  Reactive/event-driven skills
    // (triggered mid-turn by tool failures etc.) stay deduplicated — they'll re-fire
    // if their trigger condition occurs again in the fresh context.
    for (const skill of currentTurnSkills) _reactiveFired.delete(skill);
}

// ── Text-only step inner function ─────────────────────────────────────────
// Called when the model returns text with no tool calls.
// All control-flow exits (return / continue / step--+continue) are returned
// as StepAction sentinels so the caller can drive the outer for-loop.
async function _handleTextOnlyStep(ctx: TurnCtx, 
    textContent: string, usage: any, step: number,
    thinkTask: any,
    nudge: (text: string) => any,
): Promise<StepAction> {
    // Output at the max_tokens callOAI actually sent (set on every response) → truncated.
    if (ctx._lastMaxTokensSent > 0 && (usage?.completion_tokens ?? 0) >= ctx._lastMaxTokensSent * _TOKEN_FILL_RATIO && step < ctx._loopMax - 1 && (ctx.ps.textCutoffRetries ?? 0) < 2) {
        ctx.ps.textCutoffRetries = (ctx.ps.textCutoffRetries ?? 0) + 1;   // a reply that fills the limit and still ends normally is discarded twice a turn, not for ever: no step is counted while it repeats (harness review 1.3)
        thinkTask.append('\n[output cut off at token limit — discarding response, compacting before retry]\n', 'error');
        // tombstone the last assistant event so deriveMessages() excludes it.
        _replaceLastAssistantSurface(ctx._s, step, _m => ({ role: 'assistant', content: null }), 'pop-tombstone');
        ctx._forceCompact = true;
        return { do: 'retry' };  // caller: step--; continue
    }
    // Native tool-call markup that no parser could turn into a call (Gemma's
    // `thought<tool_call|>`, or a call cut off mid-arguments): nothing ran, and it is not an
    // answer. Ending the turn on it cost v0.58 requests-1142 (a 2-step first turn, then a blind
    // 54-step continuation). Drop the reply and ask for the call again, up to 3 times a turn.
    if (_BROKEN_CALL_RE.test(textContent) && (ctx.ps.brokenCallRetries ?? 0) < 3 && step < ctx._loopMax - 1 && !softStopPending) {
        ctx.ps.brokenCallRetries = (ctx.ps.brokenCallRetries ?? 0) + 1;
        thinkTask.append('\n[tool call arrived as unparseable text — asking again]\n', 'warn');
        _replaceLastAssistantSurface(ctx._s, step, _m => ({ role: 'assistant', content: null }), 'pop-tombstone');
        ctx._emitNudge('broken_tool_call', nudge('Your last reply was a tool call written as text (tool-call markup in the message), so nothing ran. Send it again as a proper tool call.'));
        ctx._forceToolCall = true;
        return { do: 'continue' };
    }
    // Generic step-output validation, pre-state phase: deterministic gates first,
    // minimal LLM yes/no for what regexes can't decide (see _STEP_CHECKS).
    const _task = _originalTask(_histR(ctx._s));
    const _taskGoal = _task.slice(0, 4000);
    // Run validation even on COMPLETED responses so pseudo-calls embedded
    // alongside COMPLETED are caught before the session terminates.
    // re_pass in pseudo_tool_call fast-exits for clean COMPLETED (no LLM call).
    if (step < ctx._loopMax - 1 && !softStopPending && !(ctx.ps._postCompactionTurns ?? 0)) {
        const vc = await _validateStepOutput(textContent, ctx.ps, 'pre-state', _taskGoal);
        if (vc) {
            thinkTask.append(`\n[validation: ${vc.name} — nudging]\n`, 'warn');
            ctx._emitNudge('step_validation', nudge(vc.nudge));
            // Block (force rework) only on the first fire AND when no prior
            // execute_code has yet succeeded this turn. After a correct state
            // exists, blocking causes models to rework right answers into wrong
            // ones (T3.3/T3.7: step_validation block→warn when prior result passed).
            // A response that is nothing but the pseudo-call has no answer to rework: falling
            // through returned `read_file("game.js")` as the turn's final text (glm5.3-flash,
            // 2026-09-29). Always retry those; the check's max caps the loop.
            const _svFirstFire = ((ctx.ps.checkFires?.[vc.name] ?? 0) <= 1);
            if ((_svFirstFire && !ctx._execsThisRun) || (vc.name === 'pseudo_tool_call' && _isBarePseudoCall(textContent))) {
                ctx._forceToolCall = true;
                return { do: 'continue' };
            }
            // Advisory mode: nudge in history, model not forced to loop.
        }
    }
    // One-shot checks at COMPLETED (scratch-only edits, failed check, invented data, test-environment
    // edits, no edit on an edit task, no change on a fix task) and at a BLOCKED on a fix task with nothing
    // tried: completion-gates.ts, tried in a fixed order. Each gate checks for itself whether it applies to
    // a BLOCKED reply (all but blocked_untried_fix do not).
    const _gateContext = () => {
        const _firstUser = _histR(ctx._s).find((m: any) => m.role === 'user' && typeof m.content === 'string');
        return {
            text: textContent, step, loopMax: ctx._loopMax, softStopPending, ps: ctx.ps, toolSteps: ctx._stepCount,
            editedPaths: ctx._editedPaths, shellWrites: ctx._shellWrites, editsThisRun: !!ctx._editsThisRun, editEvents: ctx._editEvents,
            stateChanged: ctx._stateChanged, verification: () => verificationVerdict(ctx._verif),
            reactiveFired: _reactiveFired,
            firstUserText: _firstUser?.content ?? '', task: _originalTask(_histR(ctx._s)), request: _latestRequest(_histR(ctx._s)),
            editRequired: taskPolicy.editRequired(), changeRequired: taskPolicy.changeRequired(), gradedTestIds: () => taskPolicy.gradedTestIds(_task),
            isScratchPath, brokenFiles: brokenFileReport, hasTool: _callerHasTool(null), shellCommands: ctx._shellCmds,
            planning: typeof getMode === 'function' && getMode() === 'cowork' && (() => { const calls = _histR(ctx._s).flatMap((m: any) => m.tool_calls || []); return calls.some(writesTaskFile); })(),
            noCriteria: async () => { const out: string[] = []; for (const f of await agentListFiles().catch(() => [])) { const p = f.name; if (/^(?:local\/)?fg-tasks\/\d+-/.test(p)) { try { if (lacksCriteria(await agentReadFile(p))) out.push(p); } catch {} } } return out; },
            taskText: async () => { try { let t = ''; for (const f of await agentListFiles()) if (/^(?:local\/)?fg-tasks\/\d+-/.test(f.name)) t += (await agentReadFile(f.name)).toLowerCase() + '\n'; return t; } catch { return ''; } },
            taskIds: async () => typeof getMode !== 'function' || getMode() !== 'cowork' ? null : new Set((typeof agentListFiles === 'function' ? await agentListFiles().catch(() => []) : []).map((f: any) => /^(?:local\/)?fg-tasks\/0*(\d+)-/.exec(f.name)?.[1]).filter(Boolean) as string[]),
        };
    };
    // The last step cannot act on a nudge, so the gates run report-only there: a COMPLETED that would have been bounced is on record (console and metrics) instead of silently passing (ZE16).
    const _lastStep = step >= ctx._loopMax - 1;
    if (_isComplete(textContent) && _lastStep && !softStopPending) {
        try {
            const _late = await runCompletionGates({ ..._gateContext(), reportOnly: true });
            if (_late) { console.warn(`[completion-gates] ${_late.name}: the last step declared COMPLETED, reported not bounced`); try { if (typeof metricsNote === 'function') metricsNote({ type: 'late_completion_gate', name: _late.name }); } catch {} }
        } catch { /* a report must not end the turn */ }
    }
    if (_isComplete(textContent)) {
        const _gate = await runCompletionGates(_gateContext());
        if (_gate) {
            if (!_BLOCKED_DECLARATION_RE.test(textContent)) _saveAnswer(ctx.ps, textContent);   // a bounced BLOCKED is not an answer
            ctx._emitNudge(_gate.name, nudge(_gate.text));
            if (_gate.force) ctx._forceToolCall = true;
            return { do: 'continue' };
        }
    }
    // Completion gate: context-dependent rules (trigger_on_completion in skills.js)
    // fire once when the model first declares completion. _reactiveFired dedup in
    // completionGateGuidance makes this a single bounce per turn.
    // _editsThisRun guard: skip gate entirely for data-query tasks (no file writes) —
    // gate re-checks cause models to second-guess correct answers (v0.33 db/10).
    if (_isComplete(textContent) && step < ctx._loopMax - 1 && !softStopPending
        && ctx._editsThisRun && ctx.ps.finalCheck < 1) {
        const _blocked = _BLOCKED_DECLARATION_RE.test(textContent);
        let _gate = completionGateGuidance(ctx._editsThisRun, _blocked);
        // Benchmark runs only (task-policy.ts): when the task text lists graded tests, require them to pass before
        // COMPLETED. Fires once per session (_reactiveFired dedup); skipped when blocked.
        let _hasGradedTest = false;
        if (!_blocked && ctx._editsThisRun) {
            const _ftpMsg = taskPolicy.completionDirective(_task, _reactiveFired);   // _task: guidance examples (e.g. `pytest tests/test_foo.py`) excluded
            if (_ftpMsg) {
                _hasGradedTest = true;
                _gate = _gate ? `${_gate}\n\n${_ftpMsg}` : `~~~guidance\n${_ftpMsg}\n~~~`;
            }
        }
        if (_gate) {
            _saveAnswer(ctx.ps, textContent); ctx.ps.finalCheck++;
            ctx._emitNudge('completion_gate', nudge(_gate));
            if (_hasGradedTest) ctx._forceToolCall = true;  // checklist path: advisory only
            return { do: 'continue' };
        }
    }
    // graded_test re-fire: gate already fired once; model declares COMPLETED again.
    // Check the most recent pytest tool result — if tests still failing (or never ran),
    // inject another bounce. Cap at ps.finalCheck < 3 (two re-fires after the first).
    if (_isComplete(textContent) && step < ctx._loopMax - 1 && !softStopPending
        && ctx._editsThisRun && ctx.ps.finalCheck >= 1 && ctx.ps.finalCheck < 3 && _reactiveFired.has('graded_test')) {
        const _retryMsg = taskPolicy.retryDirective(_histR(ctx._s), _task);
        if (_retryMsg) {
            _saveAnswer(ctx.ps, textContent); ctx.ps.finalCheck++;
            ctx._emitNudge('completion_gate', nudge(`~~~guidance\n${_retryMsg}\n~~~`)); ctx._forceToolCall = true;
            return { do: 'continue' };
        }
    }

    // Declared turn state (COMPLETED / BLOCKED)
    const _ts = await _handleTurnState(textContent, step, ctx.ps, ctx._oaiAdapter, ctx._loopMax);
    if (_ts.kind === 'return')   return { do: 'return', value: _ts.text as string };
    if (_ts.kind === 'continue') return { do: 'continue' };

    // (A "premature BLOCKED" bounce used to sit here. It could not run: _handleTurnState accepts a
    // "BLOCKED: <reason>" line as a terminal reply and returns above. It was removed rather than
    // moved ahead of that call: no v0.70 run ended on a declared BLOCKED without a tool call.)
    // Post-state validation: in workflowMode (no user to ask), any non-terminal text
    // reply is a stall — nudge the model to declare COMPLETED/BLOCKED.
    // Also fires in agentic mode (_stepCount > 0: at least one tool call has already
    // run this turn). After any tool call the model is mid-task — text-only without a
    // terminal state is "Thought without Action" and must be nudged even in interactive chat.
    // Also covers empty reasoning-only responses (completion_tokens > 0 but no visible
    // text): always retry regardless of workflowMode, and pop the null assistant message
    // so it doesn't pollute later turns as a "(no text response)" placeholder.
    const _isEmptyReasoning = !textContent.trim() && (usage?.completion_tokens ?? 0) > 0;
    // Agentic mode: at least one tool ran this turn, so we are mid-task even in interactive chat.
    // A text-only response at this point is "Thought without Action" and must be nudged.
    const _isAgenticMode = ctx._stepCount > 0;
    if ((_isEmptyReasoning || ctx._s.workflowMode || _isAgenticMode) && step < ctx._loopMax - 1 && !ctx._s.softStopPending
        && !(ctx.ps._postCompactionTurns ?? 0)) {
        const vcPost = await _validateStepOutput(textContent, ctx.ps, 'post-state', _taskGoal);
        if (vcPost) {
            thinkTask.append(`\n[validation: ${vcPost.name} — nudging]\n`, 'warn');
            // An empty-reasoning reply (null content) needs no removal: deriveMessages() already
            // excludes content:null assistant entries (session.ts), so callOAI never sees it.
            ctx._emitNudge('step_validation', nudge(vcPost.nudge));
            // Narration announcing its next action ("Let me write the game.js file now.")
            // means the model intends a tool call but keeps emitting text — the reminder
            // alone looped five times in a Cowork run. Force the call it announced.
            // ps.lastWasNarration: the narration_only verdict set by missing_state_line's onFire.
            if (vcPost.name === 'missing_state_line' && ctx.ps.lastWasNarration)
                ctx._forceToolCall = true;
            return { do: 'continue' };
        }
    }
    // Empty final text — recover the last substantive response instead of
    // returning nothing (an empty return scores as an empty answer downstream).
    if (!textContent.trim() && ctx.ps.saved?.trim()) return { do: 'return', value: _stripTerminal(ctx.ps.saved) };
    // Nothing to recover and the model billed tokens for a reply with no visible text, through every nudge: say that the turn stopped, not nothing at all.
    if (_isEmptyReasoning && !ctx._s.softStopPending) return { do: 'return', value: await _gracefulSynthesis('the model kept replying with no visible text', '', ctx.turn) };
    // Set blocked token BEFORE stripping: _stripTerminal removes "BLOCKED:" so
    // the caller (agent-core.ts) cannot detect a genuine BLOCKED declaration from
    // the stripped finalText alone. Mirror the _lastTurnDoneToken pattern for COMPLETED.
    if (_BLOCKED_DECLARATION_RE.test(textContent)) setLastTurnBlockedToken(true);
    return { do: 'return', value: _stripTerminal(textContent) };
}
                  // step-- then continue (token-cutoff discard)

// What one step's tool results changed: edits, shell writes, state changes, verification, the closing-turn `edited` flag.
function _noteStepEdits(ctx: TurnCtx, results: Array<{ name: string; args: any; result: any }>): void {
    if (results.some(r => CONTENT_ARG_TOOLS.has(r.name) && !r.result?.error && !String(r.result?.path ?? '').startsWith('fg-tasks/')))
        ctx._editsThisRun = true;
    // What workers committed is an edit of this run too (codex R786, R787).
    if (!ctx._editsThisRun && results.some(r => r.name === 'run_workers' && !r.result?.error && (r.result?.agents ?? []).some((a: any) => _appliedWrites(r.result, a).some((p: string) => !p.startsWith('fg-tasks/')))))
        ctx._editsThisRun = true;
    // Also set _editsThisRun when execute_code writes workspace files (Director-role benchmarks
    // have no write_file, so the gate only fires if bash/python wrote files — detected via
    // files_written populated by nativeExec's pre/post filesystem snapshot in headless-runner.ts).
    if (!ctx._editsThisRun && results.some(r =>
        r.name === 'execute_code' && !r.result?.error && (r.result?.exit_code ?? 0) === 0
        && Array.isArray(r.result?.files_written) && r.result.files_written.length > 0))
        ctx._editsThisRun = true;
    for (const r of results) if (r.name === 'execute_code' && !r.result?.error && (r.result?.exit_code ?? 0) === 0)
        { for (const p of shellWritePaths(String(r.args?.code ?? ''))) ctx._shellWrites.add(p); if (String(r.args?.language ?? 'bash') === 'bash') ctx._shellCmds.push(String(r.args?.code ?? '')); }
    if (!ctx._stateChanged) ctx._stateChanged = results.some(r => r.name === 'execute_code' && !r.result?.error && (r.result?.exit_code ?? 0) === 0
        && String(r.args?.language ?? 'bash') === 'bash' && taskPolicy.changesState(String(r.args?.code ?? '')));
    noteVerification(ctx._verif, { toolCalls: results.map(r => ({ name: r.name, args: r.args, result: r.result })) });
    // Which files changed this run — for the scratch-only completion check.
    for (const r of results) {
        if (r.result?.error) continue;
        if (r.name === 'write_file' || r.name === 'replace_in_file' || r.name === 'append_file') {
            const p = r.result?.path ?? r.args?.path;
            if (p && !String(p).startsWith('fg-tasks/')) ctx._editedPaths.add(String(p));
        } else if (r.name === 'apply_patch') {
            for (const m of String(r.args?.patch ?? r.args?.diff ?? '').matchAll(/^\+\+\+ (?:b\/)?(\S+)/gm))
                if (m[1] !== '/dev/null') ctx._editedPaths.add(m[1]);
        } else if (r.name === 'execute_code' && (r.result?.exit_code ?? 0) === 0 && Array.isArray(r.result?.files_written)) {
            for (const p of r.result.files_written) ctx._editedPaths.add(String(p));
        } else if (r.name === 'run_workers') {
            // What workers committed is a change of this run as much as the director's own edit: the invented-data gate looks at this set (codex R661).
            for (const a of r.result?.agents ?? []) for (const p of _appliedWrites(r.result, a)) if (!p.startsWith('fg-tasks/')) ctx._editedPaths.add(p);
        }
    }
    if (results.some(r => !r.result?.error && (r.name === 'run_workers' || r.name === 'write_file'
        || r.name === 'replace_in_file' || r.name === 'append_file' || r.name === 'apply_patch'
        || (r.name === 'execute_code' && Array.isArray(r.result?.files_written) && r.result.files_written.length))))
        ctx._editEvents++;
    // For directorLoop's closing turn: a project (non-scratch) file changed, by the director or a
    // worker. Repro/debug scripts alone don't make a fix worth finishing.
    if ([...ctx._editedPaths].some(p => !isScratchPath(p)) || results.some(r => r.name === 'run_workers'
        && (r.result?.agents ?? []).some((a: any) => _appliedWrites(r.result, a).some((p: string) => !isScratchPath(p)))))
        ctx.turn.stop.edited = true;
    // Track successful execute_code — feeds step_validation advisory mode.
    // A prior successful exec means the model can already use tools; further
    // step_validation fires should warn rather than block (T3.3/T3.7).
    if (results.some(r => r.name === 'execute_code' && !r.result?.error && (r.result?.exit_code ?? 0) === 0))
        ctx._execsThisRun = true;
}

// A reply that was cut off, filtered, stalled or empty is thrown as `isTruncated`, so the retry handler cycles the model pool like it does for a 429.
function _throwIfTruncated(msg: any): void {
    // Detect responses that need a retry — four triggers, all throw isTruncated
    // so _makeOAIRetryHandler cycles the model pool (same path as 429s/server errors).
    const _text = (typeof msg.content === 'string' ? msg.content : '').trim();
    const _fr   = (msg as any).finish_reason as string | null | undefined;
    // 1. Known retry-worthy finish_reason values (see _FR_* sets at module level).
    const _frTokenCap = _fr != null && _FR_TOKEN_CAP.has(_fr);
    const _frFiltered = _fr != null && _FR_FILTERED.has(_fr);
    const _frError    = _fr != null && _FR_ERROR.has(_fr);
    // 2. finish_reason null/missing: only fire when content is clearly mid-construction
    //    (dangling | for tables, open [ ( ` for fences/links) — avoids retrying
    //    providers that simply omit finish_reason on well-formed responses.
    const _DANGLING_RE = /[|(\[`]\s*$|```\w*\s*$|\|[ \t]*[*_~`#]+\s*$/;
    const _missingFR   = _fr == null && !msg.tool_calls?.length
        && _text.length > 0 && !_isComplete(_text) && _DANGLING_RE.test(_text);
    // 3. Legacy: very short content despite output tokens (blank/truncated start).
    //    Requires _text.length > 0 — empty text with completion_tokens is handled
    //    by _isEmptyReasoning in _handleTextOnlyStep, not by model cycling.
    // Only when the provider did not say the reply ended ("stop"): with a reasoning model
    // completion_tokens counts the reasoning, so a correct one-word answer ("PONG", "391") after
    // 200 reasoning tokens looked cut off and was retried until the turn gave up (real-model run).
    const _shortTrunc  = _text.length > 0 && _text.length < 20 && !/[.!?]/.test(_text)
        && (_fr == null || !_FR_STOP_OK.has(_fr))
        && !_isComplete(_text) && !msg.tool_calls?.length
        && (msg.usage?.completion_tokens ?? 0) >= 10;
    // 4. Completely empty response with no tool calls — provider swallowed the
    //    request (e.g. upstream 429 returned as an empty stream rather than an
    //    HTTP error). Token cap guard excluded: a real 0-token stop is not empty.
    //    Reasoning-only excluded (completion_tokens > 0): handled by _isEmptyReasoning.
    const _emptyResponse = !_text && !msg.tool_calls?.length && !_frTokenCap
        && !(msg.usage?.completion_tokens > 0);
    // 5. Tool call cut off at max_tokens. Streamed vLLM responses report
    //    finish_reason "tool_calls" and close the JSON, so only the token count
    //    shows it; executing it runs truncated code (v0.54: 40 such calls).
    const _toolCapHit = !!msg.tool_calls?.length && (msg as any)._maxTokens > 0
        && (msg.usage?.completion_tokens ?? 0) >= (msg as any)._maxTokens * _TOKEN_FILL_RATIO;
    // 6. Stream went silent mid-response and was cut (SSE idle timeout): the text is
    //    a fragment, and any tool call in progress was lost.
    const _frStalled = _fr != null && _FR_STALLED.has(_fr);
    if (_frTokenCap || _toolCapHit || _frFiltered || _frError || _frStalled || _missingFR || _shortTrunc || _emptyResponse) {
        const _truncReason = _frStalled ? 'stream_stalled:idle_timeout'
            : _toolCapHit ? `tool_call_cut_off:${msg.usage?.completion_tokens}`
            : _frTokenCap ? `finish_reason:${_fr}`
            : _frFiltered ? `finish_reason:filtered(${_fr})`
            : _frError    ? `finish_reason:error(${_fr})`
            : _missingFR  ? `finish_reason:missing,dangling:"${_text.slice(-20)}"`
            : _emptyResponse ? 'empty:no_content'
            : `short:"${_text}"`;
        // Do NOT call markTruncated here: the step stays 'running' so that
        // content from the retry attempt appends to the same step and is
        // visible, and complete() can close it as 'done' on success.
        // markTruncated is called in the outer catch if the whole pool is
        // exhausted and the error escapes withRetry.
        const _e: any = new Error(`TruncatedResponse(${_truncReason})`);
        _e.isTruncated = true;
        _e.truncReason = _truncReason;
        if (_frTokenCap || _toolCapHit) {
            // Head and tail of what was discarded, for the log: the text was in no log
            // before, so the cause of v0.59's 154 cut-offs (repetition? long code?)
            // couldn't be checked.
            const _args = (msg.tool_calls ?? []).map((t: any) => `${t.function?.name}(${t.function?.arguments ?? ''})`).join(' ');
            const _cut = `${_text}${_args ? ` ${_args}` : ''}`;
            _e.outputCapHit = { tokens: msg.usage?.completion_tokens ?? 0, toolCall: !!msg.tool_calls?.length, maxTokens: (msg as any)._maxTokens ?? 0,
                head: _cut.slice(0, 500), tail: _cut.length > 1000 ? _cut.slice(-500) : '',
                degenerate: (msg as any).degenerate ?? null };
        }
        if (_frFiltered) _e.isFiltered = true;
        if (_frStalled) _e.streamStalled = true;
        throw _e;
    }
}

// The model call failed after the retry layer gave up (or was aborted): choose what the step does next.
// Returns 'continue' (try the step again), { text } (end the turn with it), or throws.
async function _recoverFromCallError(ctx: TurnCtx, e: any, h: { thinkTask: any; stopped: () => boolean; abortSignal: AbortSignal | undefined; nudge: (text: any) => any; attended: () => boolean; epKey: string }): Promise<'continue' | { text: string }> {
    const { thinkTask, abortSignal, epKey: _epKey } = h;
    const _stopped = h.stopped, _nudge = h.nudge, _attended = h.attended;
        if (e.name === 'AbortError') {
            thinkTask.abort();
            // Exit cleanly when: the user pressed Stop (softStopPending), OR our own
            // AbortController was fired externally (signal.aborted — e.g. suspension
            // recovery calling stopNow(), which sets softStopPending=false before abort).
            // Without the signal.aborted check, a dead controller causes a ghost thinking
            // step: addThinkingTask() is called, then sleepInterruptible() immediately
            // throws (signal aborted), propagating the AbortError out of the catch block
            // instead of continuing the loop — cosmetically wrong and semantically confusing.
            if (_stopped()) return { text: '*(break)*' };
            // Genuine browser/network abort with a live signal — mobile radio sleep, iOS
            // backgrounding, network interface change. withRetry already retries these but
            // if one escapes the race, re-enter the turn loop without surfacing *(stopped)*.
            // No new thinking step here: the loop's next iteration makes its own, and one made here was never closed (it spun for ever).
            await sleepInterruptible(2_000, abortSignal);
            return 'continue';
        }
        // isTruncated escaped withRetry — the whole model pool is exhausted.
        // Close the step as truncated (it was kept 'running' across inner retries)
        // then continue the outer loop so the next iteration re-enters with a fresh step.
        if (e.isTruncated) {
            thinkTask.markTruncated?.(e.truncReason ?? 'pool_exhausted');
            // Output cut off at the token cap: the response was discarded (not executed, not in
            // history). Tell the model why before retrying, or it tends to repeat the runaway.
            if (e.outputCapHit) {
                const { tokens, toolCall, maxTokens, head, tail, degenerate } = e.outputCapHit;
                try { convoLogTurn({ type: 'cut_off', name: toolCall ? 'tool_call' : 'text', responseTokens: tokens, response: tail ? `${head}\n[…]\n${tail}` : head, ...(degenerate ? { degenerate } : {}) }); } catch {}
                // Below the step cap, the limit came from the context clamp: the context is
                // nearly full, so an unchanged retry is cut off again (v0.55: 46 in a row).
                if (!degenerate && maxTokens > 0 && maxTokens < _STEP_OUTPUT_CAP) ctx._forceCompact = true;
                // The same runaway repeated: each retry costs a full generation and the nudge is
                // not changing it (v0.66 InterCode Python apps_43: 13 cut-offs of 8,192 tokens used
                // the whole 600 s task timeout). Stop the turn instead.
                if (++ctx._cutOffStreak >= MAX_CUT_OFF_STREAK) return { text: await _gracefulSynthesis(`the response was cut off at the output limit ${MAX_CUT_OFF_STREAK} times in a row`, '', ctx.turn) };
                ctx._emitNudge('output_cut_off', _nudge(degenerate
                    ? `Your last response was stopped after about ${tokens} tokens because it had fallen into a loop (${degenerate}${toolCall ? ', in tool-call arguments' : ''}) and was discarded — nothing was executed. Write the next call short and specific: one command or request, no repeated terms, and your reasoning in the reply text, not in code comments.`
                    : `Your last response was cut off at ${tokens} tokens${toolCall ? ' while writing tool-call arguments' : ''} and was discarded — nothing was executed. ${toolCall
                        ? 'Keep code short and put your reasoning in the reply text, not in code comments. Split large outputs across several calls.'
                        // A plain-text answer has no calls to split across (a code-only task has no tools at all).
                        : 'Write the answer again as one complete, much shorter reply: only what was asked for, with no step-by-step reasoning and no comments inside code.'}`));
            }
            // withRetry already backed off (retry.ts EMPTY_REPLY_ATTEMPTS, same delays as any transient
            // failure). A whole round that still ends empty twice means the endpoint is not answering.
            // A stream that went silent three rounds in a row (a stall leaves withRetry at once, so a round is one try per model of the pool) is an endpoint that is not answering; it was asked again for ever (harness review M-1.1).
            if (e.streamStalled && ++ctx._stallStreak >= 3)
                return { text: await _gracefulSynthesis('the model stream stalled (no data) 3 rounds in a row', '', ctx.turn) };
            if (!e.outputCapHit && !e.streamStalled && ++ctx._emptyStreak >= _MAX_EMPTY_STREAK)
                return { text: await _gracefulSynthesis(`the model kept returning empty or cut-off replies (${e.truncReason ?? 'truncated'})`, '', ctx.turn) };
            return 'continue';
        }
        const _is429 = _isRateLimit(e.message, ctx.activeEndpoint ?? _defaultEndpoint());
        const _isErr = _isServerError(e.message);
        // Permanent configuration errors (model not found, no access) must not re-enter
        // the retry cycle — fall through to throw so the task fails fast with a clear message.
        // A custom/local endpoint that has answered 401/403/404 (retry.ts already gave it
        // CUSTOM_CLIENT_ERROR_ATTEMPTS tries) is refusing the key, the route or the model: another
        // step gets the same answer. Say so, instead of a stack of "Working" steps with no text.
        // A custom endpoint that keeps answering 400 to the same request (each escape here is already three tries): the same
        // request gets the same answer, so end the turn with the server's words, not an endless "all endpoints cooling" loop
        // (real-model run: a server refusing images was re-asked every 5 s for minutes). Overflow and image refusals have their own paths.
        // Only the SAME answer twice counts (digits ignored): vLLM also answers 400 under load for reasons that pass (speculative
        // decoding, grammar state), and those messages differ or stop; an identical refusal after six tries will not change.
        let _is400Again = false;
        if (isCustomEndpoint(ctx.activeEndpoint ?? _defaultEndpoint()) && /\bHTTP 400\b/.test(e.message || '')
                && parseContextOverflow(e) === null && !IMAGE_REFUSAL_RE.test(e.message || '')) {
            const _key = String(e.message || '').replace(/\d+/g, '#').slice(0, 160);
            ctx._rejectedStreak = _key === ctx._last400Key ? ctx._rejectedStreak + 1 : 1;
            ctx._last400Key = _key;
            _is400Again = ctx._rejectedStreak >= 2;
        }
        const _isPermanent = _is400Again || /does not exist|you do not have access|model not found|no such model/i.test(e.message || '')
            || (isCustomEndpoint(ctx.activeEndpoint ?? _defaultEndpoint()) && /\bHTTP (?:401|403|404|410)\b/.test(e.message || ''));
        // A model that takes no images (vLLM --language-model-only answers 400 "At most 0 image(s)"): the same request was re-sent
        // every few seconds with no end (real-model run). Remember it, say so, and resend with the image as a text note.
        if (/\bHTTP 400\b/.test(e.message || '') && IMAGE_REFUSAL_RE.test(e.message || '')) {
            const _key = `${(ctx.activeEndpoint ?? _defaultEndpoint()).provider}|${(ctx.activeEndpoint ?? _defaultEndpoint()).model}`;
            if (!modelRefusesImages(_key)) {
                markModelRefusesImages(_key);
                thinkTask.append(`\n[${_key}: this model does not accept images, sending the message without the image]\n`, 'error');
                thinkTask.abort(); return 'continue';
            }
        }
        if (ctx._forceCompact && parseContextOverflow(e) !== null) { thinkTask.abort(); return 'continue'; }
        const _oEp = ctx.activeEndpoint ?? _defaultEndpoint();
        if (_isPermanent) throw e;
        if ((_is429 || _isErr) && ++ctx._outerFailStreak > _MAX_OUTER_FAILS) throw e;   // the retry layer gave up this many times in a row: report it instead of starting its budget over
        // withRetry has marked this endpoint already when it gave up; a second mark would lengthen the cooldown it just set.
        const _alreadyCooling = getCooldownRemaining(`${_oEp.provider}|${_oEp.model}`) > 0;
        if (_is429) { if (!_alreadyCooling && !e.preFlight) _markCooldown(_oEp, e.retryAfterMs ?? null, e); }   // a proactive refusal set no cooldown on purpose (retry.ts)
        else if (_isErr) {
            // 4xx without a Retry-After header on custom/vLLM endpoints = transient
            // per-request state (e.g. vLLM spec-decode returning 400 under load,
            // xgrammar FSM rejection). Keep it short (3s) — a long cooldown would
            // serialize parallel tasks against a healthy server.
            // Cloud providers (mistral, groq, etc.) getting a 4xx means the API
            // rejected the request (wrong model ID, unsupported param, etc.) — use
            // the standard flat cooldown so they don't get hammered every 3 seconds.
            const _is4xx = (e as any).status >= 400 && (e as any).status < 500;
            if (_is4xx && !e.retryAfterMs && isCustomEndpoint(_oEp)) _markExactCooldown(_oEp, 3_000);
            else if (!_alreadyCooling) _markFlatCooldown(_oEp, e.retryAfterMs ?? null);
            // HTTP 400 from a cloud provider = permanent availability failure (free-tier
            // restriction, deprecated endpoint, etc.) — pause the model so it is skipped
            // in future turns but remains visible in the model table for the user to manage.
            if ((e as any).status === 400 && !isCustomEndpoint(_oEp) && !isProviderSide400(e.message)) {
                const _pauseKey = `${_oEp.provider}|${_oEp.model}`;
                if (typeof savePausedMainModels === 'function' && typeof getPausedMainModels === 'function') {
                    const _paused = getPausedMainModels();
                    if (!_paused.includes(_pauseKey)) {
                        savePausedMainModels([..._paused, _pauseKey]);
                        thinkTask.append(`\n[${_pauseKey}][paused: HTTP 400]\n`, 'error');
                    }
                }
            }
        }
        if (_is429 || _isErr) {
            // Recovery prefers the turn's tool format, as the inner retry handler does (fa91204#8), and takes a free model of the other format before it waits.
            const _fmtOf = (p: any, m: any) => { try { return getModelToolFormat(p, m); } catch { return 'openai'; } };
            const _sameFmt = (spec: string | null | undefined) => { const b = String(spec ?? '').indexOf('|'); return b < 0 || _fmtOf(String(spec).slice(0, b), String(spec).slice(b + 1)) === _fmtOf(_oEp.provider, _oEp.model); };
            const fb: any = ctx.turn.fallback ?? getRateLimitFallbackEndpoint();
            if (fb && `${fb.provider}|${fb.model}` !== `${_oEp.provider}|${_oEp.model}` && _sameFmt(`${fb.provider}|${fb.model}`)) {
                ctx.activeEndpoint = fb; ctx.turn.fallback = fb;
                thinkTask.setModel(modelFriendlyName(`${fb.provider}|${fb.model}`));
                thinkTask.append(`\n[${_epKey}][switching to ${fb.provider}|${fb.model}]\n`, 'error');
                thinkTask.abort(); return 'continue';
            }
            const curKey = `${_oEp.provider ?? getProvider()}|${_oEp.model}`;
            const _free = getActiveMainModelList().filter((k: string) => k !== curKey && _takesTools(k) && _unavailableMs(k) === 0);
            const next = _free.find(_sameFmt) ?? _free.find((k: string) => { const b = k.indexOf('|'); return _fmtOf(k.slice(0, b), k.slice(b + 1)) !== 'none'; });
            if (next) {
                ctx.activeEndpoint = specToEndpoint(next); ctx.turn.fallback = ctx.activeEndpoint;
                thinkTask.setModel(modelFriendlyName(next));
                thinkTask.append(`\n[${curKey}][${_is429 ? 'rate limited' : 'server error'}: rotating to ${next}]\n`, 'error');
                thinkTask.abort(); return 'continue';
            }
            const _allPool = getActiveMainModelList();
            const _usable = _allPool.filter(_takesTools), _soonPool = _usable.length ? _usable : _allPool;   // a free model that takes no tools is no way out; with none that does, the list as it is
            if (_attended() && !isCustomEndpoint(_oEp) && _soonPool.length && !runtime.experiment('no_retry_budget')) {
                // Someone is watching: a reset hours or days away is something to say, not to sleep through.
                const [_soonMs, _soonKey] = _soonPool.map(k => [_unavailableMs(k), k] as const).sort((a, b) => a[0] - b[0])[0];
                if (_soonMs > ATTENDED_MAX_WAIT_MS) throw new Error(`None of your selected models can answer right now: each one has reached a usage limit or is unavailable. The first one back is ${_soonKey}, in ${fmtDelay(_soonMs)}. Turn on another model in Settings → Models, or try again then.`);
            }
            const _minWaitSec = _allPool.length > 0 ? Math.min(..._allPool.map(k => getCooldownRemaining(k)).filter(r => r > 0)) : 0;
            if (_minWaitSec > 0 && _minWaitSec < Infinity) {
                const _waitMs = _minWaitSec * 1000 + 500;
                thinkTask.append(`\n[${curKey}][all endpoints cooling — waiting ${fmtDelay(_waitMs)}]\n`, 'error');
                await sleepInterruptible(_waitMs, abortSignal);
                const recovered = _anyFreeSpec(curKey);
                if (recovered) { ctx.activeEndpoint = specToEndpoint(recovered); ctx.turn.fallback = ctx.activeEndpoint; }
                thinkTask.abort(); return 'continue';
            }
        }
        throw e;
}

// Before a request: is the history over the compaction threshold? Compacts it, or ends the turn when compaction no longer helps.
// A history that is one message too big for the window cannot be sent or compacted: that throws `contextTooLarge`.
async function _compactIfNeeded(ctx: TurnCtx, step: number): Promise<{ text: string } | null> {
    // ── Token estimation and compaction ─────────────────────────────────────────────
    // The server's count is the prompt of the LAST call. What the model's step added since (a 1000-line read_file, a listing, a search, nudges) is not in it, and that
    // is often 5-20k tokens: counting only the old figure sent a request that overflowed the window ("calls failing near the compaction limit", then a clamp of
    // max_tokens, a "write it shorter" nudge and the compaction a step too late). The messages after that call are estimated and added.
    // The estimate's margin is the model's learned ratio (token-ratio.ts); the fixed 1.1 and 1.2 below are what is used until there is one.
    const _ep = ctx.activeEndpoint ?? _defaultEndpoint();
    const _model = `${_ep.provider ?? getProvider()}|${_ep.model}`;
    const _tokEst = ctx._lastInputTokens > 0
        ? ctx._lastInputTokens + (ctx._lastInputHistLen > 0 ? Math.ceil(estimateTokens(_histR(ctx._s).slice(ctx._lastInputHistLen)) * tokenRatio(_model, 1.1)) : 0)
        : (() => {          // fallback: estimate from history (step 0 only, before first server response)
            const h = _histR(ctx._s);
            if (h.length !== ctx._lastHistoryLen || ctx._lastEstTokens === 0) {
                ctx._lastHistoryLen = h.length;
                ctx._lastEstTokens  = Math.ceil(estimateTokens(h) * tokenRatio(_model, 1.1));
            }
            return ctx._lastEstTokens;
        })();
    // A conversation that is one message too big for the window cannot be sent or compacted (the compaction keeps the
    // task text, so it overflows too): every attempt costs a full prefill, 45 s each on a local 27B, and four
    // compactions plus the retries took minutes to end (real-model run: a pasted 25k-token text, 30k window).
    // Refuse at once; the turn rolls back, so the next message works. About 7.5k of the window is the system prompt and tools.
    if (isCustomEndpoint(ctx.activeEndpoint ?? _defaultEndpoint())) {
        const _h0 = _histR(ctx._s);
        if (_h0.length <= 2) {
            // The estimate is chars/4 and runs about a third under real tokens for numbers and code, so the server's own
            // "no room" answer counts as proof (ctx._promptRejected; _forceCompact is also set by a recovered overflow or a cut-off
            // reply, which say nothing about the prompt). The estimate alone is only used interactively: autonomous and
            // benchmark runs have compressed system prompts and would be refused on a guess.
            const _est = estimateTokens(_h0), _win = getOAIContextTokens();
            if (_est > _win * 0.5 && (ctx._promptRejected || (!(ctx._s.workflowMode ?? workflowMode) && _est + 7500 + MIN_USEFUL_OUTPUT > _win))) {
                const _chars = _h0.reduce((n: number, m: any) => n + (typeof m.content === 'string' ? m.content.length : JSON.stringify(m.content ?? '').length), 0);
                const e: any = new Error(`That message (${Math.round(_chars / 1000)}k characters) does not fit the model's ${Math.round(_win / 1000)}k-token context window, which also holds about 7k of system prompt and tools, so it cannot be sent. Shorten it, or save the text as a file in the workspace and ask about the file.`);
                e.contextTooLarge = true;
                throw e;
            }
        }
    }
    // The first step of a turn has no server-reported token count yet (it is per turn), so a long chat never reached the
    // threshold test above and grew until the server refused it (real-model run: three 3k-token messages, threshold 7k,
    // no compaction, then a 400 and a stalled 28k-token prefill). Use the estimate, which runs about a fifth under real
    // tokens for numbers and code, with a margin.
    const _openingStepOverThreshold = step === 0 && ctx._lastInputTokens === 0 && _histR(ctx._s).length > 3 && _tokEst * (hasTokenRatio(_model) ? 1 : 1.2) > _compactThreshold();
    if (ctx._forceCompact || _openingStepOverThreshold || (_tokEst > _compactThreshold() && ctx._lastInputTokens > _compactThreshold() * 0.3)) {
        // Compaction after compaction with no response in between: the context is not getting
        // smaller, and each round spends a step (v0.66 sanitize-git-repo: 119 rounds, then the
        // step limit). Stop with what there is.
        if (++ctx._compactStreak > _MAX_COMPACT_STREAK) {
            // The only thing in the conversation is one message that fills the window: nothing can be compacted, the
            // message can never be sent. Say so plainly and let the turn roll back (the message leaves the history,
            // so the next message works) instead of a model-written "force-stopped" essay.
            const _h1 = _histR(ctx._s);
            if (_h1.length <= 2) {
                const _est = estimateTokens(_h1), _win = getOAIContextTokens();
                if (_est + 3000 > _win) {
                    const e: any = new Error(`That message is about ${Math.round(_est / 1000)}k tokens; the model's context window is ${Math.round(_win / 1000)}k and the system prompt needs about 6k of it. It was not sent. Shorten it, or save the text as a file in the workspace and ask about the file.`);
                    e.contextTooLarge = true;
                    throw e;
                }
            }
            return { text: await _gracefulSynthesis(`the conversation no longer fits the model's context after ${_MAX_COMPACT_STREAK} compactions in a row`, '', ctx.turn) };
        }
        await _doCompact(ctx, step);
    }
    return null;
}

// The model answered: record the success, log the raw reply, append it to the event log and close the thinking step.
// Returns the endpoint that answered (a rotation inside withRetry may have changed it), its key, and the reply split into usage / message / request timing.
function _recordResponse(ctx: TurnCtx, message: any, ep0: any, step: number, thinkTask: any): { ep: any; epKey: string; usage: any; msg: any; reqMeta: { latencyMs: any; ttftMs: any; finishReason: any } } {
    // The endpoint that answered is the one withRetry left active, not the one this step started with: reasoning echo, the probe flag and the logs below belong to it (L4).
    let ep = ctx.activeEndpoint ?? ep0;
    const _epKey = `${ep.provider ?? getProvider()}|${ep.model}`;
    _endpointNeedsProbe.delete(_epKey);
    recordSuccess(ctx.activeEndpoint ?? _defaultEndpoint());
    // Main-agent requests only (workers and utility calls use other paths): feeds the
    // per-model reliability count used by the Model Priority ranking.
    recordModelSuccess((ctx.activeEndpoint ?? _defaultEndpoint())?.model);
    sessionSaveRawMessage?.(activeChatId, {
        role: 'assistant', kind: 'response', name: _epKey,
        content: message.content ?? null,
        ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
    });
    const { usage, _maxTokens, _latencyMs, _ttftMs, ...msg } = message as any;
    ctx._lastMaxTokensSent = _maxTokens ?? 0;
    // How the request went, for the turn log: total and first-token time, why it ended (finish_reason stays on the message for the checks).
    const _reqMeta = { latencyMs: _latencyMs, ttftMs: _ttftMs, finishReason: (msg as any).finish_reason ?? null };
    // Capture raw content for hallucinated-call detection before _stripThinking removes it.
    if (typeof msg.content === 'string') msg.content = _stripThinking(msg.content) || null;
    const _sentLen = _histR(ctx._s).length;   // the history the request was made from: what usage.prompt_tokens counts
    // Event log append: the sole write of the assistant message (a fn-tag model's request
    // projection drops tool_calls, see fnTagMessages).
    _evtAppend(ctx._s, 'assistant/message', {
        turn: ctx._s._evtTurn ?? 0,
        step,
        message: { role: 'assistant', content: msg.content ?? null, ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}),
                   // Kept for a model that needs it back (modelNeedsReasoningEcho) and, with "Preserve thinking" on, where the provider is documented to take it (reasoningGoesBack:
                   // vLLM, and OpenRouter/NVIDIA for the model families listed there). Every other provider gets it stripped from the request, so storing it would only grow the history.
                   ...(typeof msg.reasoning_content === 'string' && msg.reasoning_content && (modelNeedsReasoningEcho(_epKey) || (reasoningGoesBack(_epKey) && getPreserveThinking())) ? { reasoning_content: msg.reasoning_content } : {}) },
        ...(usage?.prompt_tokens ? { usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens ?? 0 } } : {}),
    }, { surfaceOp: 'append' });
    if (usage?.prompt_tokens) {
        const _hist = _histR(ctx._s);
        // What was added since the previous response of the same model is what its count grew by.
        if (ctx._lastInputTokens > 0 && ctx._lastInputModel === _epKey && ctx._lastInputHistLen > 0 && _sentLen > ctx._lastInputHistLen) {
            const _r = noteTokenGrowth(_epKey, usage.prompt_tokens - ctx._lastInputTokens, estimateTokens(_hist.slice(ctx._lastInputHistLen, _sentLen)));
            if (_r !== undefined && !ctx._ratioLogged) { ctx._ratioLogged = true; metricsNote({ type: 'token_ratio', name: _epKey, ratio: Math.round(_r * 100) / 100 }); }
        }
        ctx._lastInputTokens = usage.prompt_tokens; ctx._lastInputHistLen = _sentLen; ctx._lastInputModel = _epKey;   // the reply itself is in the next request: estimated with what follows it
    }
    // Observe prefix-cache capability: if the response carries cached_tokens > 0,
    // this endpoint actively caches the KV prefix — persist the fact so init.ts
    // can gate warmup calls to only these providers (no point priming a cache that
    // doesn't exist).  Uses the endpoint that actually responded (activeEndpoint),
    // not the pre-withRetry snapshot, so model-cycling retries are attributed correctly.
    const _cachedTok = usage?.prompt_tokens_details?.cached_tokens
                     ?? (usage as any)?.cached_tokens ?? 0;
    if (_cachedTok > 0) recordCacheCapable(ctx.activeEndpoint ?? _defaultEndpoint());
    thinkTask.setTokens(
        usage?.prompt_tokens  ?? usage?.input_tokens,
        usage?.completion_tokens ?? usage?.output_tokens,
    );
    thinkTask.complete(); updateTokenLabel();
    return { ep, epKey: _epKey, usage, msg, reqMeta: _reqMeta };
}

// The model wrote its call as text instead of a native tool call: parse it and run it as a real call. Returns the calls to run.
function _repairPseudoCalls(ctx: TurnCtx, calls: any[], textContent: string, step: number, thinkTask: any): any[] {
    // Pseudo-call repair: the model wrote its call as text instead of a native tool call. Parse it and run it as a real call, logged as
    // kind:'<name>_pseudo_call_repaired' for corpus analysis.
    if (calls.length) return calls;
    const found = findPseudoCalls(textContent, AGENT_TOOL_NAMES, () => Object.fromEntries((activeTools?.() ?? []).map((t: any) => [t.name, Object.keys(t.parameters?.properties ?? {})])));
    if (!found) return calls;
    const { kind, keepContent } = found;
    const _synCalls = found.calls.map((c, i) => ({
        id: `${kind}_${step}_${i}`, type: 'function' as const,
        function: { name: c.name, arguments: JSON.stringify(c.args) },
    }));
    sessionSaveRawMessage?.(activeChatId, { role: 'assistant', content: textContent, kind: `${kind}_pseudo_call_repaired`, tool_calls: _synCalls });
    thinkTask.append(`\n[repair: ${kind}_pseudo_call → ${found.calls.map(c => c.name).join(', ')}]\n`, 'warn');
    _replaceLastAssistantSurface(ctx._s, step, m => ({ ...m, role: 'assistant', content: keepContent ? (m?.content ?? null) : null, tool_calls: _synCalls }), `${kind}-repair`);
    calls = _synCalls;
    return calls;
}

// A call that returned the same result for the 4th time in the repeat window gets a short stub in the history; a cycle through a few such calls gets one nudge.
function _stubRepeats(ctx: TurnCtx, results: Array<{ tc: any; name: string; args: any; result: any }>): { forHist: (tc: any, result: any) => any; cycleNudge: string | null } {
    // The same call returning the same result for the 4th time within the repeat guard's window:
    // history gets a short stub instead of another full copy (the earlier copies are still in
    // context). Nothing is refused or stopped — v0.57's review found every refusal/stop variant
    // cut more scoring runs than loops — but a cycling loop (v0.58 CTF 71: one unzip|grep 14×
    // among variants; OS 40: one cat 25×) stops re-sending the same output. Simulated on v0.58:
    // 1,644 results, 3.1M characters. read_file has its own guard.
    const _histStub = new Map<string, any>();
    for (const r of results) {
        if (r.name === 'read_file') continue;
        const key = `${r.name}|${JSON.stringify(r.args)}|${JSON.stringify(r.result, _fpTrunc)}`;
        const prev = (ctx._dupSeen.get(key) ?? []).filter(s => ctx._stepCount - s < REPEAT_WINDOW);
        if (prev.length >= 3) {
            _histStub.set(r.tc.id, {
                ...(r.result?.exit_code != null ? { exit_code: r.result.exit_code } : {}),
                note: `Same result as the ${prev.length} earlier runs of this exact call in your last ${REPEAT_WINDOW} steps — still shown above, not repeated here. If that result answers the task, give your answer now ("not found" is an answer too); otherwise take a different approach. Running it again will not change it.`,
            });
        }
        prev.push(ctx._stepCount);
        ctx._dupSeen.set(key, prev);
    }
    const _forHist = (tc: any, result: any) => _histStub.get(tc.id) ?? result;
    // A cycle through a few commands: each is stubbed, none reaches the repeat guard's 8-in-12
    // refusal, and stuck_detected (3 identical in a row) never sees it. v0.59 AutomationBench
    // cycled `ls -R /workspace` / `ls -R / | grep …` / `ls -la /workspace` this way; a streak of
    // 4 all-stubbed steps would have fired in 86 runs (64 AutomationBench). One nudge per turn.
    ctx._stubStreak = results.length && results.every(r => _histStub.has(r.tc.id)) ? ctx._stubStreak + 1 : 0;
    const _cycleNudge = ctx._stubStreak >= 4 && !ctx._cycleNudged
        // Points at the last result rather than at answering: "give your answer from what you
        // already have" made v0.60 AutomationBench runs, whose task is to act through an API, give
        // up ~5 steps sooner (−0.14 partial credit where it fired; −0.03 for the same runs
        // without it in v0.59). Most of those loops re-sent a request the server had rejected.
        ? (ctx._cycleNudged = true, `Your last ${ctx._stubStreak} steps only repeated earlier calls exactly, with the same results — you are cycling through the same few commands, and they will not show anything new. Read the last error or result literally: it usually says what is wrong (a missing field, a wrong name, the wrong place for a value). Change the request itself — arguments, body, endpoint or command — rather than re-sending it.`)
        : null;
    return { forHist: _forHist, cycleNudge: _cycleNudge };
}

// Append one tool/result event per tool call to the event log: the only write of tool results.
function _appendToolResults(ctx: TurnCtx, results: Array<{ tc: any; name: string; result: any }>, step: number, forHist: (tc: any, result: any) => any, stepBudget: { remaining: number }): void {
    const _errPrefix = (r: any): string => {
        if (r?.error) return `[TOOL ERROR: ${String(r.error).slice(0, 200)}]\n`;
        if (r?.exit_code != null && r.exit_code !== 0) return `[EXIT CODE ${r.exit_code}]\n`;
        return '';
    };
    // Append one tool/result event per tool call to the event log — the only write of tool results.
    // Always individual; a fn-tag request merges them per step (fnTagMessages).
    for (const { tc, name, result } of results) {
        const _pfx = _errPrefix(result);
        const _histContent = _pfx + JSON.stringify(_historyResult(name, forHist(tc, result), false, stepBudget));
        _evtAppend(ctx._s, 'tool/result', {
            turn: ctx._s._evtTurn ?? 0,
            step,
            callId:  tc.id,
            name,
            content: _histContent,
            ...(result?.error || (result?.exit_code != null && result.exit_code !== 0) ? { isError: true } : {}),
        }, { surfaceOp: 'append' });
    }
}

// Browser chat: save the history after a step, at most every 5 s.
function _saveStepHistory(ctx: TurnCtx): void {
    if (ctx._s === defaultSession && !runtime.hasNativeExec) {
        const _since = Date.now() - _lastStepSave;
        if (_since >= 5000) {
            _lastStepSave = Date.now();
            _saveHistoryQuiet();
        } else if (!_trailingSave) {
            // A step inside the 5 s window was skipped with nothing to save it later: a stalled next request and a dead tab lost it (review of c639263). One save when the window ends.
            _trailingSave = setTimeout(() => { _trailingSave = null; _lastStepSave = Date.now(); _saveHistoryQuiet(); }, 5000 - _since + 50);
        }
    }
}

// Experiment syntax_watch: a file left broken for 2 steps is named again (twice at most, the second time after 6 steps), with every file that still does not parse.
function _syntaxWatch(ctx: TurnCtx, _syntaxSeen: Map<string, { since: number; reminded: number }>, step: number, _nudge: (text: any) => any): void {
    const open = openSyntaxErrors();
    for (const p of [..._syntaxSeen.keys()]) if (!open.some(([q]) => q === p)) _syntaxSeen.delete(p);
    let due = false;
    for (const [p] of open) {
        const seen = _syntaxSeen.get(p) ?? { since: step, reminded: 0 };
        _syntaxSeen.set(p, seen);
        if ((seen.reminded === 0 && step - seen.since >= 2) || (seen.reminded === 1 && step - seen.since >= 6)) { seen.reminded++; due = true; }
    }
    if (due) ctx._emitNudge('syntax_watch', _nudge(`[OPEN SYNTAX ERRORS] ${open.length === 1 ? 'This file does' : 'These files do'} not parse since your last change:\n${open.map(([p, e]) => `- ${p}: ${e.split('\n').slice(-1)[0]}${/line \d+/.test(e) ? ` (${(/line \d+/.exec(e) as RegExpExecArray)[0]})` : ''}`).join('\n')}\nFix ${open.length === 1 ? 'it' : 'them'} before going on: read the lines around the error.`));
}

// Empty-FS → bash fallback (CTF-36): repeated empty list_files → run ls -la directly.
async function _emptyFsFallback(ctx: TurnCtx, results: Array<{ name: string; result: any }>): Promise<void> {
    if (ctx._emptyFsNudged) return;
        for (const { name, result } of results) {
            if (name === 'list_files' && Array.isArray(result.files) && result.files.length === 0) {
                const prev = ctx._emptyListTargets.get(result.path) ?? 0;
                ctx._emptyListTargets.set(result.path, prev + 1);
                if (prev >= 1 && (!enabledTools || enabledTools.has('execute_code'))) {
                    ctx._emptyFsNudged = true;
                    let lsOut: string;
                    try {
                        const lsResult = await executeToolAsync('execute_code', { language: 'bash', code: `ls -la '${String(result.path).replace(/'/g, `'\\''`)}'` }, null);   // single-quoted: $(…), backticks and " in a path are not interpreted (deep review F10)
                        lsOut = typeof lsResult?.output === 'string' ? lsResult.output
                              : typeof lsResult?.stdout === 'string' ? lsResult.stdout
                              : JSON.stringify(lsResult);
                    } catch (e) { lsOut = `(error: ${(e as Error).message})`; }
                    const _lsContent = `No results from "ls", results from "ls -la":\n${lsOut}`;
                    _addUserMessage(ctx._s, `<nudge>${_lsContent}</nudge>`);   // a nudge, so the stop summary does not read it as the user's message
                    break;
                }
            }
        }
}

// The adapter the text-only-step logic uses to push a reminder nudge and to take it back out of the history.
function _makeOaiAdapter(ctx: TurnCtx): TurnCtx['_oaiAdapter'] {
    return {
        pushNudge: (text: any) => ctx._emitNudge('turn_state', ctx._nudgeFn(text)),
        // The reply to the reminder was COMPLETED (or an acknowledgement): the reminder goes, and with it the reply when it carried no answer. The reminder is found by
        // its event: a model that did work in answer to it (a check run, a file read) has tool results between the two, and removing "the second-last message" took
        // the check's result instead and left its call unanswered (codex R79).
        spliceReminder: (alsoReply: boolean): boolean => {
            const _rs = _getEvtSession(ctx._s);
            if (!_rs || ctx._reminderSeq === undefined || !_rs.surface.includes(ctx._reminderSeq)) return false;
            const _replySeq = _rs.surface[_rs.surface.length - 1];
            if (_replySeq === ctx._reminderSeq) return false;
            // The model did work in answer to the reminder (a tool call and its result stand between): nothing is removed. The reminder stays in the record, harmless,
            // and the result of the check it asked for is not lost with it.
            if (_rs.surface[_rs.surface.length - 2] !== ctx._reminderSeq) { ctx._reminderSeq = undefined; return true; }
            const tomb = (seq: number) => (_rs.append as _AppendSurface)('user/message', { role: 'user', content: '' }, { surfaceOp: { op: 'replace', start: seq, end: seq } });
            try {
                if (alsoReply) tomb(_replySeq);
                tomb(ctx._reminderSeq);
                ctx._reminderSeq = undefined;
                return true;
            } catch (_e) { console.warn('[session-event] spliceReminder failed:', _e); return false; }
        },
        spliceFromSecondLast: (count: any) => {
            // Drop the splice from the session surface via a tombstone replace.
            // Splices always start at history[length-2] and remove 'count' items.
            // In the session surface the same items are at surf[surfLen-2] .. surf[surfLen-2+(count-1)].
            // An empty-content user/message is the tombstone; deriveMessages() filters those.
            // Guard: require surface.length >= count + 2 (not +1) so the splice range can never
            // include surf[0] — the first user message (anchor) which must always remain on-surface
            // to satisfy the "at least one user message" invariant required by vLLM templates.
            const _splSess = _getEvtSession(ctx._s);
            if (_splSess && _splSess.surface.length >= count + 2) {
                const _sp = _splSess.surface;
                const _spStart = _sp[_sp.length - 2];
                const _spEnd   = _sp[_sp.length - 2 + (count - 1)];
                if (_spStart !== undefined && _spEnd !== undefined) {
                    try {
                        (_splSess.append as _AppendSurface)('user/message',
                            { role: 'user', content: '' },
                            { surfaceOp: { op: 'replace', start: _spStart, end: _spEnd } });
                    } catch (_e) {
                        if (typeof console !== 'undefined')
                            console.warn('[session-event] spliceFromSecondLast surface replace failed:', _e);
                    }
                }
            }
        },
        histLen: () => _histR(ctx._s).length,
    };
}

// Before a request: go back to the primary model once it has recovered, and rotate to the next one when the rotation setting says so.
function _selectEndpoint(ctx: TurnCtx, endpoint: any): void {
    // Revert fallback when primary recovered
    if (!endpoint && ctx.activeEndpoint && ctx.turn.fallback && !getEndpointRotation()) {
        const ep0 = _defaultEndpoint();
        if (!_isCoolingDown(ep0) && ctx.activeEndpoint.model !== ep0.model) {
            ctx.activeEndpoint = null; ctx.turn.fallback = null;
        }
    }
    // Endpoint rotation
    if (!endpoint) {
        const ep = ctx.activeEndpoint ?? _defaultEndpoint();
        const currentKey = `${ep.provider ?? getProvider()}|${ep.model}`;
        const nextSpec = _nextRotationSpec(currentKey, _rotState);
        if (nextSpec) { ctx.activeEndpoint = specToEndpoint(nextSpec); ctx.turn.fallback = ctx.activeEndpoint; }
    }
}

// One model request with the retry layer around it. `h` carries what is per step: the thinking step, whether the request forces a tool call, the turn's 429 budget.
async function _requestWithRetry(ctx: TurnCtx, h: { thinkTask: any; forceThisRequest: boolean; wait429: { ms: number }; attended: () => boolean; step: number; toolFilterOverride: Set<string> | null | undefined }): Promise<any> {
    const { step, toolFilterOverride } = h;
    const thinkTask = h.thinkTask;
        return await withRetry(
            async () => {
                const msg = await callOAI((c, t) => thinkTask.append(c, t),
                    p => thinkTask.setRequest(JSON.stringify(p, null, 2)),
                    { endpointOverride: ctx.activeEndpoint, forceToolCall: h.forceThisRequest, maxTokens: ctx.oaiMaxTokens, inputTokensHint: ctx._lastInputTokens, toolFilterOverride: ctx._s._toolFilter ?? toolFilterOverride, evtSession: ctx._s, evtStep: step });
                _throwIfTruncated(msg);
                return msg;
            },
            _makeOAIRetryHandler({
                wait429: h.wait429,
                maxWaitMs: h.attended() ? ATTENDED_MAX_WAIT_MS : Infinity,
                getEp:         () => ctx.activeEndpoint ?? oaiEndpoint(),
                setEp:         (ep: any) => { ctx.activeEndpoint = ep; },
                setFallback:   (fb: any) => { ctx.turn.fallback = fb; },
                onNote:        (msg: any) => thinkTask.append(`\n${msg}\n`, 'error'),
                onModelChange: (key: any) => thinkTask.setModel(modelFriendlyName(key)),
                onContextOverflow: (max: any) => {
                    ctx.oaiMaxTokens = max;
                    ctx._forceCompact = true;
                    if (max < MIN_USEFUL_OUTPUT) ctx._promptRejected = true;   // retry.ts reports 256 when there is no headroom at all
                    thinkTask.append(`\n[context: reducing max_tokens to ${max}, will compact]\n`, 'thinking');
                }
            }),
            Infinity,
            (e: any) => e.isTruncated || parseContextOverflow(e) !== null || isCustomEndpoint(ctx.activeEndpoint ?? oaiEndpoint()) || isModelGone(e, ctx.activeEndpoint ?? oaiEndpoint()),
            (e: any) => {
                const ep = ctx.activeEndpoint ?? oaiEndpoint();
                sessionSaveRawMessage?.(activeChatId, {
                    role: 'assistant', kind: 'request_failed',
                    name: `${ep.provider}|${ep.model}`, content: e?.message ?? String(e),
                });
            }
        );
}

// More calls than a turn runs: only the first ones run (the rest are dropped from the history too); a third overflow in a row ends the turn.
async function _capCalls(ctx: TurnCtx, calls: any[], step: number, textContent: string): Promise<{ text: string } | null> {
    // Cap per-turn tool calls — see MAX_CALLS_PER_STEP comment above.
    if (calls.length > MAX_CALLS_PER_STEP) {
        ctx._overflowStreak++;
        if (ctx._overflowStreak >= 3) {
            _dropUnansweredCalls(ctx._s, step);
            // Recurring overflow: model ignores the batch-size nudge. Synthesise and exit
            // rather than looping indefinitely (mirrors the step-budget exhaustion path).
            return { text: await _gracefulSynthesis('repeated tool-call overflow', textContent, ctx.turn) };
        }
        ctx._droppedCalls = calls.length - MAX_CALLS_PER_STEP;
        calls.length = MAX_CALLS_PER_STEP;
        // The assistant message in the history still lists every call the model made. Only the first ones get results, so
        // the rest would be calls with no result in the next request, which a checking endpoint rejects (HTTP 400 on each
        // retry, codex 419-421). The record keeps what ran.
        _replaceLastAssistantSurface(ctx._s, step, m => ({ ...m, tool_calls: (m.tool_calls ?? []).slice(0, MAX_CALLS_PER_STEP) }), 'tool-call cap');
    } else {
        ctx._overflowStreak = 0; ctx._droppedCalls = 0;
    }
    return null;
}

// A step with tool calls counts against the step budget: at the role cap or the step limit the turn ends here.
async function _stopAtStepLimit(ctx: TurnCtx, step: number, textContent: string): Promise<{ text: string } | null> {
    // Role mode gets a tighter, explicit cap that emits BLOCKED rather than a silent synthesis.
    if (ctx._s.workflowMode && ctx._s.role) {
        const _roleCap = Math.min(_ROLE_STEP_CAP, ctx._loopMax);
        if (ctx._stepCount + 1 >= _roleCap) {
            _dropUnansweredCalls(ctx._s, step);
            return { text: await _gracefulSynthesis(`role step cap (${_roleCap} steps) reached`, textContent, ctx.turn) };
        }
    }
    if (++ctx._stepCount >= ctx._loopMax) {
        _dropUnansweredCalls(ctx._s, step);
        // Interactive chat: the user can simply continue, so say that plainly (with the open
        // tasks in Cowork) — the 160-token synthesis came back empty and left a bare
        // "*(stopped: …)*" after a 100-step Cowork build (fg-chat 2026-09-27-01-29-29).
        if (!ctx._s.workflowMode) return { text: await _stepBudgetStopMessage(ctx._loopMax) };
        return { text: await _gracefulSynthesis('step budget exhausted', textContent, ctx.turn) };
    }
    return null;
}

// Unified turn function: the history is the session's event log, projected to messages per request.
// Main turn loop — dispatches through callOAI (all providers including Google via OAI-compat).
// Cross-provider fallback is handled by changing activeEndpoint with no history conversion.
async function runTurn(endpoint: any, placeholder: RenderAdapter, { toolFilterOverride = null as Set<string> | null, session, forceToolCall = false, maxSteps, excludeTools }: { toolFilterOverride?: Set<string> | null; session?: AgentSession; forceToolCall?: boolean; maxSteps?: number; excludeTools?: string[] } = {}): Promise<string> {
    const ctx = {} as TurnCtx;
    ctx.placeholder = placeholder;
    ctx._s = session ?? defaultSession;
    // This turn's own abort signal. activeAbortController is replaced when the NEXT turn starts, so a turn that was stopped
    // while a tool ran, and resumed when the tool returned, saw the new turn's live controller, carried on, and wrote its
    // tool call, result and nudges into the history after the new user message (real-model run, Stop at 20 s of a `sleep 25`).
    const _myAbort = activeAbortController;
    const _stopped = () => !!_myAbort?.signal.aborted || (softStopPending && activeAbortController === _myAbort);
    // Stop must not wait for a tool that is still running (a 60 s command kept the stopped turn, the Send button's real state and any
    // import or delete that waits for it hostage). On abort the tools are left to finish on their own and the step is dropped.
    const _untilAborted = async <T,>(work: Promise<T>): Promise<T | never[]> => {
        if (!_myAbort) return work;
        const aborted = new Promise<'abort'>(res => { if (_myAbort.signal.aborted) res('abort'); else _myAbort.signal.addEventListener('abort', () => res('abort'), { once: true }); });
        const r = await Promise.race([work, aborted]);
        if (r === 'abort') { work.catch(() => {}); return [] as never[]; }
        return r as T;
    };
    // Every nudge must land in THIS turn's history, which is `_s`'s event log — not the default
    // chat's (headless runs have their own session; the model saw none of their nudges from
    // 8028033 until emitNudge was bound here). The log is the only sink: emitNudge is told to
    // leave history alone and the nudge is appended below.
    ctx._reminderSeq = undefined;   //   // the event of the last completion reminder pushed (identity, not position; see spliceReminder)
    ctx._emitNudge = (name: string, entry: any, opts: any = {}) => {
        emitNudge(name, entry, { suppressHistory: true, ...opts });
        // append all nudges to the event log as user/message so
        // deriveMessages() includes them in the effective history for the next callOAI.
        // NVIDIA uses role:'system' nudges (mid-turn system role) — stored in the event
        // log as user/message with <nudge> wrapping, since deriveMessages() only produces
        // user/assistant/tool events. callOAI's sanitization layer handles the provider-
        // specific role for the final API payload.
        if (typeof entry?.content === 'string') {
            const _nudgeContent = entry.role === 'user'
                ? entry.content  // already wrapped in <nudge>...</nudge> by _nudge()
                : `<nudge>${entry.content}</nudge>`;
            _evtAppend(ctx._s, 'user/message',
                { role: 'user', content: _nudgeContent },
                { surfaceOp: 'append' });
            if (name === 'completion_gate' || name === 'turn_state') { const _ps = _getEvtSession(ctx._s); ctx._reminderSeq = _ps ? _ps.surface[_ps.surface.length - 1] : undefined; }
        }
    };
    if (!_getEvtSession(ctx._s)) ctx._s._session = registry.create({ chatId: activeChatId ?? 'anon' });
    if (ctx._s === defaultSession) repairOAIHistory();
    resetSeenReadFiles();
    _lastMainRequest = null;   // set by this turn's first request; never another chat's
    setLastTurnDoneToken(false);
    setLastTurnBlockedToken(false);
    ctx.turn = _lastTurn = newTurnState(excludeTools);
    ctx._s.turnState = ctx.turn;
    ctx._toolPauses = new Map<string, number>();   // tool → last step it is paused for
    ctx._pauseCount = new Map<string, number>();   // tool → how many times it has been paused this turn
    // Pause `t` from `step`, longer each time; a tool already paused isn't paused again. Returns the length.
    const _pauseTool = (t: string, at: number): number => {
        const until = ctx._toolPauses.get(t);
        if (until != null && at <= until) return Number.isFinite(until) ? until - at : Infinity;
        const n = pauseSteps(ctx._pauseCount.get(t) ?? 0);
        ctx._pauseCount.set(t, (ctx._pauseCount.get(t) ?? 0) + 1);
        ctx._toolPauses.set(t, at + n);
        return n;
    };
    ctx.turn.stopTask = (() => { try { return _stopSummaryTask(_histR(ctx._s)) || ''; } catch { return ''; } })();
    // Director kicks pass forceToolCall:true to prevent step-0 planning-text exits. Set by enforcement
    // nudges (completion_gate, step_validation, ...) and consumed before the next request. Local to the
    // turn: a module-level flag was consumed by a concurrent worker's request and, when a turn ended
    // between setting and sending, leaked a forced tool call into the next turn (review 2026-10-14).
    ctx._forceToolCall = !!forceToolCall;
    // A chat turn with someone at it: not Autopilot, not a /goal or other job, not a headless run (the TUI is attended).
    const _attended = () => !(ctx._s.workflowMode ?? workflowMode) && !aiJob && (!(window as any)._fgHeadless || !!(window as any)._fgTui);
    ctx._stepCount = 0; ctx.resultHashes = []; ctx.consecutiveToolFails = 0; ctx._envFailSig = ''; ctx._envFailCount = 0; ctx._envFailTotal = 0; ctx._overflowStreak = 0; ctx._droppedCalls = 0; ctx._outerFailStreak = 0; ctx._cutOffStreak = 0; ctx._emptyStreak = 0; ctx._stallStreak = 0; ctx._compactStreak = 0; ctx._rejectedStreak = 0; ctx._last400Key = '';
    ctx._repeatCache = new Map();
    ctx._dupSeen = new Map<string, number[]>();   // call + result → steps it ran (duplicate-output stubs)
    ctx._stubStreak = 0; ctx._cycleNudged = false;      // consecutive steps whose every result was stubbed
    ctx._repeatGuard = newRepeatGuard();   // same call + same result streak (detectors.ts)
    ctx._stuckCallSigs = [];     // calls of the last 3 steps, for the stuck nudge's wording
    ctx.ps = { finalCheck: 0, cont: 0, saved: null, substCheck: 0, checkFires: {} };
    ctx._editsThisRun = false;      // any successful write_file/replace_in_file/apply_patch — feeds the completion gate
    ctx._editedPaths = new Set<string>();   // files changed this run (scratch-only completion check)
    ctx._rewrites = newRewriteState();      // full rewrites per file since a check passed (rewrite_loop nudge)
    ctx._verif = newVerification();         // state of the change, for the failed-check bounce at COMPLETED
    // Experiment syntax_watch: when each file that does not parse was first seen broken, and how often the model was reminded.
    ctx._syntaxSeen = new Map<string, { since: number; reminded: number }>();
    ctx._shellCmds = [];          // bash commands that ran successfully, for the completion gates (copied-not-moved, test fixtures)
    ctx._shellWrites = new Set<string>();   // paths a shell command redirected into (container runs report no files_written)
    ctx._stateChanged = false;                // a successful command changed the system without a reported file (install, chmod, ...)
    ctx._editEvents = 0;            // steps that edited files or ran workers — re-arms the env-config check
    ctx._execsThisRun = false;      // any successful execute_code (exit 0) — feeds step_validation advisory mode (T3.3/T3.7)
    ctx._emptyFsNudged = false;     // empty-FS fallback fires at most once per turn
    ctx._emptyListTargets = new Map<string, number>(); // path → count of consecutive empty list_files results
    ctx._oaiAdapter = _makeOaiAdapter(ctx);
    _rotState.step = 0;
    const _ep0 = endpoint ?? _defaultEndpoint();
    if (_isCoolingDown(_ep0)) {
        const fb = getRateLimitFallbackEndpoint();
        if (fb) ctx.turn.fallback = fb;
    }
    ctx.activeEndpoint = endpoint ?? ctx.turn.fallback ?? null;
    ctx.oaiMaxTokens = null;
    ctx._forceCompact = false;
    ctx._promptRejected   = false;   // the server said the prompt itself leaves no room for an answer (not just a too-large max_tokens)
    ctx._lastInputTokens = 0;
    ctx._lastInputModel = ''; ctx._ratioLogged = false;
    ctx._lastInputHistLen = 0;    // history length when _lastInputTokens was reported: what came after it (tool results, nudges) is not in that count
    ctx._lastHistoryLen = 0;    // last history.length seen by the estimator (for cache hit check)
    ctx._lastEstTokens = 0;    // cached result of estimateTokens for that length
    ctx._lastMaxTokensSent = 0;   // max_tokens of the last request (callOAI's clamp), for truncation checks

    // A caller-set budget (directorLoop's closing turn) overrides the per-turn setting.
    ctx._loopMax = maxSteps && maxSteps > 0 ? Math.min(maxSteps, getAgentMaxSteps()) : getAgentMaxSteps();
    // One "N steps left" note before the step limit. Autonomous runs: so a run that has its fix can
    // apply and check it inside the turn (v0.58: 18 of 36 Lite first turns ran to the limit).
    // Interactive chat: so the pause lands at a clean point, not mid-edit.
    const _stepsLeftWarnAt = ctx._loopMax - Math.max(3, Math.min(10, Math.round(ctx._loopMax * 0.1)));

    // On the first user turn: apply keyword matching on top of the LLM-classified set.
    // Classification itself is the caller's responsibility (agentSend / runAgentTurn /
    // headless-runner) and must be awaited before runTurn is called.
    if (_histR(ctx._s).filter((m: any) => m.role === 'user').length === 1) {
        const _firstUser = _histR(ctx._s).find((m: any) => m.role === 'user');
        applyKeywordToolFilter(typeof _firstUser?.content === 'string' ? _firstUser.content : '', ctx._s);
    }

    const _wait429 = { ms: 0 };   // the 2-hour cloud-429 budget is the turn's, shared by every step's retry handler
    for (let step = 0; step < ctx._loopMax; step++) {
        ctx._droppedCalls = 0;   // only the last step's overflow counts at the end of the loop (a stale count from an earlier step told the person a call was dropped)
        if (_stopped()) return '*(break)*';
        const _paused = [...ctx._toolPauses].filter(([, until]) => step <= until).map(([t]) => t);
        ctx.turn.pausedTools = _paused.length ? new Set(_paused) : null;

        // ── history pruning ────────────────────────────────────────────────────
        // Prune directly on the event-log surface.
        const _pruSess = _getEvtSession(ctx._s);
        // Pruned older results make the next count smaller for a reason the added messages do not show: no ratio is learned from that step.
        if (_pruSess && pruneSessionHistory(_pruSess)) ctx._lastInputModel = '';

        const _cr = await _compactIfNeeded(ctx, step);
        if (_cr) return _cr.text;

        if ((ctx.ps._postCompactionTurns ?? 0) > 0) ctx.ps._postCompactionTurns!--;

        let thinkTask = ctx.placeholder.addThinkingTask({ histLen: _histR(ctx._s).length });

        _selectEndpoint(ctx, endpoint);

        let ep    = ctx.activeEndpoint ?? _defaultEndpoint();   // let: a rotation inside withRetry changes the endpoint that answers (L4)
        const _fallbackAtStart = ctx.turn.fallback;   // a fallback the retry layer sets during this call is the endpoint that answered (the strike must not go to the one that was refused)
        let _epKey = `${ep.provider ?? getProvider()}|${ep.model}`;

        // Pre-flight probe
        if (_endpointNeedsProbe.has(_epKey)) {
            const _probeOk = await _probeOAIEndpoint(ep);
            if (_probeOk) {
                _endpointNeedsProbe.delete(_epKey);
            } else {
                _markFlatCooldown(ep);
                thinkTask.append(`\n[${_epKey}][probe: unreachable — skipping]\n`, 'thinking');
                const fb = getRateLimitFallbackEndpoint();
                if (fb) { ctx.activeEndpoint = fb; ctx.turn.fallback = fb; thinkTask.setModel(modelFriendlyName(`${fb.provider}|${fb.model}`)); thinkTask.abort(); continue; }
            }
        }

        const _nudge = (text: any) => {
            const role = _nudgeRole(ep.provider ?? getProvider());
            return { role, content: role === 'user' ? `<nudge>${text}</nudge>` : text };
        };
        ctx._nudgeFn = _nudge;
        thinkTask.setModel(modelFriendlyName(_epKey));
        const last = _histR(ctx._s).at(-1);  // read from session
        thinkTask.setPrompt(typeof last?.content === 'string' ? stripInjected(last.content) || last.content : JSON.stringify(last, null, 2));

        let message;
        const _forceThisRequest = ctx._forceToolCall; ctx._forceToolCall = false;   // consumed here; a retry re-sends it
        try {
            message = await _requestWithRetry(ctx, { thinkTask, forceThisRequest: _forceThisRequest, wait429: _wait429, attended: _attended, step, toolFilterOverride });
        } catch (e: any) {
            const _rec = await _recoverFromCallError(ctx, e, { thinkTask, stopped: _stopped, abortSignal: _myAbort?.signal, nudge: _nudge, attended: _attended, epKey: _epKey });
            if (_rec === 'continue') continue;
            return _rec.text;
        }
        ctx._outerFailStreak = 0; ctx._cutOffStreak = 0; ctx._emptyStreak = 0; ctx._stallStreak = 0; ctx._compactStreak = 0; ctx._rejectedStreak = 0; ctx._last400Key = ''; ctx._promptRejected = false;   // a response came back whole
        if (!message) throw new Error('No response from model');
        const _rr = _recordResponse(ctx, message, ep, step, thinkTask);
        ep = _rr.ep; _epKey = _rr.epKey;
        const { usage, msg, reqMeta: _reqMeta } = _rr;

        const rawContent  = msg.content;
        const textContent = typeof rawContent === 'string' ? rawContent
            : (Array.isArray(rawContent) ? rawContent.map(p => p.text || '').join('') : String(rawContent ?? ''));

        if (softStopPending) { _dropUnansweredCalls(ctx._s, step); return textContent || '*(break)*'; }

        let calls = message.tool_calls || [];

        calls = _repairPseudoCalls(ctx, calls, textContent, step, thinkTask);

        // Log no-tool-call turns; tool-call turns are logged after _exec with results.
        if (!calls.length) {
            convoLogTurn({
                step, model: ep.model, provider: ep.provider ?? getProvider(),
                promptTokens: usage?.prompt_tokens, responseTokens: usage?.completion_tokens,
                cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? (usage as any)?.cached_tokens,   // absent when the provider sent none: unknown, not zero (Y003)
                response: textContent, toolCalls: [], loopDetected: false, ..._reqMeta,
                ..._loggedSystemPrompt(),
                lastUserMessage: (() => { try { const u = _histR(ctx._s).filter(m => m.role === 'user'); return typeof u[u.length-1]?.content === 'string' ? u[u.length-1].content : JSON.stringify(u[u.length-1]?.content); } catch { return ''; } })(),
            });
        }

        if (!calls.length) {
            const _sa = await _handleTextOnlyStep(ctx, textContent, usage, step, thinkTask, _nudge);
            if (_sa.do === 'return') return _sa.value;
            if (_sa.do === 'retry') { step--; }
            continue;
        }

        ctx.ps.substCheck = 0;
        ctx.ps.checkFires = {};
        // A text saved by missing_state_line was not the answer after all — the model went on
        // working. Drop it, so a closing bare COMPLETED asks for a summary instead of showing it.
        if (ctx.ps.savedByStateLine) { ctx.ps.saved = null; ctx.ps.savedByStateLine = false; }
        const _limit = await _stopAtStepLimit(ctx, step, textContent);
        if (_limit) return _limit.text;
        let _stepsLeftNudge: string | null = null;
        if (ctx._stepCount === _stepsLeftWarnAt) {
            const _left = ctx._loopMax - ctx._stepCount;
            // Autonomous runs (benchmarks, Cowork runner) end at the limit, so finish. Interactive chat
            // only pauses — the user can continue — so reach a clean stopping point rather than wrap up.
            _stepsLeftNudge = (ctx._s.workflowMode
                ? `${_left} steps left in this turn. Finish now: if you changed code, check that the change is applied (read the changed lines back, or git diff where git works) and end with COMPLETED; if the task asks for an answer, give it. Do not start new exploration.`
                : `${_left} steps left in this turn before it pauses. Reach a clean stopping point: finish the change you are making, don't start new ones, and leave files in a working state. The user can continue from there.`); // stored after this step's tool results, not between a call and its result (strict endpoints answer HTTP 400)
        }

        const _capped = await _capCalls(ctx, calls, step, textContent);
        if (_capped) return _capped.text;

        // Malformed tool-call arguments (deterministic tier): JSON.parse failures
        // silently became {} and the tool executed with empty args ("apply_patch: missing
        // required argument", "File not found: undefined"). Repair common LLM JSON defects
        // in place; when irreparable, the tool still runs (its error is real feedback) but
        // a targeted nudge explains the actual cause so the model re-emits valid JSON.
        // repairAllToolCalls owns the ordering: raw repair → normalize → name/envelope/execcode.
        const { bad: _badArgCalls, norm: _normCalls, hasEmptyCode: _hasEmptyCode } = repairAllToolCalls(calls);
        // The assistant message was logged before this repair: what the model's call was repaired to (a fenced argument string, a normalised name) goes into the log too,
        // or the next request shows the call as it was damaged (harness review of 2026-12-05, 1.1).
        for (let _i = 0; _i < calls.length; _i++) if (typeof _normCalls[_i]?.name === 'string' && _normCalls[_i].name && calls[_i]?.function) calls[_i].function.name = _normCalls[_i].name;   // the repaired name, not only the repaired arguments
        {
            const _sess = _getEvtSession(ctx._s), _last = _sess ? (_sess.events[_sess.surface[_sess.surface.length - 1]]?.data as any)?.message : null;
            const sameCalls = Array.isArray(_last?.tool_calls) && _last.tool_calls.length === calls.length && calls.every((c: any, i: number) => c?.function?.name === _last.tool_calls[i]?.function?.name && c?.function?.arguments === _last.tool_calls[i]?.function?.arguments);
            if (_last && !sameCalls) _replaceLastAssistantSurface(ctx._s, step, m => ({ ...m, tool_calls: calls.map((c: any) => ({ ...c, function: { ...c.function } })) }), 'call-repair');
        }
        const labels    = calls.map((tc: any) => toolLabel(tc.function.name, parseArgs(tc.function.arguments)));
        const toolTasks = ctx.placeholder.addToolStep(labels, { main: true });

        const oaiOldContents = await Promise.all(_normCalls.map((nc, i) => {
            const { name, args } = nc;
            return (name === 'write_file' && args?.path && args?.content) ? _readOldContent(args.path) : Promise.resolve(null);
        }));
        const _repeatedNames: string[] = [];
        // Repeat guard: a call that recently returned the same result REPEAT_LIMIT times is refused
        // (error result, not executed); after a few refusals the turn ends as BLOCKED below.
        const _toolStep = beginToolStep(ctx._repeatGuard, _normCalls, { paths: true });
        const _refused = _toolStep.refused;
        // A refused call made only of workspace reads pauses those tools for the next steps instead
        // of counting toward the turn stop: v0.60 SWE runs ended on read-only repeat stops with
        // 20–75 steps unused, 5 of 8 Verified ones with an empty patch. fetch_url is not paused — in
        // AutomationBench it is often the only tool that can act.
        const _readOnlyRefusal = _refused && _normCalls.every(c => _PAUSABLE_READ_TOOLS.has(c.name));
        // Pause now, so the refusal can say for how long.
        const _refusalPause = _readOnlyRefusal ? Math.max(...[...new Set(_normCalls.map(c => c.name))].map(t => _pauseTool(t, step))) : 0;
        const _exec = _refused
            ? _normCalls.map(({ name, args }, i) => {
                const _r = _toolStep.refusal();
                const result = _readOnlyRefusal
                    ? { error: `${_r.error} ${[...new Set(_normCalls.map(c => c.name))].join(' and ')} ${_normCalls.length > 1 ? 'are' : 'is'} paused ${pauseText(_refusalPause)}.` }
                    : _r;
                toolTasks?.[i]?.setOutput(JSON.stringify(result, null, 2));
                toolTasks?.[i]?.complete();
                return { name, args, result };
            })
            : await _untilAborted(_runToolCalls(_normCalls, toolTasks, {
                forWorker: false,
                blockedTools: ctx.turn.excludedTools,
                pausedTools: ctx.turn.pausedTools,
                onPause: (t) => _pauseTool(t, step),
                repeatCache: ctx._repeatCache,
                onRepeat: (name) => _repeatedNames.push(name),
                replFails: ctx._s._replaceFailures,
                signal: _myAbort?.signal ?? null,
            }));
        // Stopped while the tools ran: nothing of this step may reach the history (the next turn may already be running).
        if (_myAbort?.signal.aborted) { toolTasks?.forEach?.((t: any) => t?.abort?.()); _dropUnansweredCalls(ctx._s, step); return '*(break)*'; }   // a soft stop (pause after the step) still records the step
        // A read-only refusal is free only while there is budget left and the tool hasn't already been
        // taken away for the rest of the turn; after that it counts, so the turn ends cleanly instead
        // of cycling pause → re-ask → pause to the step cap (sympy-15875, scikit-learn-12471, django-15957).
        const _freeRefusal = _readOnlyRefusal && readRefusalIsFree(step, ctx._loopMax, _normCalls.map(c => ctx._pauseCount.get(c.name) ?? 0));
        ctx._repeatGuard = _toolStep.settle(_exec, { free: _freeRefusal, credit: true });
        // Failure streak (detectors.ts updateFailStreak): real progress resets it, real failures
        // add to it; read-only tools, silent exit-0 runs and missing-environment errors are neutral.
        // A diagnostic ls between failing attempts therefore neither masks nor extends a loop.
        const _prevToolFails = ctx.consecutiveToolFails;
        // Python files this step wrote or edited, for the "module has no attribute" check.
        noteAgentFiles(_exec.flatMap((r: any) => [
            ...(r.result?.error || !_WRITE_TOOLS_FOR_MODULES.has(r.name) ? [] : [r.args?.path ?? r.args?.filename ?? r.args?.file]),   // only a file the agent wrote: the path a read_file named is a library's, not its own
            ...(Array.isArray(r.result?.files_written) ? r.result.files_written : []),
        ]));
        ctx.consecutiveToolFails = updateFailStreak(ctx.consecutiveToolFails, _exec, READ_ONLY_TOOLS);
        _noteEmptyArgSteps(ctx.turn.fallback && ctx.turn.fallback !== _fallbackAtStart ? ctx.turn.fallback : ep, _refused ? [] : _exec, (fb) => { ctx.activeEndpoint = fb; ctx.turn.fallback = fb; });   // a repeat refusal is neutral
        const _failedThisStep = ctx.consecutiveToolFails > _prevToolFails;
        convoLogTurn({
            step, model: ep.model, provider: ep.provider ?? getProvider(),
            promptTokens: usage?.prompt_tokens, responseTokens: usage?.completion_tokens,
                cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? (usage as any)?.cached_tokens,   // absent when the provider sent none: unknown, not zero (Y003)
            response: textContent,
            toolCalls: _exec.map(r => ({ name: r.name, args: r.args, result: r.result, ms: (r as any).ms, ok: !(r.result?.error || r.result?.ok === false || (r.result?.exit_code != null && r.result.exit_code !== 0) || (r.result?.returncode != null && r.result.returncode !== 0)) })),   // run_git reports its exit as returncode   // a command that exited non-zero or a refused transition is not a success
            loopDetected: _repeatedNames.length > 0 || ctx.consecutiveToolFails >= 5, ..._reqMeta,
            ..._loggedSystemPrompt(),
            lastUserMessage: (() => { try { const u = _histR(ctx._s).filter(m => m.role === 'user'); return typeof u[u.length-1]?.content === 'string' ? u[u.length-1].content : JSON.stringify(u[u.length-1]?.content); } catch { return ''; } })(),
        });
        _noteStopAttempts(_exec, ctx.turn);   // before any stop below, so the step that ends the run is included
        // Checked after the log row, so the step that ends the run is in the step log.
        if (ctx.consecutiveToolFails >= MAX_CONSEC_TOOL_FAILS) { _dropUnansweredCalls(ctx._s, step); return await _gracefulSynthesis(`${MAX_CONSEC_TOOL_FAILS} consecutive tool failures with no progress`, textContent, ctx.turn); }
        const results = _exec.map((r, i) => ({ tc: calls[i], name: r.name, args: r.args, result: r.result }));
        _noteStopOutputs(results, ctx.turn);

        const oaiDiffs = _buildWriteDiffs(
            results.map(({ tc, name, args, result }) => ({ name, args, result, key: tc.id })),
            oaiOldContents
        );
        // Rewrites of this step's tool-call arguments in history, by call id. Write tools: content
        // replaced by the diff. Shell sent as Python that ran as bash: recorded as bash, so the
        // model sees the call that actually ran. With the call left as python and a "Ran as bash —
        // do not re-run it" note, 20% of the next calls were identical re-sends (8.5% after other
        // results; v0.58), and CTF 48 re-sent a call that had printed the flag 10 times.
        const _argEdits = new Map<string, (a: any) => any>();
        for (const [id, d] of oaiDiffs) _argEdits.set(id, (a: any) => ({ ...a, content: d, _contentCompressed: true }));
        for (const id of collectRanAsBash(results)) _argEdits.set(id, (a: any) => ({ ...a, language: 'bash' }));
        if (_argEdits.size) _patchLastAssistantArgs(ctx._s, step, _argEdits);

        const replaceFailNudge = await _getReplaceFailNudge(ctx._s._replaceFailures, ctx._s._replaceNudgeSent);
        const rewriteNudge = noteRewrites(ctx._rewrites, results);

        const resSig = JSON.stringify(results.map(r => ({ n: r.name, res: r.result })), _fpTrunc);
        const stalledPaths = new Set(calls.map((tc: any) => parseArgs(tc.function.arguments)?.path).filter(Boolean).map(_normPath)) as Set<string>;
        let stuckNudge;
        ({ resultHashes: ctx.resultHashes, stuckMsg: stuckNudge } = _updateStuckDetector(resSig, stalledPaths, ctx.resultHashes));
        ctx._stuckCallSigs = [...ctx._stuckCallSigs, _toolStep.callSig].slice(-3);
        if (stuckNudge && results.every(r => r.name === 'execute_code') && new Set(ctx._stuckCallSigs).size > 1)
            stuckNudge = sameOutputMsg(results.map(r => r.result?.stdout ?? r.result?.content ?? ''));
        let envFailNudge: string | null;
        ({ envFailSig: ctx._envFailSig, envFailCount: ctx._envFailCount, envFailTotal: ctx._envFailTotal, envFailMsg: envFailNudge } = _updateEnvFailureDetector(results, ctx._envFailSig, ctx._envFailCount, ctx._envFailTotal));

        const _sbc = parseInt(ls(KEYS.AGENT_STEP_BUDGET, String(getAgentMaxToolResult())), 10);
        const _stepBudgetChars = Number.isFinite(_sbc) && _sbc > 0 ? _sbc : getAgentMaxToolResult();
        const stepBudget = { remaining: _stepBudgetChars };

        const { forHist: _forHist, cycleNudge: _cycleNudge } = _stubRepeats(ctx, results);

        _appendToolResults(ctx, results, step, _forHist, stepBudget);

        // Browser chat: saved after each step, at most every 5 s. It was saved only when the turn ended, so a tab that crashed or was
        // killed mid-turn (a page under check_page that hung or ran out of memory) came back with the turn's work gone and an Autopilot
        // task's chat empty. Headless runs keep their own per-event persistence.
        _saveStepHistory(ctx);

        const _reactive = !(ctx.ps._postCompactionTurns ?? 0) && reactiveSkillGuidance(results.map(r => ({ name: r.name, args: r.args, result: r.result })));
        if (_reactive) { ctx._emitNudge('reactive_guidance', _nudge(_reactive)); ctx._forceToolCall = true; }
        // Experiment syntax_watch: a file left broken for 2 steps is named again (twice at most, the second time after 6 steps),
        // with every file that still does not parse.
        if (runtime.experiment('syntax_watch')) _syntaxWatch(ctx, ctx._syntaxSeen, step, _nudge);
        // Track successful file edits — feeds the completion gate ('edit' condition).
        // Exclude fg-tasks/ writes (e.g. fg-tasks/current.md setup) — those aren't code edits.
        _noteStepEdits(ctx, results);

        // ── Post-results nudge zone ─────────────────────────────────────────
        // Phase contract: this is the ONLY place user-role guidance may be appended
        // after tool execution — tool results are already in history above, so the
        // assistant tool_calls → role:'tool' pairing is intact.
        _emitResultNudges(ctx, { _stepsLeftNudge, _cycleNudge, stuckNudge, envFailNudge, replaceFailNudge, rewriteNudge, consecutiveToolFails: ctx.consecutiveToolFails, _failedThisStep, results, _repeatedNames, _droppedCalls: ctx._droppedCalls, _badArgCalls, _hasEmptyCode, _nudge });


        // ps.lastToolFailed removed — assigned but never read (T2.7).
        // ps.gateRequiresExecVerify removed — forced verification before COMPLETED caused
        // wasted turns on TAC/TerminalBench tasks where no test suite exists.

        // Empty-FS → bash fallback (CTF-36): repeated empty list_files → run ls -la directly
        await _emptyFsFallback(ctx, results);


        // The model kept issuing the refused call: stop instead of spending the step budget on it.
        if (ctx._repeatGuard.refused >= REPEAT_REFUSALS_BEFORE_STOP)
            return await _gracefulSynthesis(`it kept repeating calls that had already returned the same result many times`, textContent, ctx.turn);

        if (softStopPending) return '*(break)*';
    }
    // Retries and nudges advance `step` without a tool step, so the loop can end here before _stepCount reaches the limit: an interactive chat is then paused like at that limit, not stopped as BLOCKED (harness review 1.6).
    if (!ctx._s.workflowMode) return await _stepBudgetStopMessage(ctx._loopMax, ctx._droppedCalls > 0);   // unless the last step's reply had more calls than a turn runs
    return await _gracefulSynthesis('maximum step limit reached', '', ctx.turn);
}

// callLLM — raw single-attempt LLM call: preflight check, fetch, stream decode.
// No retry logic — callers embed this inside withRetry + _makeOAIRetryHandler.
// When ep can rotate between retries (e.g. callLLMComplete), build payload inside
// the withRetry lambda and pass the freshly-resolved ep + payload each attempt.
// onRequest: called with the payload object before the fetch (for debug/display).
// One request at a time per endpoint (Settings → Agent): the slot is held until the response is fully read.
// signal: the turn this call belongs to; without it the live turn's, which a later turn replaces (a stopped worker's call must not run on under the next turn's signal).
function callLLM(ep: any, payload: any, onChunk: (text: string, kind: string) => void, opts: { onRequest?: ((p: any) => void) | null; signal?: AbortSignal } = {}): Promise<any> {
    return withEndpointSlot(ep, opts.signal ?? activeAbortController?.signal, () => callLLMUngated(ep, payload, onChunk, opts));
}
async function callLLMUngated(
    ep: any,
    payload: any,
    onChunk: (text: string, kind: string) => void,
    { onRequest = null as ((p: any) => void) | null, signal = undefined as AbortSignal | undefined } = {}
): Promise<any> {
    const { url, key, model } = ep;
    const provider = ep.provider ?? getProvider();
    const isCustom = isCustomEndpoint(ep);

    // Preflight: known rate-limit window — bail before spending a request slot.
    const _waitMs = knownLimitWaitMs(ep);
    if (_waitMs > 0) {
        const _e: any = new Error(`HTTP 429 known rate limit (${model}: ${Math.ceil(_waitMs / 1000)}s)`);
        _e.retryAfterMs = _waitMs;
        _e.preFlight = true; // cooldown already set; retry handler must not extend it
        throw _e;
    }

    onRequest?.(payload);
    recordRequest(ep);

    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (key) headers['Authorization'] = `Bearer ${key}`;
    if (provider === 'nvidia') headers['Accept'] = 'text/event-stream';
    // OpenRouter identifies apps via HTTP-Referer + X-Title; used for analytics and
    // partner-tier quota allocation.
    // Vercel AI Gateway documents the same http-referer + x-title pair.
    if (provider === 'openrouter' || provider === 'vercel') {
        headers['HTTP-Referer'] = 'https://freegent.app/';
        headers['X-Title'] = 'FreeGent';    }

    const _effectiveProxy = ep.proxy ? getLocalApiProxy() : '';

    // Two-phase abort: connection-establishment timeout clears once headers arrive so it
    // cannot fire during the stream body read. AbortSignal.timeout() as a static timer
    // would kill active SSE streams mid-response (e.g. thinking models streaming past 90s).
    const _turnSig = signal ?? activeAbortController?.signal;   // taken once: the reply is read under the signal this request was sent with, not whatever turn is current by then (L8)
    const _conn = connectSignal(_turnSig, isCustom ? FETCH_TIMEOUT_CUSTOM_MS : FETCH_TIMEOUT_MS);
    const _connSig = _conn.signal;

    let resp: Response;
    // Serialise before the try: a TypeError from JSON.stringify is a bug, not a dropped connection.
    const _reqBody = JSON.stringify(payload);
    try {
        resp = _effectiveProxy
            ? await fetch(_effectiveProxy, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: _connSig,
                body: JSON.stringify({ url, method: 'POST', headers, body: _reqBody }),
            })
            : await fetch(url, { method: 'POST', headers, signal: _connSig, body: _reqBody });
    } catch (e) {
        throw asTransportError(e); // fetch only rejects when the request never completed
    } finally {
        _conn.clear(); // release timer — cannot abort the body reader after headers received
    }
    if (!resp.ok) throw await _httpErrorFromResponse(resp, `[${provider}|${model}]`);
    return decodeOAIResponse(resp, onChunk, _turnSig);
}

// Per-model count of text tool calls rescued by parseFnTagCalls (see callOAI).
const _fnTagStrips = new Map<string, number>();
const FN_TAG_STRIP_BENCH_AT = 6;
const FN_TAG_STRIP_BENCH_MS = 15 * 60_000;
// Steps in a row, per model, in which every tool call arrived with no arguments and was refused for a missing one. Chat logs 401e1d79,
// b969d7cc, 306f35dd (v0.96.53-55): nemotron-3-ultra on nvidia sent {} in 44 of 49 calls of one run and 16 of 18 of another, with the
// same model on openrouter in the same chats sending full arguments; the "arguments are being lost" refusal (tools.ts noteEmptyArgs)
// did not stop it, and the run ended BLOCKED or on the step limit. Like the text tool-call repairs above, a model that keeps doing
// this is benched, and the turn goes on with the next model in the list.
const EMPTY_ARG_BENCH_AT = 4;
const _emptyArgSteps = new Map<string, number>();
function _noteEmptyArgSteps(ep: any, exec: Array<{ args: any; result: any }>, switchTo: (fb: any) => void): void {
    if (!exec.length || isCustomEndpoint(ep)) return;
    const key = `${ep.provider ?? getProvider()}|${ep.model}`;
    if (!exec.every(r => isEmptyArgRefusal(r.args, r.result))) { _emptyArgSteps.delete(key); return; }
    const n = (_emptyArgSteps.get(key) ?? 0) + 1;
    if (n < EMPTY_ARG_BENCH_AT) { _emptyArgSteps.set(key, n); return; }
    _emptyArgSteps.delete(key);
    _markExactCooldown(ep, FN_TAG_STRIP_BENCH_MS);
    const fb = getRateLimitFallbackEndpoint();
    console.warn(`[tool-format] ${key}: ${n} steps of tool calls with empty arguments — benched for 15 min${fb ? `, switching to ${fb.provider}|${fb.model}` : ''}`);
    if (fb) switchTo(fb);
}

const FN_TAG_NOTE_MARKER = '\n\n## Tool-call format (this endpoint)\n';
const FN_TAG_NOTE = FN_TAG_NOTE_MARKER + 'This endpoint does not execute the tool schema natively — to call a tool, output exactly this tag as literal text: `<function=NAME>{"arg":"value"}</function>` (NAME is the tool name, the body is valid JSON arguments). Output ONLY the tag, nothing else on that line — no narration before it, no fabricated result after it. The real result arrives in the next turn.';
async function callOAI(onChunk: (chunk: string, ...rest: any[]) => void, onRequest: (r: any) => void, { localHistory = null as any[] | null, forWorker = false, endpointOverride = null as any, roleOverride = null as any, toolFilterOverride = null as Set<string> | null, maxTokens = null as number | null, inputTokensHint = 0, evtSession = null as AgentSession | null, evtStep = 0, forkPrefix = null as { system: string; tools: any[] | null } | null, forceToolCall = false, signal = undefined as AbortSignal | undefined } = {}): Promise<any> {
    // A saved priority list with no usable model (all paused, switched off or keyless) must not quietly fall back to the
    // built-in Gemini default: the request would go to a model the user never listed.
    // An empty list is the person's choice too (cleared, or emptied by the retirement of its only model): there is no default to fall back to.
    if (!endpointOverride && !getActiveMainModelList().length && (getMainModelList().length || mainModelListIsEmptyByChoice()))
        throw new Error(getMainModelList().length
            ? 'No model can be used: every model in the priority list is paused, switched off, has no API key or is ruled out by Settings → Privacy. Resume one in Settings → Models.'
            : 'No model is selected: the priority list is empty. Add a model in Settings → Models.');
    const ep = endpointOverride ?? oaiEndpoint();
    const { model } = ep;
    const provider = ep.provider ?? getProvider();
    const isNvidia = provider === 'nvidia';
    const _bsp = buildSystemPrompt;
    const _bwsp = buildWorkerSystemPrompt;
    if (!_bsp || !_bwsp) throw new Error('System prompt builders not available — reload the page (tools.js may not have loaded).');
    // isCustom triggers per-step token clamping below; definition shared with the payload builder.
    const isCustom    = isCustomEndpoint(ep);
    const isGoogle    = provider === 'google';
    let googleThinkBudget = isGoogle ? (forWorker ? getWorkerThinkingBudget() : thinkingLevelBudget('google')) : 0;
    // A model not marked as thinking is sent no level; only an explicit Off (0) still goes out. -1: no field.
    if (isGoogle && googleThinkBudget !== 0 && !modelSupportsThinking(provider, model)) googleThinkBudget = -1;
    const defaultMaxTokens = isNvidia ? 65536
        : (isGoogle && googleThinkBudget > 0 ? 65536
        : (isCustom ? getOAIContextTokens() : 32768));
    const toolFormat  = getModelToolFormat(provider, model);
    const hasTools    = toolFormat !== 'none';
    // fn-tag models get the same native `tools` JSON schema as 'openai'-format models (so they
    // know what's available), but this endpoint doesn't execute that schema — tool calls must be
    // written as a literal text tag, which nothing tells the model unless we say so explicitly.
    // Without this, compliance is inconsistent: sometimes a valid tag, sometimes bare narration
    // with no tag at all (silently not a tool call), occasionally a hallucinated fake tag+result.
    const _fnTagNote = toolFormat === 'fn-tag' ? FN_TAG_NOTE : '';
    // Forked worker: the parent's system prompt and tools (prefix-cache identity), but the tool-call note belongs to the endpoint that is being called: the
    // parent's is taken off the end and this endpoint's put on, so a child with another format is not told the parent's rules (codex R40-001). The prefix is still shared.
    const sysPrompt = forkPrefix ? forkPrefix.system.split(FN_TAG_NOTE_MARKER)[0] + _fnTagNote : (forWorker ? _bwsp(roleOverride) : _bsp()) + _fnTagNote;
    // log the request header (model, system prompt size, tool count).
    // evtSession / evtStep come from runTurn via the options object.
    if (evtSession) {
        _evtAppend(evtSession, 'request/header', {
            turn:            (evtSession as any)._evtTurn ?? 0,
            step:            evtStep,
            model:           ep.model,
            provider:        ep.provider ?? provider,
            systemPromptLen: sysPrompt.length,
            toolCount:       hasTools ? (activeTools?.() ?? []).length : 0,
        });
    }
    // Whether the endpoint was chosen by the default route or handed in (rotation, fallback, media, a worker) does not change what the model is: the same model gets
    // the same thinking controls (codex R4-001).
    const thinkBudget = isNvidia && modelSupportsThinking(provider, model)
        ? (forWorker ? getWorkerThinkingBudget() : thinkingLevelBudget('nvidia')) : 0;
    // A worker on a local endpoint follows the worker thinking-budget setting when the person has set one (Off turns thinking off for it, a number is its budget);
    // with none set it follows the main model's level, as before. The setting was read for Google and NVIDIA only (opencode §21).
    const _workerBudgetSet = forWorker && (() => { try { return localStorage.getItem('fg_worker_thinking_budget') !== null; } catch { return false; } })();
    const customThinkBudget = isCustom
        ? (_workerBudgetSet ? (() => { const wb = parseInt(ls('fg_worker_thinking_budget', '-1'), 10); return !Number.isFinite(wb) || wb === -1 ? thinkingLevelBudget('custom') : Math.max(0, wb); })() : thinkingLevelBudget('custom'))
        : 0; // 0 = off
    // Other hosted reasoning models follow the same setting; payload-builder owns which API fields they support.
    const hostedThinkBudget = !isCustom && !isGoogle && !isNvidia && modelSupportsThinking(provider, model)
        ? (_workerBudgetSet ? getWorkerThinkingBudget() : thinkingLevelBudget(provider)) : 0;
    // One budget for the endpoint's own kind. A model the catalog does not mark as a thinking model gets -1 ('default': no thinking field at all), not 0 ('off'): 0 sent
    // `enable_thinking:false` or `reasoning_effort:'none'` to models that have no such control (L9). Custom and Google endpoints decide their own.
    const _thinkingBudget = isNvidia ? (modelSupportsThinking(provider, model) ? thinkBudget : -1)
        : isCustom ? customThinkBudget
        : isGoogle ? googleThinkBudget
        : (modelSupportsThinking(provider, model) ? hostedThinkBudget : -1);
    // The history is the event log's projection (deriveMessages). A fn-tag model gets the text-tag
    // shape of it (fnTagMessages). Workers are excluded: their localOH is the authoritative history
    // (it includes the task message which is never added to the worker's event session). On step 0
    // deriveMessages() returns [] (only turn/start is logged) and the task would be silently lost.
    const _evtSessOAI = (evtSession && !forWorker) ? _getEvtSession(evtSession) : null;
    let _effectiveHist: any[] = _evtSessOAI ? _evtSessOAI.deriveMessages() : (localHistory ?? []);
    // The worker's own history is projected too: a worker on a text-tag endpoint was sent native tool-call blocks it was not set up to read (codex R39-001).
    if (toolFormat === 'fn-tag') _effectiveHist = fnTagMessages(_effectiveHist);
    // For custom endpoints, clamp max_tokens so prompt + output fits within the configured context window.
    // Prefer exact prompt_tokens from the previous response (inputTokensHint) + estimate of new messages
    // added since then; fall back to estimateTokens * 1.25 when no prior call exists.
    // 1.25x (not 1.1x): code-heavy content tokenises at ~3 chars/token vs the 4-char heuristic,
    // causing the estimate to run 15–25% low — a 10% buffer produces frequent 400s on benchmarks.
    let effectiveMaxTokens = maxTokens ?? defaultMaxTokens;
    if (isCustom) {
        const ctxWindow = getEndpointContextTokens(ep);
        // Build once; used by both branches below.
        const msgs = [{ role: 'system', content: sysPrompt }, ..._effectiveHist.filter(m => !(m.role === 'assistant' && m.content == null && !m.tool_calls?.length))];
        let estInput;
        if (inputTokensHint > 0) {
            // Exact base from last vLLM response + rough estimate of messages added since then.
            const estFull = Math.ceil(estimateTokens(msgs) * 1.25);
            estInput = Math.max(inputTokensHint + 512, estFull);
        } else {
            estInput = Math.ceil(estimateTokens(msgs) * 1.25);
        }
        const available = ctxWindow - estInput - 512;
        // Percentage floor: even if the estimate is accurate, never allocate more than 25% of
        // the context window for output — guards against compounding estimation error.
        const pctCap = Math.floor(ctxWindow * 0.25);
        const stepCap = _STEP_OUTPUT_CAP + Math.max(0, customThinkBudget);
        effectiveMaxTokens = Math.max(256, Math.min(effectiveMaxTokens, available, pctCap, stepCap));
    }
    // Sanitize history before sending:
    // 1. Drop bare assistant messages (content:null, no tool_calls) — these arise when
    //    _stripThinking empties a response; strict providers (Mistral, Devstral) reject them
    //    with HTTP 400 "Invalid assistant message: content=None tool_calls=None".
    // 2. Normalize mid-conversation role:'system' messages (NVIDIA nudges) to role:'user' —
    //    Mistral/Devstral reject system after position 0.
    let _hist = buildRequestMessages(_effectiveHist, provider);
    if (modelRefusesImages(`${provider}|${ep.model}`)) _hist = stripImageParts(_hist);
    // Guard: vLLM (Qwen3 Jinja2 template) raises "No user query found in messages." when
    // the messages array contains no user-role entry. This should never happen — the
    // invariant is that the first event appended to a session is the task's user message.
    // If it is violated (e.g. by surface corruption), fall back to the local-history anchor
    // so the request remains valid and a warning is logged for diagnosis.
    if (isCustom && !_hist.some((m: any) => m.role === 'user')) {
        console.warn('[callOAI] invariant: no user message in effective history —',
            'surface.length=', _evtSessOAI?.surface?.length ?? -1,
            'hist.length=', _hist.length,
            'last surface seqs=', JSON.stringify(_evtSessOAI?.surface?.slice(-5) ?? []));
        const _anchor = (localHistory ?? []).find((m: any) => m.role === 'user');
        if (_anchor) _hist = [_anchor, ..._hist];
    }
    // All provider quirks (thinking kwargs, cache keys, tool_choice suppression, top_p)
    // live in buildChatPayload — do not add per-provider fields here.
    const _ftc = forWorker ? false : forceToolCall;   // the main loop's per-turn flag; workers never force
    const payload = buildChatPayload(ep, {
        messages: [{ role: 'system', content: sysPrompt }, ..._hist],
        tools: forkPrefix ? forkPrefix.tools : (hasTools
            ? (() => {
                const turn = forWorker ? undefined : evtSession?.turnState as TurnState | undefined;   // workers have their own tool set
                const all = buildOAITools(forWorker, toolFilterOverride).filter(t => !turn?.excludedTools?.has(t.function?.name));
                if (!turn?.pausedTools) return all;
                // A pause never leaves the request without tools.
                const rest = all.filter(t => !turn.pausedTools!.has(t.function?.name));
                return rest.length ? rest : all;
            })()
            : null),
        temperature: getTemperature() as number,
        maxTokens: effectiveMaxTokens,
        stream: true,
        thinkingBudget: _thinkingBudget,
        preserveThinking: getPreserveThinking(),
        sampling: isCustom ? getSamplingParams() : null,
        forceToolCall: _ftc,
    });
    if (!forWorker) _lastMainRequest = { system: sysPrompt, tools: payload.tools ?? null, messages: payload.messages.slice(1) };
    // Wrap onChunk to timestamp each received token — used by the suspension recovery
    // discriminator in init.ts (_lastStreamChunkAt <= _hiddenAtMs → stream died = suspend).
    const _reqT0 = Date.now();
    let _firstChunkAt = 0;
    const _timestampedOnChunk = (chunk: string, ...rest: any[]) => {
        _lastStreamChunkAt = Date.now();
        if (!_firstChunkAt) _firstChunkAt = _lastStreamChunkAt;
        window._lastStreamChunkAt = _lastStreamChunkAt;
        onChunk(chunk, ...rest);
    };
    // Tool format learning for models not in model-caps' table (see getModelToolFormat).
    // Schema rejected → learn 'none' and resend right away without tools, so the turn goes on.
    // A model that takes none of the thinking controls we send (NVIDIA z-ai/glm-5.3: 400 "Unsupported parameter(s): `reasoning_budget`") is remembered,
    // and this request is resent without them: the worker that hit it was blocked for a setting, not for anything the task asked.
    // A model that wants the earlier replies' reasoning back (Vercel's Beam: 400 "Missing required parameter: 'messages[1].reasoning_content'")
    // is remembered the same way, and this request is resent with it (a stand-in where it was not kept).
    const _send = async (p: any) => {
        try { return await callLLM(ep, p, _timestampedOnChunk, { onRequest, signal }); }
        catch (e: any) {
            const _mkey = `${provider}|${model}`;
            if (isReasoningEchoDemand(e?.message) && !modelNeedsReasoningEcho(_mkey)) {
                markModelNeedsReasoningEcho(_mkey);
                console.warn(`[reasoning] ${_mkey}: wants the earlier replies' reasoning back — sent with it from now on:`, e.message);
                return await callLLM(ep, { ...p, messages: withReasoningEcho(p.messages) }, _timestampedOnChunk, { onRequest, signal });
            }
            if (!isThinkingFieldRefusal(e?.message) || !hasThinkingFields(p)) throw e;   // already marked but this request still has them: built before the mark (parallel workers), resend
            markModelRejectsThinkingFields(_mkey);
            console.warn(`[thinking] ${_mkey}: thinking controls rejected — sent without them from now on:`, e.message);
            _timestampedOnChunk(`\n[${_mkey}: does not accept the thinking setting, sending without it]\n`, 'error');
            return await callLLM(ep, stripThinkingFields(p), _timestampedOnChunk, { onRequest, signal });
        }
    };
    let result: any;
    try {
        result = await _send(payload);
    } catch (e: any) {
        if (!hasTools || forkPrefix || isToolFormatListed(provider, model) || !isToolsRejectedError(e)) throw e;
        recordToolFormat(provider, model, 'none');
        console.warn(`[tool-format] ${provider}/${model}: tools rejected — now 'none':`, e.message);
        const { tools: _t, tool_choice: _tc, ...noTools } = payload;
        noTools.messages = [{ role: 'system', content: forWorker ? _bwsp(roleOverride) : _bsp() }, ...payload.messages.slice(1)];
        // The first attempt may already have learned that this model refuses the thinking controls (the refusal came first, the tools one on the stripped retry):
        // the no-tools copy is built from the original payload and must not send them again, or `_send` would throw the thinking refusal it can no longer retry (codex R680).
        result = await _send(modelRejectsThinkingFields(`${provider}|${model}`) ? stripThinkingFields(noTools) : noTools);
    }
    // Native tool calls from a model that started as fn-tag by default → it is an 'openai' model.
    if (toolFormat === 'fn-tag' && result.tool_calls?.length && !isToolFormatListed(provider, model))
        recordToolFormat(provider, model, 'openai');
    // Fallback parser: also fires for 'openai' models when vLLM fails to parse the model's XML
    // tool-call syntax (e.g. ThinkingCap generating <invoke>/<execute_code> instead of
    // <tool_call>{json}</tool_call>). Formats whose tag *is* the name (D, F, G-b, H, K) match known tool names only; the
    // explicit wrappers (A, B, C, E) accept any name, and an unknown one ends as executeToolAsync's "Unknown tool" error, which
    // tells the model its name was wrong (role/worker ceilings apply before that). Nothing here may treat a parsed name as valid.
    if ((toolFormat === 'fn-tag' || toolFormat === 'openai') && result.content && !result.tool_calls?.length) {
        // The request itself can say a command is to be shown, not run: then a shell fence is the answer.
        const _lastAsk = [...(payload.messages ?? [])].reverse().find((m: any) => m.role === 'user' && !String(m.content ?? '').startsWith('<nudge>'));
        const _askText = typeof _lastAsk?.content === 'string' ? _lastAsk.content
            : Array.isArray(_lastAsk?.content) ? _lastAsk.content.map((p: any) => p?.text ?? '').join(' ') : '';
        const { tool_calls, cleaned } = parseFnTagCalls(result.content, { fenceRescue: !(toolFormat === 'openai' && runtime.experiment('no_openai_fence_rescue')) && !userForbidsExecution(_askText) });   // EXPERIMENT no_openai_fence_rescue (L5): an OpenAI-format model's prose fence is an answer, not a call
        if (tool_calls.length) {
            // Capture the pre-strip text before it's overwritten — this is otherwise gone
            // forever, and it's exactly what's needed to diagnose a model's tool-call
            // compliance (valid tag vs. bare narration vs. a hallucinated fake tag+result).
            sessionSaveRawMessage?.(activeChatId, { role: 'assistant', content: result.content, kind: 'fn_tag_strip' });
            result.content    = cleaned || null;
            result.tool_calls = tool_calls;
            // A model that keeps needing this repair (dots-3 wrote <dots_function_call>, then
            // typo'd tags until nothing parsed) is unreliable: bench it so rotation moves on.
            if (!forWorker && toolFormat === 'openai' && !isCustomEndpoint(ep)) {
                const key = `${provider}|${model}`;
                const n = (_fnTagStrips.get(key) ?? 0) + 1;
                _fnTagStrips.set(key, n);
                if (n >= FN_TAG_STRIP_BENCH_AT) {
                    _fnTagStrips.set(key, 0);
                    _markExactCooldown(ep, FN_TAG_STRIP_BENCH_MS);
                    console.warn(`[tool-format] ${key}: ${n} text tool calls repaired — benched for 15 min`);
                }
            }
        }
    }
    // The max_tokens actually sent: truncation checks compare completion_tokens against it,
    // because streamed vLLM responses report finish_reason "tool_calls" even when cut off.
    result._maxTokens = effectiveMaxTokens;
    result._latencyMs = Date.now() - _reqT0;
    result._ttftMs = _firstChunkAt ? _firstChunkAt - _reqT0 : null;
    repairToolCallIds(result.tool_calls);   // one id per call (codex R335)
    return result;
}

// Quick pre-flight probe: GET /v1/models to verify the endpoint is reachable before spending tokens.
// Returns true if the server is up (2xx or 4xx auth error), false on 5xx / network failure / timeout.
async function _probeOAIEndpoint(ep: any): Promise<boolean> {
    const probeUrl = ep.url.replace(/\/chat\/completions.*$/, '/models');
    const headers: Record<string, string> = {};
    if (ep.key) headers['Authorization'] = `Bearer ${ep.key}`;
    const signal   = combineSignals(null, 5_000);   // not AbortSignal.timeout: Safari before 16 has none
    try {
        const proxyUrl = ep.proxy ? getLocalApiProxy() : '';
        const resp = proxyUrl
            ? await fetch(proxyUrl, { method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
                body: JSON.stringify({ url: probeUrl, method: 'GET', headers, body: null }) })
            : await fetch(probeUrl, { method: 'GET', headers, signal });
        return resp.status < 500; // 2xx or 4xx (auth/not-found) = server is up
    } catch { return false; }
}

// Strip <think>/<thinking> blocks, stray close tags, and hallucinated self-completed tool calls
// from model content before storing in history.
// Hallucinated calls: some thinking models (nemotron) emit
//   <tool_call><tool_name>web_search</tool_name><result>{"source":...}</result></tool_call>
// as text — the tool was never actually executed and the result is fabricated. Stripping
// prevents poisoning history. Detection + logging + targeted nudge happen in _agentLoop.
// Note: Format A fn-tag calls use <tool_call><function=name>...</function></tool_call> — they
// do NOT contain <tool_name>, so the pattern below leaves them untouched (and they will
// have already been processed by parseFnTagCalls before _stripThinking runs anyway).
function _stripThinking(text: string): string {
    if (!text) return text;
    return text
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
        .replace(/<thought>[\s\S]*?<\/thought>/gi, '')    // Gemma
        .replace(/(<\/think>|<\/thinking>|<\/thought>)\s*/gi, '')
        .replace(/<tool_call>[\s\S]*?<tool_name>[\s\S]*?<\/tool_call>/gi, '')
        .replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '')
        .replace(/(<\/tool_call>|<tool_call>)\s*/gi, '')
        .trim();
}

// Window bridge for module consumers (workers, tools, llm-shared, agent-core) and
// headless: in JSDOM, module free-variable reads resolve through globalThis, which the
// bootstrap windowProxy forwards here. (Detectors → detectors.ts, history hygiene →
// history.ts, tool repair → tool-call-repair.ts — each bridges its own exports.)
Object.assign(window, { _compactThreshold, runTurn, callLLM, callOAI, getLastMainRequest, getTurnStopInfo, _runToolCalls, _validateStepOutput, _saveAnswer, _stripThinking, clearReplaceState, applyKeywordToolFilter });

// §7: named ES module exports alongside window bridge (harness adapter / headless import paths).
// Note: clearReplaceState is already exported via export function above.
// getAgentMaxSteps is re-exported here so headless callers can import it from a single loop module
// without also importing all of config.js.
export { runTurn, callOAI };
export { getAgentMaxSteps } from './config.js';
