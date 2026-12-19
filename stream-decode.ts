// stream-decode.ts — FreeGent: SSE reading and LLM response decoding.
//
// Pure input→message functions: take a fetch Response, return the assembled
// assistant message ({role, content, tool_calls?, usage}) while emitting chunks
// to the caller's onChunk(text, 'thinking'|'output') for live rendering.
//
//   readSSE            — SSE line reader with idle-timeout + [DONE] handling
//   streamOAICompat    — OAI-compatible streaming: reasoning/content phase machine
//                        (incl. the boundary-chunk rule — see tests/stream-oai.test.js),
//                        tool-call fragment assembly, Qwen3 name-artifact and
//                        python-kwargs argument sanitization
//   nonStreamOAICompat — non-streaming OAI decode (was stranded in llm-loops while
//                        its streaming sibling lived in llm-shared — reunified here)
//
// This is the layer where the v0.10 first-token-loss bug lived; keeping it a small
// tested module is the guard against that class.
//
// Follows the step-validator/…/model-router pattern: ES module, exports, window bridge.

import { redactText } from './secrets.js';
import { runtime } from './runtime.js';
import { storedCredentialValues } from './stored-credentials.js';
import { softStopPending, activeAbortController } from './state.js';
import { asTransportError } from './retry.js';
import { CONTENT_ARG_TOOLS } from './tool-effects.js';
import { pythonDictToJson } from './tool-call-repair.js';

// 90 s between any SSE bytes — safe for even the slowest streaming models (chunks arrive
// every few seconds at most). Short enough that a browser-killed connection (tab hidden,
// OS sleep, phone lock) is detected and retried by withRetry within ~90 s rather than 5 min.
const SSE_IDLE_TIMEOUT_MS = 90_000;
// A reply that is not streamed arrives whole, after the server has generated all of it: 90 s cut off a compaction on a local model (30 tokens/s, 8K tokens). The wait still ends, and Stop ends it at once (F-R19-1).
const NONSTREAM_BODY_TIMEOUT_MS = 300_000;
// Once the stream has delivered data the server is known alive, and some providers (NVIDIA
// NIM) send a tool call's arguments in one piece only when generation ends — writing a large
// file is minutes of silence after the opening narration. At 90 s those streams were cut
// every time and the narration returned as the whole reply (fg-chat 2026-09-27-00-54-06).
const SSE_MIDSTREAM_IDLE_TIMEOUT_MS = 5 * 60_000;


/** The value of a quoted string literal's interior (`first\nsecond`, `say \"hi\"`, `it\'s`), escapes decoded as JSON/Python write them. A form that is not
 *  a valid string (an unknown escape) is returned as it is, so nothing is made to look decoded that was not. */
function _decodeQuoted(inner: string, quote: string): string {
    let body = '';
    for (let i = 0; i < inner.length; i++) {
        const c = inner[i];
        if (c === '\\' && i + 1 < inner.length) {
            const n = inner[i + 1];
            if (n === "'") { body += "'"; i++; continue; }          // \' is a quote, which JSON has no escape for
            body += c + n; i++; continue;                           // any other escape is kept for JSON.parse below
        }
        body += c === '"' ? '\\"' : c;                            // a bare double quote inside a single-quoted string
    }
    try { return JSON.parse('"' + body + '"'); } catch { return inner; }
}

/** Turns SSE lines into JSON payloads. Events end at a blank line and may carry several `data:` lines, which join with "\n" (the
 *  spec; codex 402). A payload that is complete JSON on its own is delivered at once, so servers that never send the blank
 *  line between events still stream. `:` comments and other fields are ignored. */
