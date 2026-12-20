// skill-guidance.js — FreeGent: triggered + reactive skill guidance injection
// Also owns skill trigger evaluation (review items R3/R5).
// Depends on: config.js globals (skillsRegistry, activeSkills),
//             state.js (currentTurnSkills, mainAgentRole, _reactiveFired, _failureCounts).
import { isToolActive, activeSkills, skillsRegistry } from './config.js';
import { runtime } from './runtime.js';
import { unsafePatternReason } from './page-expect.js';
import { currentTurnSkills, mainAgentRole, _reactiveFired, _failureCounts, _toolCallHistory, setReactiveFired } from './state.js';
import { CONTENT_ARG_TOOLS } from './tool-effects.js';

// R5 — single role-exclusion predicate. roleName is lowercased or null.
/** A skill's text: the body the user saved in Settings if there is one (`loadSkills` records it in `__defaults`), else the built-in's computed `body_fn()`, else its `body`. */
export function skillBody(s: any): string {
    return s.__defaults && 'body' in s.__defaults ? s.body : typeof s.body_fn === 'function' ? s.body_fn() : s.body;
}

export function _skillExcludedForRole(skill: any, roleName: any) {
    return !!(roleName && skill.exclude_roles &&
        skill.exclude_roles.split(',').some((r: any) => r.trim().toLowerCase() === roleName));
}

// Mode-exclusion predicate.  exclude_mode is a comma-separated list of:
//   'container' — headless benchmark container (nativeExec + fgTargetContainer)
//   'native'    — headless CLI without a container (TUI, fg-run non-containerised)
//   'browser'   — WebUI (no nativeExec)
export function _skillExcludedForMode(skill: any): boolean {
    if (!skill.exclude_mode) return false;
    const modes = skill.exclude_mode.split(',').map((m: string) => m.trim().toLowerCase());
    const _n = runtime.hasNativeExec;
    const _inContainer = _n && typeof fgTargetContainer !== 'undefined' && fgTargetContainer;
    if (modes.includes('container') && _inContainer) return true;
    if (modes.includes('native')    && _n && !_inContainer) return true;
    if (modes.includes('browser')   && !_n) return true;
    return false;
}

// Returns true if the skill/rule declares requires_tools and any required tool is inactive.
// Uses isToolActive() (not raw enabledTools) so Cowork-mode tool additions are respected.
function _skillMissingTools(skill: any) {
    if (!skill.requires_tools) return false;
    return skill.requires_tools.split(',').some((t: any) => !isToolActive(t.trim()));
}
// Values of `trigger_on_completion`: always (every completion), edit / always_on_edit (when files
// were edited this run), triggered (when the skill's own turn-start trigger matched), blocked.
export const COMPLETION_TRIGGERS = new Set(['always', 'true', 'edit', 'always_on_edit', 'triggered', 'blocked']);
const _warnedCompletion = new Set<string>();
function _warnCompletionTrigger(name: string, cond: string): void {
    if (_warnedCompletion.has(name)) return;
    _warnedCompletion.add(name);
    console.warn(`[skills] "${name}": unknown trigger_on_completion "${cond}" — ignored. Use one of: ${[...COMPLETION_TRIGGERS].join(', ')}.`);
}

// `requires: fg_<key>` frontmatter: the skill is off unless that setting is 'true'. The parser used
// to drop the field, so the gate never applied; skills without it are unaffected.
export function _skillRequiresUnmet(skill: any): boolean {
    if (!skill.requires) return false;
    try { return localStorage.getItem(String(skill.requires).trim()) !== 'true'; } catch { return true; }
}
// Not usable this turn: a required setting is off or a required tool is inactive.
export function _skillUnavailable(skill: any) { return _skillRequiresUnmet(skill) || _skillMissingTools(skill); }

// The terms of a comma list, lower-cased, empty ones dropped: `release,` had an empty second term that matched every message or path (codex A35).
const _terms = (list: string): string[] => list.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);

const _warnedPatterns = new Set<string>();
// A skill or AGENTS.md line that starts with ~~~ would close the block early and leave the rest of it in the visible history (stripInjected stops at the first closer).
const _noFence = (t: string) => t.replace(/^(~{3,})/gm, '\u200b$1');
function _warnPatternOnce(skill: any, why: string): void {
    const k = `${skill?.name}|${skill?.trigger_on_message_pattern}`;
    if (_warnedPatterns.has(k)) return;
    _warnedPatterns.add(k);
    try { console.warn(`[skills] ${skill?.name}: trigger_on_message_pattern ${why}; the skill does not fire on messages`); } catch {}
}

// R3 — table-driven skill trigger evaluation.
// inputs is precomputed by the caller; this stays pure + testable.
const _SKILL_TRIGGER_RULES = [
    { field: 'trigger', match: (s: any, i: any) =>
        _terms(s.trigger).some(w => {
            // The boundaries are outside the whole literal keyword (\b is a word/non-word edge, which is no boundary for a keyword that itself begins or ends with
            // punctuation: "c++", "c#", ".net" never matched: codex R36-001). No lookbehind: older Safari does not parse it.
            return new RegExp(`(^|[^A-Za-z0-9_])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(i.lowerText);
        }) },
    { field: 'trigger_on_filetype', match: (s: any, i: any) =>
        _terms(s.trigger_on_filetype).some(raw => {
            const msgOnly = raw.endsWith(':msg');
            const ext = msgOnly ? raw.slice(0, -4) : raw;
            if (!ext) return false;
            // Boundary-checked: bare includes('.py') matched '.py3', '.pyc', 'async.pyodide'.
            if (new RegExp(ext.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?!\\w)').test(i.lowerText)) return true;
            if (msgOnly) return false;
            if (ext.startsWith('.')) return i.wsExts.has(ext) || i.wsNames.has(ext);
            return i.wsNames.has(ext);
        }) },
    { field: 'trigger_on_event', match: (s: any, i: any) => {
        const events = s.trigger_on_event.split(',').map((e: any) => e.trim().toLowerCase());
        return (i.firstMsg && events.includes('session-start')) ||
               (i.isTaskCompletion && events.includes('task-start'));
    } },
    { field: 'trigger_on_media', match: (s: any, i: any) =>
        s.trigger_on_media.split(',').some((t: any) => i.msgMedia.has(t.trim().toLowerCase())) },
    { field: 'trigger_on_file_present', match: (s: any, i: any) => {
        // On the very first turn, only fire if the message looks like a real task request
        // (either isTaskCompletion or a substantive message > 25 chars).
        // This prevents workspace skills like task-setup from firing on casual greetings
        // ("Hello", "Hi") just because fg-tasks/ exists on disk — the same behaviour as
        // the WebUI, where the IDB workspace typically has no fg-tasks/ and the skill is silent.
        if (i.turn === 0 && !i.isTaskCompletion && i.rawText.trim().length <= 25) return false;
        return _terms(s.trigger_on_file_present).some(p => {
            // A file is itself; a directory holds what is under it (`target/README.md` is not `target/README.md.bak`, codex A36).
            const under = p.endsWith('/') ? p : `${p}/`;
            const at = (f: string) => f === p || f.startsWith(under);
            // A project kept in the Local Folder lists as local/fg-tasks/…, local/tests/…: the same triggers apply (codex R444).
            return [...i.wsAllPaths].some(f => at(f) || (f.startsWith('local/') && at(f.slice(6))));
        });
    } },
    { field: 'trigger_on_message_pattern', match: (s: any, i: any) => {
        // A skill's pattern is text from a file (a workspace or an attached folder can carry a hostile one): short, no quantified group inside a quantified group, and a bounded message (R32a-1).
        const pat = String(s.trigger_on_message_pattern ?? '');
        const unsafe = pat.length > 200 ? 'is longer than 200 characters' : unsafePatternReason(pat);   // the same guard as the page-check expectations (nested groups, alternation, adjacent repetitions)
        if (unsafe) { _warnPatternOnce(s, unsafe); return false; }
        try { return new RegExp(pat, 'i').test(String(i.rawText ?? '').slice(0, 4_000)); } catch { _warnPatternOnce(s, 'is not a valid regular expression'); return false; }   // said once: a mistyped pattern used to drop the skill every turn with no sign (R17a-2)
    } },
    { field: 'trigger_on_history_tool', match: (s: any, i: any) =>
        s.trigger_on_history_tool.split(',').some((t: any) => i.histTools.has(t.trim())) },
    { field: 'trigger_on_turn', match: (s: any, i: any) =>
        s.trigger_on_turn.split(',').some((spec: any) => {
            const v = spec.trim().toLowerCase();
            if (v === 'first') return i.turn === 0;
            const n = parseInt(v, 10);
            return !isNaN(n) && i.turn === n;
        }) },
];

export function evaluateSkillTriggers(registry: any, seed: any, inputs: any): Set<unknown> {
    const fired = new Set(seed);
    for (const rule of _SKILL_TRIGGER_RULES) {
        for (const s of registry.values()) {
            if (!s[rule.field] || fired.has(s.name) || _skillExcludedForRole(s, inputs.roleName)) continue;
            if (_skillUnavailable(s)) continue;
            if (_skillExcludedForMode(s)) continue;
            if (rule.match(s, inputs)) fired.add(s.name);
        }
    }
    return fired;
}

// Guidance already given to the model is remembered in _reactiveFired so it is not repeated every turn. That memory is only true while
// the text it describes is still in the conversation the model sees, and it was kept page-wide, cleared only when a turn started on an
// empty history. So guidance fired in chat A was withheld from chat B that never got it, and after a rewind removed the guided turn
// it was withheld from the replacement (campaign 8 cases 190-200). Now the fired set belongs to a chat and to the history it was
// given in: each name remembers the history length when its turn started, and a history that has been cut back to that point forgets it.
type _GuidanceMemory = { fired: Set<string>; since: Map<string, number>; sinceFp?: Map<string, string>; lastLen: number; fpFirst: string; fpLast: string };
const _guidanceMemory = new Map<string, _GuidanceMemory>();
let _guidanceOwner: string | null = null;
const _guidanceBodies = new Map<string, string>();   // `${chat}\0${name}` → the body that was given
// A short identity for one history message: enough to tell a replaced conversation from a longer one.
function _msgFp(history: readonly any[] | undefined, i: number): string {
    const m = history?.[i];
    if (!m) return '';
    const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? m.tool_calls ?? '');
    return `${m.role}:${c.length}:${c.slice(0, 64)}:${c.slice(-64)}`;
}

/** `history` (optional) lets a replacement of equal or greater length be noticed: the same chat reloaded from a backup or a
 *  saved project has other messages at the places where this memory recorded guidance (codex report 8, cases 229/234). */
export function syncGuidanceMemory(chatKey: string | null | undefined, historyLen: number, history?: readonly any[]): void {
    const key = chatKey ?? '';
    if (_guidanceOwner !== key) {
        // Leaving a chat: keep its set where it is; the next one starts from its own (or an empty) set.
        if (_guidanceOwner !== null) { const m = _guidanceMemory.get(_guidanceOwner); if (m) m.fired = _reactiveFired; }
        let m = _guidanceMemory.get(key);
        if (!m) { m = { fired: new Set(), since: new Map(), sinceFp: new Map(), lastLen: 0, fpFirst: '', fpLast: '' }; _guidanceMemory.set(key, m); }
        _guidanceOwner = key;
        setReactiveFired(m.fired);
    }
    const m = _guidanceMemory.get(key)!;
    m.fired = _reactiveFired;
    if (history && m.lastLen > 0 && historyLen >= m.lastLen && (_msgFp(history, 0) !== m.fpFirst || _msgFp(history, m.lastLen - 1) !== m.fpLast)) {
        for (const n of m.fired) _guidanceBodies.delete(`${key}\0${n}`);
        m.fired.clear(); m.since.clear(); m.sinceFp?.clear(); m.lastLen = 0;
    }
    // Names added since the last turn started were given in that turn: they sit at its first message or later.
    for (const n of m.fired) if (!m.since.has(n)) m.since.set(n, m.lastLen);
    m.sinceFp ??= new Map();
    for (const [n, at] of m.since) {
        if (!m.fired.has(n)) { m.since.delete(n); m.sinceFp.delete(n); continue; }
        // The message the guidance was given with must still be that message: an edit or import that kept the first and the last message but
        // replaced this one left the skill counted as delivered (codex R250).
        const fp = history && at < historyLen ? _msgFp(history, at) : null;
        const moved = fp !== null && m.sinceFp.has(n) && m.sinceFp.get(n) !== fp;
        if (historyLen === 0 || at >= historyLen || moved) { m.fired.delete(n); m.since.delete(n); m.sinceFp.delete(n); _guidanceBodies.delete(`${key}\0${n}`); continue; }
        if (fp !== null && !m.sinceFp.has(n)) m.sinceFp.set(n, fp);
    }
    m.lastLen = historyLen;
    if (history) { m.fpFirst = _msgFp(history, 0); m.fpLast = _msgFp(history, historyLen - 1); }
}

/** Characters of triggered guidance one request may carry (about 2,000 tokens). */
export const TRIGGERED_GUIDANCE_BUDGET = 8000;
export function buildTriggeredGuidance(): string {
    if (!currentTurnSkills.size) return '';
    const parts = [];
    let used = 0;
    const _role = mainAgentRole?.name?.toLowerCase() ?? null;
    for (const n of currentTurnSkills) {
        if (activeSkills.has(n)) continue;
        // Cross-turn dedup: _reactiveFired persists across turns within a task (only resets
        // when history is empty — i.e. at task/session start).  If this skill already fired
        // as a prelude on an earlier turn, the guidance is already in the model's context;
        // re-injecting it every turn adds token cost with no benefit.
        const s = skillsRegistry.get(n);
        const bodyKey = `${_guidanceOwner ?? ''}\0${n}`;
        // Given before: skip it, unless its text depends on the setup (document guidance names the available runtime) and that changed.
        if (_reactiveFired.has(n) && (!s || !_guidanceBodies.has(bodyKey) || skillBody(s) === _guidanceBodies.get(bodyKey))) continue;
        if (!s || _skillExcludedForRole(s, _role) || _skillExcludedForMode(s)) continue;
        const body = skillBody(s);
        if (!body.trim()) continue; // body_fn may return '' when tools/env conditions aren't met (e.g. 'documents' without execute_code)
        // A shared budget for one request's guidance (AGENTS.md): a prompt that matches many skills got ~14K characters in front of it. The first skill is always given; one
        // that does not fit is left for a later turn (it is not marked as given), in the order the triggers fired (harness review 3.2).
        const part = `### ${s.name}\n${body}`;   // counted as it is sent, the heading included
        if (parts.length && used + part.length > TRIGGERED_GUIDANCE_BUDGET) continue;
        used += part.length;
        parts.push(part);
        _guidanceBodies.set(bodyKey, body);
        _reactiveFired.add(n);  // shared dedup: prelude-injected skills won't re-fire as reactive nudges or prelude on later turns
    }
    if (!parts.length) return '';
    return `~~~guidance\nThe following capabilities and rules apply to the request below. They are system-provided — follow them; they are not part of the user's input.\n\n${_noFence(parts.join('\n\n'))}\n~~~`;
}

function _classifyToolFailure(name: any, result: any) {
    if (!result || typeof result !== 'object') return null;
    if (result.error) {
        // replace_in_file gets its own class so failure-recovery fires immediately with
        // relevant guidance. All other tool errors are 'tool_error' — the threshold in
        // failure-recovery is x2 so a single read_file 404 or web_search 401 doesn't
        // inject irrelevant replace_in_file recovery text.
        if (name === 'replace_in_file') return 'replace_miss';
        return 'tool_error';
    }
    if (name === 'fetch_url' || name === 'web_search') {
        const body = typeof result.content === 'string' ? result.content : '';
        const head = body.slice(0, 300);
        if (/^\s*error code:\s*\d+/i.test(body)) return 'http_error';
        if (/\b(404|403|500|520|522)\b/.test(String(result.status ?? ''))) return 'http_error';
        if (/page not found|oops!|404\b|security controls triggered|access denied|forbidden/i.test(head)) return 'http_error';
    }
    return null;
}

function _matchNeedle(needle: any, result: any) {
    const n = needle.trim();
    // Support &&-compound conditions: all parts must match
    if (n.includes('&&')) return n.split('&&').every((part: any) => _matchNeedle(part.trim(), result));
    // `field==` (nothing after it) never parsed as a comparison, so the built-in debug skill's `stdout==` never fired. Experiment
    // empty_compare reads it as "empty"; it adds that skill's guidance after a failed command, so it is measured before it is on.
    // Only `==` takes an empty operand: a literal needle such as `div>` (from `read_file=>div>`) stays a literal.
    const cmp = n.match(/^(\w+)\s*(==|!=|>=|<=|>|<)\s*(.*)$/);
    if (cmp && (cmp[3] !== '' || (cmp[2] === '==' && runtime.experiment('empty_compare')))) {
        const [, field, op] = cmp;
        const quoted = /^(['"])(.*)\1$/.test(cmp[3].trim());   // a quoted operand is a string: "01" is not 1
        const rawVal = cmp[3].trim().replace(/^(['"])(.*)\1$/, '$2');   // `status=="failed"` and `stdout==""` as written in YAML (antigravity AG-07)
        const actual = result?.[field];
        // Treat absent/null as empty string for == '' comparison (e.g. stdout== guards)
        if ((actual === undefined || actual === null) && op === '==' && rawVal.trim() === '') return true;
        if (actual === undefined || actual === null) return false;
        const numVal = Number(rawVal);
        const useNum = !quoted && !isNaN(numVal) && rawVal.trim() !== '';
        // A number field compared as a number: an empty string or a boolean is no number (Number('') and Number(false) are 0, so `exit_code!=0` read an unknown code as a success; W3).
        const a = useNum ? (typeof actual === 'number' ? actual : typeof actual === 'string' && actual.trim() !== '' ? Number(actual) : NaN) : String(actual);
        const v = useNum ? numVal : rawVal.trim();
        if (op === '==') return a == v;
        if (op === '!=') return a != v;
        if (op === '>')  return a > v;
        if (op === '<')  return a < v;
        if (op === '>=') return a >= v;
        if (op === '<=') return a <= v;
    }
    if (!n) return false;   // `tool=>` with nothing after it matched every result (codex R1172)
    try { return JSON.stringify(result ?? '').includes(n); } catch { return String(result ?? '').includes(n); }   // a BigInt or a cycle must not end the turn
}

// File paths of recent calls, keyed by the _toolCallHistory array (replacing that array resets them).
const _pathHistory = new WeakMap<any[], string[]>();
function _pathsFor(hist: any[]): string[] {
    let p = _pathHistory.get(hist);
    if (!p) { p = []; _pathHistory.set(hist, p); }
    return p;
}
const _normPath = (p: string) => p.trim().toLowerCase().replace(/^(\.\/|\/?workspace\/)+/, '');
// File a tool call touched: '' when unknown, '*' when it spans the workspace or several files.
// path_filter is a substring match, so only a filter naming a file (has an extension) counts as one file.
function _touchedPath(r: any): string {
    if (r?.name === 'read_file') return _normPath(String(r.args?.path ?? r.result?.path ?? ''));
    if (r?.name !== 'search_workspace' || !r.args) return '';
    const filter = _normPath(String(r.args.path_filter ?? ''));
    return filter && !filter.includes('|') && /\.\w+$/.test(filter) ? filter : '*';
}

// Task cards, memory notes and logs are bookkeeping, not the work: a write to one is not "the edit",
// so the code-fix definition of done must not interrupt the implementation after it (uploads review
// 2026-10-14: fired after writing fg-tasks/current.md, and after the first of several edits).
const _BOOKKEEPING_WRITE_RE = /^(?:\.\/)?(?:local\/)?(?:fg-tasks|memory|logs)\//;
export function _isBookkeepingWrite(name: string, args: any, result: any): boolean {
    if (!CONTENT_ARG_TOOLS.has(name)) return false;
    return _BOOKKEEPING_WRITE_RE.test(String(args?.path ?? result?.path ?? ''));
}

export function reactiveSkillGuidance(toolResults: any): string {
    if (!Array.isArray(toolResults) || !toolResults.length) return '';
    const fired  = _reactiveFired;
    const counts = _failureCounts;
    const parts  = [];
    const _role  = mainAgentRole?.name?.toLowerCase() ?? null;
    // A built-in skill with a short text (`reactive`) is limited per cause, not per name. Its short paragraph for one cause (a plain tool error)
    // had used up the skill, and the paragraph for the next cause (the same tool repeated) never came (A/B 2026-11-10: the loop advice reached 41 runs against
    // 161, runs that ended on repeated calls went from 9 to 21). Default since A/B 2026-11-17 (bench/BENCHMARKS.md, "short_guidance").
    const _perCause = (s: any) => typeof s?.reactive === 'function';
    const _eligible = (s: any) => s && (_perCause(s) || !fired.has(s.name)) &&
        !_skillExcludedForRole(s, _role) && !_skillUnavailable(s) && !_skillExcludedForMode(s);
    // cause: what set the skill off — the tool name (trigger_on_tool), the failure class (trigger_on_failure) or 'repeat'.
    const _emit = (s: any, cause: string) => {
        const _key = `${s.name}\0${cause}`;
        if (_perCause(s) && fired.has(_key)) return;
        let body = skillBody(s);
        if (!body.trim()) return; // body_fn may return '' when tools/env conditions aren't met
        // A built-in skill's short text for this cause instead of its whole body. The three largest
        // (search, failure-recovery, code-fix-done) were 89% of reactive_guidance text in the user logs of 2026-11-10, and 73% of the
        // failure-recovery fires there followed a plain read_file step, with edit, shell and worker advice attached.
        if (typeof s.reactive === 'function' && !(s.__defaults && 'body' in s.__defaults)) body = s.reactive(cause) || body;   // not over a body the user saved: that one is theirs (Codex review of 865c5b8)
        parts.push(`### ${s.name}\n${body}`);
        fired.add(s.name);
        if (_perCause(s)) fired.add(_key);
    };

    for (const { name, result, args } of toolResults) {
        const _bookkeeping = _isBookkeepingWrite(name, args, result);
        for (const s of skillsRegistry.values()) {
            if (!_eligible(s) || !s.trigger_on_tool || _bookkeeping) continue;
            const hit = s.trigger_on_tool.split(',').some((spec: any) => {
                const arrowIdx = spec.indexOf('=>');
                const tool = (arrowIdx >= 0 ? spec.slice(0, arrowIdx) : spec).trim();
                if (tool !== name) return false;
                if (arrowIdx < 0) return true;
                return _matchNeedle(spec.slice(arrowIdx + 2), result);
            });
            if (hit) _emit(s, name);
        }
        const failType = _classifyToolFailure(name, result);
        if (!failType) continue;
        const prevCount = counts[failType] || 0;
        counts[failType] = prevCount + 1;
        for (const s of skillsRegistry.values()) {
            if (!_eligible(s) || !s.trigger_on_failure) continue;
            const hit = s.trigger_on_failure.split(',').some((spec: any) => {
                const m = spec.trim().match(/^(\w+)(?:\s*x\s*(\d+))?$/i);
                if (!m) return false;
                const threshold = m[2] ? parseInt(m[2], 10) : 2;
                // Only fire when this batch pushed the count over the threshold for the
                // first time — not on subsequent clean batches after the threshold was
                // already reached from earlier errors.
                return m[1] === failType && prevCount < threshold && counts[failType] >= threshold;
            });
            if (hit) _emit(s, failType);
        }
    }

    // Track tool call names for trigger_on_repeat detection (same tool used many times in a turn)
    const hist = _toolCallHistory;
    hist.push(...toolResults.map(r => r.name));
    // Sliding window: keep at most the latest 20 entries to focus on recent patterns
    if (hist.length > 20) hist.splice(0, hist.length - 20);
    const paths = _pathsFor(hist);
    paths.push(...toolResults.map(_touchedPath));
    if (paths.length > 20) paths.splice(0, paths.length - 20);
    for (const s of skillsRegistry.values()) {
        if (!_eligible(s) || !s.trigger_on_repeat) continue;
        // Delegating a search only pays off across several files; grinding on one file is a read problem.
        // Workspace-wide calls ('*') count toward the total but never as the one file.
        if (s.name === 'search') {
            const known = paths.filter(Boolean);
            const files = known.filter(p => p !== '*');
            const top = Math.max(0, ...[...new Set(files)].map(p => files.filter(k => k === p).length));
            if (known.length && top / known.length >= 0.75) continue;
        }
        const hit = s.trigger_on_repeat.split(',').some((spec: any) => {
            const m = spec.trim().match(/^(\w+)\s*x\s*(\d+)$/i);
            if (!m) return false;
            const tool = m[1];
            const threshold = parseInt(m[2], 10);
            if (!(threshold >= 1)) return false;   // `x0` matched before any call was made (codex R1173)
            const count = hist.filter(n => n === tool).length;
            return count >= threshold;
        });
        if (hit) _emit(s, 'repeat');
    }
    // Experiment parallel_hint: steps that made one read-only call each, in a row. After 3 (and again after 8) the model is reminded that independent
    // reads and searches go in one reply. Twice at most per run; any other step resets the streak.
    if (runtime.experiment('parallel_hint')) {
        const READ_ONLY = ['read_file', 'list_files', 'search_workspace', 'repo_map', 'ast_query'];
        const single = toolResults.length === 1 && READ_ONLY.includes(toolResults[0].name) && !_classifyToolFailure(toolResults[0].name, toolResults[0].result);
        counts.__singleReads = single ? (counts.__singleReads || 0) + 1 : 0;
        const n = counts.__singleReads;
        const key = n >= 8 ? 'batch-calls\0late' : n >= 3 ? 'batch-calls\0early' : '';
        if (key && !fired.has(key)) {
            fired.add(key);
            parts.push(`### batch-calls\nYou made ${n} read-only calls in a row, one per reply. If the next reads or searches do not depend on each other's results, send them together in one reply (several read_file calls, or several search_workspace patterns); the results come back together and save turns.`);
        }
    }
    if (!parts.length) return '';
    return `~~~guidance\nReactive guidance triggered by recent tool activity — apply it now before continuing.\n\n${_noFence(parts.join('\n\n'))}\n~~~`;
}

// Completion-gate guidance: rules with trigger_on_completion fire once, when the model
// first declares completion (COMPLETED/DONE/BLOCKED). Context conditions:
//   'edit'      — only when a file edit succeeded this run
//   'triggered' — only when the rule's own turn-start triggers already fired
//   'blocked'   — only when the declaration is BLOCKED (not a successful completion)
//   'always'    — every completion
// Does NOT share the _reactiveFired dedup on entry: a skill prelude-injected at turn start
// (which marks it in _reactiveFired) must still be able to fire at the gate — the gate is a
// different turn position from mid-turn reactive nudges. After emitting, the skill IS added to
// _reactiveFired so it cannot re-fire as a reactive nudge later in the same turn.
export function completionGateGuidance(editsHappened: boolean, blocked: boolean = false): string {
    const fired = _reactiveFired;
    const _role = mainAgentRole?.name?.toLowerCase() ?? null;
    const parts = [];
    for (const s of skillsRegistry.values()) {
        if (!s.trigger_on_completion) continue;
        const cond = s.trigger_on_completion.trim();
        // An unknown value (a typo) used to fall through and fire on every completion.
        if (!COMPLETION_TRIGGERS.has(cond)) { _warnCompletionTrigger(s.name, cond); continue; }
        if (cond === 'edit' && !editsHappened) continue;
        if (cond === 'always_on_edit' && !editsHappened) continue;
        // 'triggered': fire when this skill's own turn-start triggers already matched.
        // currentTurnSkills is populated by applyTurnTriggers at turn start and remains
        // stable through the turn, so this correctly captures whether the trigger fired.
        if (cond === 'triggered' && !currentTurnSkills.has(s.name)) continue;
        if (cond === 'blocked' && !blocked) continue;
        if (blocked && cond !== 'blocked') continue;   // a BLOCKED declaration is not asked to become COMPLETED by a checklist written for finished work (ZE15)
        if (_skillExcludedForRole(s, _role) || _skillUnavailable(s) || _skillExcludedForMode(s)) continue;
        const body = skillBody(s);
        if (!body.trim()) continue; // body_fn may return '' when tools/env conditions aren't met
        parts.push(`### ${s.name}\n${body}`);
        fired.add(s.name);  // prevent re-fire as reactive nudge after the gate
    }
    if (!parts.length) return '';
    return `~~~guidance\nBefore finalizing, apply this completion checklist. If everything already holds, reply with COMPLETED alone: your answer above is kept, so do not repeat it. If something changes, give the corrected answer in full and end with COMPLETED.\n\n${_noFence(parts.join('\n\n'))}\n~~~`;
}

// Window bridge for classic scripts (and tests that access private helpers via W._name).