export class SSEPayloads {
    private pending: string[] = [];
    private pendingChars = 0;
    /** One line, without its line break. Returns the payloads (parsed JSON) it completes, or the string "[DONE]". */
    line(raw: string): any[] {
        if (raw === '') return this.dispatch();
        if (raw.startsWith(':') || !raw.startsWith('data:')) return [];
        // "data:" then one optional space
        const payload = raw.slice(5).replace(/^ /, '');
        if (payload === '[DONE]' && !this.pending.length) return ['[DONE]'];
        this.pending.push(payload);
        this.pendingChars += payload.length + 1;
        // A stream of lines that never forms JSON must not grow without end (nor be re-joined and re-parsed in full on every line: that was
        // quadratic; hermes C11). One event is never this large.
        if (this.pending.length > MAX_EVENT_LINES || this.pendingChars > MAX_EVENT_CHARS) { this.reset(); console.warn('[SSE] an event grew past its limit without forming JSON; dropped'); return []; }
        // Only an event that begins like a JSON object or array, and a line that can end one, is worth a parse attempt; the others wait for the blank line.
        if (!/^\s*[{[]/.test(this.pending[0]) || !/[}\]]\s*$/.test(payload)) return [];
        const joined = this.pending.join('\n');
        if (!joined.trim()) { this.reset(); return []; }       // keep-alive / empty data line
        try { const v = JSON.parse(joined); this.reset(); return _chunks([v]); } catch { return []; }   // incomplete: wait for more lines
    }
    private reset(): void { this.pending = []; this.pendingChars = 0; }
    /** The event ended (blank line or end of stream): whatever is pending is parsed as is, else line by line. */
    dispatch(): any[] {
        if (!this.pending.length) return [];
        const parts = this.pending; this.reset();
        const joined = parts.join('\n');
        try { return _chunks([JSON.parse(joined)]); } catch { /* fall through */ }
        const out: any[] = [];
        for (const part of parts) {
            if (!part.trim()) continue;
            if (part === '[DONE]') { out.push('[DONE]'); continue; }
            try { out.push(..._chunks([JSON.parse(part)])); } catch (err) { console.warn('[SSE] JSON parse error:', String(err), 'payload:', part.slice(0, 120)); }
        }
        return out;
    }
}
const MAX_EVENT_LINES = 1000, MAX_EVENT_CHARS = 1 << 20;
/** Chunks of a stream are JSON objects. A parsed string such as "[DONE]" is data, not the end marker the callers look for. */
const _chunks = (vs: any[]): any[] => vs.filter(v => v !== null && typeof v === 'object');
// A line break is CRLF, CR or LF (SSE spec). A CR at the very end of the buffer may be half of a CRLF: it waits for the next chunk.
const _SSE_BREAK = /\r\n|\r(?!$)|\n/;

const SSE_MAX_PENDING_CHARS = 2 * 1024 * 1024;
export async function* readSSE(resp: any, turnSignal?: AbortSignal) {
    // Safari < 14.1: response.body (ReadableStream) is null for fetch responses.
    // The Streams API was wired up to fetch only in Safari 14.1 (March 2021).
    // Fall back to a single resp.text() read, then parse SSE lines from the
    // accumulated text. No incremental chunks, but correct on Safari 12 / iOS 12.
    // The whole body is one read here, so its bound is the mid-stream idle limit as a total, and Stop ends the wait: a reply that kept the
    // connection open, or stalled without closing, left the turn pending for good (codex R332).
    if (!resp.body) {
        const signal: AbortSignal | undefined = turnSignal ?? activeAbortController?.signal;
        let timer: ReturnType<typeof setTimeout> | undefined, onAbort: (() => void) | undefined;
        const text: string = await Promise.race([
            resp.text().catch((e: any) => { throw asTransportError(e); }),
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => reject(new Error('Stream idle timeout')), SSE_MIDSTREAM_IDLE_TIMEOUT_MS);
                if (!signal) return;
                onAbort = () => reject(new DOMException('The operation was aborted.', 'AbortError'));
                if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true });
            }),
        ]).finally(() => { clearTimeout(timer); if (onAbort) signal?.removeEventListener('abort', onAbort); });
        const ev = new SSEPayloads();
        for (const line of [...text.split(/\r\n|\r|\n/), '']) for (const v of ev.line(line)) { if (v === '[DONE]') return; yield v; }
        return;
    }
    const reader  = resp.body.getReader();
    const decoder = new TextDecoder();
    let buffer: string = '';
    let gotData = false;
    let ended = false;   // the body reached its end by itself; any other way out of this generator leaves the producer open unless it is cancelled
    const events = new SSEPayloads();
    // Stop must end the read even where the engine does not reject a pending read() when the request is aborted: with WebKit the
    // turn then never unwound, and every later send was refused as "already preparing" until the page was reloaded (campaign 5).
    const signal: AbortSignal | undefined = turnSignal ?? activeAbortController?.signal;
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_, reject) => {
        if (!signal) return;
        const fail = () => { reader.cancel().catch(() => {}); reject(new DOMException('The operation was aborted.', 'AbortError')); };
        if (signal.aborted) { fail(); return; }
        onAbort = fail; signal.addEventListener('abort', fail, { once: true });
    });
    aborted.catch(() => {});   // never an unhandled rejection when the read ends first
    try {
        while (true) {
            let timerId: ReturnType<typeof setTimeout>;
            const { done, value } = await Promise.race([
                aborted,
                reader.read().catch((e: any) => { throw asTransportError(e); }), // a broken stream, not a bug
                new Promise((_, reject) => {
                    timerId = setTimeout(() => {
                        reader.cancel().catch(() => {}); // close connection so server isn't left processing
                        reject(new Error('Stream idle timeout'));
                    }, gotData ? SSE_MIDSTREAM_IDLE_TIMEOUT_MS : SSE_IDLE_TIMEOUT_MS);
                }),
            ]).finally(() => clearTimeout(timerId));
            if (done) { ended = true; break; }
            gotData = true;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(_SSE_BREAK);
            buffer = lines.pop()!;
            if (buffer.length > SSE_MAX_PENDING_CHARS) { reader.cancel().catch(() => {}); throw new Error('Stream sent a line over 2 MB without a line break'); }   // the line-length cap of SSEPayloads only sees complete lines
            for (const line of lines) for (const v of events.line(line)) { if (v === '[DONE]') return; yield v; }
        }
        // End of stream: a last line without its break, then the event it belongs to
        for (const line of [buffer.replace(/\r$/, ''), '']) for (const v of events.line(line)) { if (v === '[DONE]') return; yield v; }
    } finally {
        if (onAbort) signal?.removeEventListener('abort', onAbort);
        // [DONE], a consumer that stopped iterating (the EOS-token cutoff) or an error: tell the producer to stop before the lock is released.
        if (!ended) { try { reader.cancel().catch(() => {}); } catch {} }
        try { reader.releaseLock(); } catch {}
    }
}

// ── Thinking-tag helpers ──────────────────────────────────────────────────────
//
// Different models use different tag names for inline thinking content:
//   <think>    — Qwen3, many local models
//   <thinking> — DeepSeek, various cloud models
//   <thought>  — Gemma (Google DeepMind)
//
// All three are treated identically: content between tags → 'thinking' kind,
// everything outside → 'output' kind.

type TagMatch = { pos: number; len: number };
const _NO_MATCH: TagMatch = { pos: -1, len: 0 };

/** Find the earliest thinking-open tag at or after index `from`. */
function _thinkStart(s: string, from: number): TagMatch {
    const TAGS: [string, number][] = [['<think>', 7], ['<thinking>', 10], ['<thought>', 9]];
    let best = _NO_MATCH;
    for (const [tag, len] of TAGS) {
        const p = s.indexOf(tag, from);
        if (p !== -1 && (best.pos === -1 || p < best.pos)) best = { pos: p, len };
    }
    return best;
}

/** Find the earliest thinking-close tag at or after index `from`. */
function _thinkEnd(s: string, from: number): TagMatch {
    const TAGS: [string, number][] = [['</think>', 8], ['</thinking>', 11], ['</thought>', 10]];
    let best = _NO_MATCH;
    for (const [tag, len] of TAGS) {
        const p = s.indexOf(tag, from);
        if (p !== -1 && (best.pos === -1 || p < best.pos)) best = { pos: p, len };
    }
    return best;
}

const _OPEN_TAGS = ['<think>', '<thinking>', '<thought>'], _CLOSE_TAGS = ['</think>', '</thinking>', '</thought>'];
/** How many characters at the end of `s` could be the start of one of `tags` (a delimiter cut by the server's partition of the text into deltas). */
function _partialTagSuffix(s: string, tags: string[]): number {
    let best = 0;
    for (const tag of tags) for (let k = Math.min(tag.length - 1, s.length); k > best; k--) if (s.endsWith(tag.slice(0, k))) { best = k; break; }
    return best;
}

// ── Degenerate-output check ───────────────────────────────────────────────────
// A model that falls into a repetition loop keeps generating until the output cap: v0.60 had 253
// such cut-offs (2.02M tokens, 38% of everything generated), most of them repeated lines, a URL
// query growing `a|b|a_b|…` for 8K tokens, or the same comment line in execute_code. Checked on the
// tail of the text and of each tool call's arguments as they stream; null when the output looks
// normal. Short outputs are never checked — normal steps are 40–200 tokens.
export const DEGENERATE_MIN_CHARS = 3000;
const _DEGEN_TAIL = 2000;
// Tools whose arguments are file content: a generated CSV, fixture or padding is legitimately
// periodic, so these are only checked once the payload is far past a normal step. A real runaway
// still reaches this length well before the output cap.
const DEGENERATE_MIN_CHARS_CONTENT = 20000;
export function _degenerateTail(s: string, minChars = DEGENERATE_MIN_CHARS): string | null {
    if (s.length < minChars) return null;
    const t = s.slice(-_DEGEN_TAIL);
    // 1. Exactly periodic tail: one unit (up to 200 chars) repeated over the last 1,000+ chars.
    for (let p = 1; p <= 200; p++) {
        const span = Math.max(1000, p * 6);
        if (span > t.length) break;
        let ok = true;
        for (let i = t.length - span + p; i < t.length; i++) if (t[i] !== t[i - p]) { ok = false; break; }
        if (ok) return `the same ${p}-character sequence repeated`;
    }
    // 2. Few distinct items: lines, or `|`/`,`-separated terms in a query string.
    const items = t.split(/\\n|\n|\||,/).map(x => x.trim()).filter(x => x.length >= 4);
    if (items.length >= 40 && new Set(items).size / items.length < 0.3) return 'the same few lines or terms repeated';
    return null;
}
// A fetch_url URL this long is a runaway query, not an address.
const _RUNAWAY_URL_RE = /"url"\s*:\s*"[^"]{2000}/;

export async function streamOAICompat(resp: any, onChunk: any, turnSignal?: AbortSignal) {
    // Null prototype, and an index that is a non-negative integer: a chunk with index "__proto__" reached Object.prototype (codex R334).
    const tcMap: Record<string, any> = Object.create(null);
    const tcById: Record<string, number> = Object.create(null);   // a call's id -> its entry: a fragment that repeats an id already seen goes to that call, whatever index it carries (review of 1ce6f86)
    const tcRoute: Record<number, number> = Object.create(null);   // an index a server reused for another call -> the entry that call got
    let degenerate: string | null = null;
    let _checkedAt = 0;   // output length (text + tool arguments) at the last degenerate check
    const _grown = () => content.length + Object.values(tcMap).reduce((n: number, tc: any) => n + tc.function.arguments.length, 0);
    let content: string          = '';
    let reasoningContent: string = '';
    let usage: any    = null;
    let finish_reason: string | null = null;
    let inThink: boolean  = false;
    // A thinking tag can arrive in two deltas ("<th" + "ink>"). The end of a delta that could begin a tag waits for the next one, so the same text gives
    // the same output however the server cut it (a split open tag leaked the reasoning, a split close tag swallowed the answer: codex R27-001).
    let tagCarry = '';
    const _withCarry = (piece: string): string => {
        const whole = tagCarry + piece;
        // Which tag could the end of the text be the start of? That depends on whether the text itself opens or closes a block first.
        let endInThink = inThink;
        for (let i = 0; i < whole.length;) {
            const m = endInThink ? _thinkEnd(whole, i) : _thinkStart(whole, i);
            if (m.pos === -1) break;
            endInThink = !endInThink; i = m.pos + m.len;
        }
        const hold = _partialTagSuffix(whole, endInThink ? _CLOSE_TAGS : _OPEN_TAGS);
        tagCarry = hold ? whole.slice(-hold) : '';
        return hold ? whole.slice(0, -hold) : whole;
    };
    let hasReasoningField: boolean = false;
    let reasoningEnded: boolean    = false;
    try { for await (const chunk of readSSE(resp, turnSignal)) {
        // Redacted like _httpErrorFromResponse: an error event in a 200 stream reaches the chat too (codex review of 8182828).
        if (chunk.error) throw new Error(`HTTP 500: ${redactText(String(chunk.error.message || 'Stream error'), storedCredentialValues())}`);
        if (chunk.usage) usage = chunk.usage;
        // Track finish_reason before the delta guard — some providers send it on a chunk
        // with no delta (or null delta), which the guard below would skip.
        const _chunkFR = chunk.choices?.[0]?.finish_reason;
        if (_chunkFR != null) finish_reason = _chunkFR;
        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;
        // Use ?? so if both fields are present (Nemotron sends same text in both), only one fires.
        const _rc = delta.reasoning_content ?? delta.reasoning;
        if (_rc) {
            hasReasoningField = true; onChunk(_rc, 'thinking'); reasoningContent += _rc;
        }
        // Detect transition: first delta with no reasoning_content after reasoning started = response phase
        if (hasReasoningField && !reasoningEnded && !delta.reasoning_content && !delta.reasoning) {
            reasoningEnded = true;
        }
        if (delta.content) {
            // Strip literal EOS/pad tokens that some quantized models emit mid-stream.
            // <|endoftext|> is Qwen's pad token; if it appears, truncate the stream here.
            const _eosIdx = delta.content.indexOf('<|endoftext|>');
            if (_eosIdx !== -1) {
                if (_eosIdx > 0) {
                    const _pre = delta.content.slice(0, _eosIdx);
                    content += _pre; onChunk(_pre, 'output');
                }
                break; // treat as [DONE]
            }
            // While reasoning_content is actively flowing, content is a duplicate of the reasoning
            // stream (models like Nemotron and Step 3.5 Flash echo thinking in both fields).
            // Suppress content until reasoning ends; then emit normally.
            //
            // Boundary chunk exception: vLLM can pack the LAST reasoning tokens and the FIRST
            // content tokens into one SSE chunk (routine under speculative decoding). Discarding
            // content there ate the first token of every answer produced with reasoning enabled
            // (v0.10: "icoCTF{…}" flags, leading hex digit, "29"→"9"). The echo models this
            // suppression exists for send the SAME text in both fields — so only suppress when
            // content matches this delta's reasoning text; distinct content IS the transition.
            if (hasReasoningField && !reasoningEnded && delta.content !== _rc) {
                reasoningEnded = true;
            }
            if (hasReasoningField && !reasoningEnded) {
                // Still in thinking phase — parse <think>/<thought> for state tracking but discard the text
                let raw: string = _withCarry(delta.content), i: number = 0;
                while (i < raw.length) {
                    if (!inThink) {
                        const s = _thinkStart(raw, i);
                        if (s.pos === -1) { i = raw.length; }
                        else { inThink = true; i = s.pos + s.len; }
                    } else {
                        const e = _thinkEnd(raw, i);
                        if (e.pos === -1) { i = raw.length; }
                        else { inThink = false; i = e.pos + e.len; }
                    }
                }
            } else {
                let raw: string = _withCarry(delta.content), out: string = '', i: number = 0;
                while (i < raw.length) {
                    if (!inThink) {
                        // Match <think> (Qwen3), <thinking> (DeepSeek/others), <thought> (Gemma)
                        const s = _thinkStart(raw, i);
                        if (s.pos === -1) { out += raw.slice(i); i = raw.length; }
                        else { out += raw.slice(i, s.pos); inThink = true; i = s.pos + s.len; }
                    } else {
                        const e = _thinkEnd(raw, i);
                        if (e.pos === -1) { onChunk(raw.slice(i), 'thinking'); i = raw.length; }
                        else { onChunk(raw.slice(i, e.pos), 'thinking'); inThink = false; i = e.pos + e.len; }
                    }
                }
                if (out) { content += out; onChunk(out, 'output'); }
            }
        }
        if (delta.tool_calls) {
            for (const tc of delta.tool_calls) {
                const _n = Number(tc.index ?? 0);
                let idx = Number.isSafeInteger(_n) && _n >= 0 ? _n : 0;
                // Some servers stream every parallel call with index 0 (or none): a new id at an index that already holds another id is a new call, and later
                // fragments for that index go to it (review 2026-11-11 F03). One call carries its id once or repeats the same one.
                idx = tcRoute[idx] ?? idx;
                if (tc.id && tcById[tc.id] !== undefined) idx = tcById[tc.id];
                else if (tc.id && tcMap[idx]?.id && tcMap[idx].id !== tc.id) {
                    const orig = Number.isSafeInteger(_n) && _n >= 0 ? _n : 0;
                    idx = Math.max(-1, ...Object.keys(tcMap).map(Number)) + 1;
                    tcRoute[orig] = idx;
                }
                if (!tcMap[idx]) tcMap[idx] = { id: '', type: 'function', function: { name: '', arguments: '' } };
                if (tc.id)                  { tcMap[idx].id = tc.id; tcById[tc.id] = idx; }
                if (tc.extra_content)       tcMap[idx].extra_content = tc.extra_content;   // Gemini 3: the call's thought signature, which the next request must carry (payload-builder withThoughtSignatures)
                if (tc.function?.name)      tcMap[idx].function.name      += tc.function.name;
                // Arguments sent as an object (some servers do) are written out as JSON, not joined as "[object Object]".
                if (tc.function?.arguments) tcMap[idx].function.arguments += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
            }
        }
        const _n = _grown();
        if (_n - _checkedAt >= 1000) {
            _checkedAt = _n;
            degenerate = _degenerateTail(content);
            for (const tc of Object.values(tcMap) as any[]) {
                if (degenerate) break;
                const a = tc.function.arguments;
                degenerate = tc.function.name === 'fetch_url' && _RUNAWAY_URL_RE.test(a)
                    ? 'a fetch_url URL over 2,000 characters'
                    : _degenerateTail(a, CONTENT_ARG_TOOLS.has(tc.function.name) ? DEGENERATE_MIN_CHARS_CONTENT : DEGENERATE_MIN_CHARS);
            }
            if (degenerate) break;
        }
    } } catch (e: any) {
        // Idle timeout mid-stream: return what arrived rather than retrying from scratch and losing it,
        // but flag it — the response is cut off, not finished. Unflagged, the partial narration
        // ("Let me write the game file…") read as a complete text-only reply and the half-sent
        // tool call was lost. Partial tool-call arguments are dropped: they are not valid calls.
        if (/idle timeout/i.test(e.message) && content) {
            if (finish_reason == null) {
                finish_reason = 'idle_timeout';
                for (const k of Object.keys(tcMap)) delete tcMap[k];
            }
        }
        else if (e.name !== 'AbortError' || !softStopPending) throw e;
        else if (finish_reason == null) for (const k of Object.keys(tcMap)) delete tcMap[k];   // a stop mid-call: half-sent arguments are not a call to run
    }
    // What was held back at the end of the stream was never a tag: it is text.
    if (tagCarry) {
        if (inThink) onChunk(tagCarry, 'thinking');
        else { content += tagCarry; onChunk(tagCarry, 'output'); }
        tagCarry = '';
    }
    if (degenerate) {
        // Close the connection so the server stops generating, and report it like a cut-off at the
        // token cap: the caller discards the response and tells the model why.
        try { await resp.body?.cancel?.(); } catch {}
        finish_reason = 'repetition';
        const _chars = _grown();
        usage = { ...(usage ?? {}), completion_tokens: usage?.completion_tokens ?? Math.round(_chars / 4) };
    }
    // EXPERIMENT no_reasoning_promote (L5): a reply that is only reasoning stays reasoning. By default it is shown and kept as the answer, which put the model's private chain of thought
    // into the history and fed it to the tool-tag parser.
    if (!content && reasoningContent && !runtime.experiment('no_reasoning_promote')) { content = reasoningContent; onChunk('', 'output'); }
    const tool_calls = Object.values(tcMap).filter(tc => tc.function.name);
    // Sanitize tool names and arguments.
    // Qwen3 sometimes embeds the full function-call signature in the name field, e.g.:
    //   name: 'search_workspace(pattern="sql")___function'  args: '{}'
    //   name: 'list_files()</function'                       args: '{}'
    // Strip suffixes and attempt to recover embedded kwargs into args when args are empty.
    for (const tc of tool_calls) {
        const rawName = tc.function.name || '';
        // Strip trailing XML/Qwen artifacts: ___function, </function>, </function_calls>, etc.
        // Linear: the suffix is found first and the whitespace before it trimmed after, so a name made of thousands of spaces cannot make the engine retry from every one (review of 4d7afa8).
        let cleanName = rawName;
        const closeAt = cleanName.search(/<\/function[^>]*>$/);
        if (closeAt >= 0) { let pre = cleanName.slice(0, closeAt).trimEnd(); if (pre.endsWith(')')) pre = pre.slice(0, -1).trimEnd(); cleanName = pre.includes('(') ? pre + ')' : pre; }   // a name with no call syntax stays a name (it became `list_files)`, a tool that does not exist: harness review 2.5)
        const sufAt = cleanName.search(/___function[^(]*$/);
        if (sufAt >= 0) cleanName = cleanName.slice(0, sufAt).trimEnd();
        // If the name contains embedded args like `tool_name(key=val, ...)`, extract them.
        const parenIdx = cleanName.indexOf('(');
        if (parenIdx !== -1) {
            const baseName = cleanName.slice(0, parenIdx).trim();
            const kwargsStr = cleanName.slice(parenIdx + 1).replace(/\)\s*$/, '').trim();
            tc.function.name = baseName;
            // If args are empty and we have embedded kwargs, try to convert Python kwargs → JSON.
            const existingArgs = (tc.function.arguments || '').trim();
            if ((!existingArgs || existingArgs === '{}') && kwargsStr) {
                try {
                    // Convert Python-style kwargs: key=val → JSON entries. Quoted string
                    // values are lifted out FIRST so the keyword/literal regexes cannot
                    // mutate text inside them (e.g. code="x=1" or msg='True story') —
                    // regex conversion on raw text produced valid-but-corrupted args.
                    const _strs: any[] = [];
                    const skel = kwargsStr.replace(/'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"/g,
                        (m: any, s1: any, s2: any) => { _strs.push(_decodeQuoted(s1 ?? s2, s1 !== undefined ? "'" : '"')); return `\u0000${_strs.length - 1}\u0000`; });
                    const jsonStr = '{' + skel
                        .replace(/\bTrue\b/g, 'true').replace(/\bFalse\b/g, 'false').replace(/\bNone\b/g, 'null')
                        .replace(/(\w+)\s*=/g, '"$1":')
                        .replace(/\u0000(\d+)\u0000/g, (m: any, i: any) => JSON.stringify(_strs[+i])) + '}';
                    JSON.parse(jsonStr); // validate
                    tc.function.arguments = jsonStr;
                } catch { /* leave args as {} — better than nothing */ }
            }
        } else {
            tc.function.name = cleanName.trim();
        }
    }
    // Python-style dicts (single quotes) are made JSON here. Anything else that does not parse is left exactly as streamed, like the non-streaming decode:
    // repairAllToolCalls (tool-call-repair.ts) owns the rest of the repair (fences) and the flagging of what cannot be repaired, and leaves valid JSON behind
    // for the next request (vLLM json.loads() each call's arguments). Replacing it here with '{}' hid both the original text and the diagnostic (codex R90).
    for (const tc of tool_calls) {
        if (typeof tc.function.arguments === 'string') {
            try { JSON.parse(tc.function.arguments); }
            catch { const r = pythonDictToJson(tc.function.arguments); if (r) tc.function.arguments = r; /* else repaired or flagged downstream */ }
        }
    }
    return { role: 'assistant', content: content || null,
        // Preserve reasoning_content so callers that feed history back to vLLM can re-insert
        // the <think> block via preserve_thinking in chat_template_kwargs (multi-turn continuity).
        ...(reasoningContent && { reasoning_content: reasoningContent }),
        ...(tool_calls.length && { tool_calls }), usage, finish_reason,
        ...(degenerate && { degenerate }) };
}

export async function nonStreamOAICompat(resp: any, onChunk: any, turnSignal?: AbortSignal) {
    // The connect timer is released once the headers arrive: a body that then stalls would hold the turn for good.
    let stall: ReturnType<typeof setTimeout>;
    // Stop ends the wait at once (the idle timer alone left it up to SSE_IDLE_TIMEOUT_MS, L8).
    const sig: AbortSignal | undefined = turnSignal ?? activeAbortController?.signal;
    let onAbort: (() => void) | undefined;
    const j = await Promise.race([resp.json().catch((e: any) => { throw e instanceof SyntaxError ? e : asTransportError(e); }),   // a body that died is a transport fault (retried); a body that is not JSON is not
        new Promise<never>((_, reject) => { stall = setTimeout(() => { resp.body?.cancel?.().catch?.(() => {}); reject(new Error('Stream idle timeout')); }, NONSTREAM_BODY_TIMEOUT_MS); }),
        new Promise<never>((_, reject) => {
            if (!sig) return;
            const fail = () => { resp.body?.cancel?.().catch?.(() => {}); reject(new DOMException('The operation was aborted.', 'AbortError')); };
            if (sig.aborted) return;   // a request sent under an already-stopped signal was refused by fetch itself; a body that is here is read
            onAbort = fail; sig.addEventListener('abort', fail, { once: true });
        })]).finally(() => { clearTimeout(stall); if (onAbort) sig?.removeEventListener('abort', onAbort); });
    if (j.error) throw new Error(redactText(String(j.error.message || 'Provider error'), storedCredentialValues()));   // a 200 JSON error envelope
    const msg = j.choices?.[0]?.message || {};
    let reasoning_content = msg.reasoning_content || msg.reasoning || '';
    let content           = msg.content || '';
    // Inline reasoning blocks (<think>, <thinking>, <thought> — Gemma 4 on Google's API) are
    // reasoning, as in the streaming decoder; an unclosed block (cut off at max_tokens) is all
    // reasoning. Without this a non-streamed reply showed the model's thoughts as its answer.
    if (typeof content === 'string' && /<(?:think|thinking|thought)>/i.test(content)) {
        const inline: string[] = [];
        content = content
            .replace(/<(think|thinking|thought)>([\s\S]*?)<\/\1>\n?/gi, (_m: string, _t: string, body: string) => { inline.push(body); return ''; })
            .replace(/<(?:think|thinking|thought)>([\s\S]*)$/i, (_m: string, body: string) => { inline.push(body); return ''; });
        if (inline.length) reasoning_content = [reasoning_content, ...inline].filter(Boolean).join('\n');
    }
    if (reasoning_content) onChunk(reasoning_content, 'thinking');
    if (content)           onChunk(content,            'output');
    const effective = content || (runtime.experiment('no_reasoning_promote') ? null : reasoning_content) || null;   // see no_reasoning_promote above
    const tool_calls = (msg.tool_calls || []).filter((tc: any) => tc.function?.name);
    const finish_reason: string | null = j.choices?.[0]?.finish_reason ?? null;
    // Preserve reasoning_content for history — vLLM re-inserts it as <think> via preserve_thinking.
    return { role: 'assistant', content: effective,
        ...(reasoning_content && { reasoning_content }),
        ...(tool_calls.length && { tool_calls }), usage: j.usage, finish_reason };
}

// Dispatches to streamOAICompat or nonStreamOAICompat based on content-type.
// Callers should prefer this over the individual functions to avoid duplicating
// the content-type branch.
export async function decodeOAIResponse(resp: any, onChunk: any, turnSignal?: AbortSignal) {
    const ct = resp.headers?.get?.('content-type') ?? '';
    // A 200 web page (proxy error page, captive portal, wrong URL) is not a reply: say so instead of the JSON parser's
    // "Unexpected end of JSON input", which was retried as a server fault for as long as the retry limit allowed.
    if (/text\/html/i.test(ct)) throw new Error(`HTTP 200: the endpoint answered with a web page (${ct.split(';')[0].trim()}), not an API response. Check the endpoint URL and any proxy in front of it.`);
    return /text\/event-stream/i.test(ct)
        ? streamOAICompat(resp, onChunk, turnSignal)
        : nonStreamOAICompat(resp, onChunk, turnSignal);
}

// Window bridge for free-variable access from sibling modules (house pattern).

