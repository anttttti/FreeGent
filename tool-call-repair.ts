// tool-call-repair.ts — FreeGent: deterministic repair of malformed tool calls.
//
// Small models mangle tool calls in recurring, mechanically-fixable ways
// (deterministic tier — recovery over nudge):
//   - JSON arguments wrapped in ```json fences            → strip the fence
//   - tool NAME with embedded XML/stream artifacts        → extract the known name
//     ("<tool_call>\n<function=execute_code", "search_workspace\n<tool_call>…")
//   - execute_code code under an alias key                → move to "code"
//     ({"bash": "ls"}, {"command": …} — ~50 occurrences across v0.10 SQL/DB/bash logs)
//   - execute_code code with fence/language-token wrapper → strip, recover language
//     ("bash\ntimeout 5 mysql …" ran an interactive shell that hung to timeout)
//
// One module, one behavior: the main loop and BOTH worker branches run the same
// repairs (the P1-2 commit had hand-copied the name repair into workers.ts, and the
// alias list existed only inside executeToolAsync — this file is now the single owner;
// tools.ts consumes EXEC_CODE_ALIASES from here).
//
// Phase contract (main loop): these run BETWEEN the assistant tool_calls message
// landing in history and tool execution. They may MUTATE call arguments/names but
// must NOT append anything to history — corrective nudges belong in the post-results
// nudge block (see the 2026-07 nudge-ordering bug).
//
// Follows the step-validator/nudge-emitter/payload-builder/detectors pattern:
// ES module, exports, window bridge.

// Alias keys models use for execute_code's code/language parameters, in priority order.
// executeToolAsync applies the same lists at dispatch — keep them here only.
import { PATH_ARG_TOOLS, ALL_TOOL_NAMES } from './tool-effects.js';
export const EXEC_CODE_ALIASES = [
    'code', 'script', 'program', 'source', 'text', 'content', 'command', 'bash',
    'task', 'args', 'arguments', 'argument', 'commands', 'cmd', 'shell_command',
    'tool_code', 'execution_bash', 'input', 'query',
];
export const EXEC_LANG_ALIASES = ['language', 'lang', 'type'];

const _LANG_CANON: Record<string, string> = { sh: 'bash', python3: 'python', js: 'javascript', typescript: 'javascript' };
const _META = new Set(['language', 'lang', 'type', 'description', 'name', 'run_if', 'timeout']);
const _VALID_LANGS = new Set(['bash', 'python', 'javascript', 'sql']);

// A Python-style dict (single quotes, True/False/None) as a JSON object string, by parsing it: a string is read whole, so a quote inside one is data. The global
// replace of ' by " that stood in stream-decode.ts turned `{'code': 'print("hi")'}` into text no parser reads, and the call then ran with {}, which the loop counted as
// the model sending nothing (explorations AG002). Null when it is not a plain dict.
export function pythonDictToJson(src: string): string | null {
    let i = 0;
    const n = src.length;
    const fail = () => { throw new Error('not a python dict'); };
    const ws = () => { while (i < n && /\s/.test(src[i])) i++; };
    const str = (): string => {
        const q = src[i++]; let out = '';
        while (i < n) {
            const c = src[i++];
            if (c === q) return out;
            if (c !== '\\') { out += c; continue; }
            const e = src[i++];
            if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i, i + 4))) { out += String.fromCharCode(parseInt(src.slice(i, i + 4), 16)); i += 4; }
            else if (e === 'x' && /^[0-9a-fA-F]{2}$/.test(src.slice(i, i + 2))) { out += String.fromCharCode(parseInt(src.slice(i, i + 2), 16)); i += 2; }
            else if (e === '\\' || e === "'" || e === '"') out += e;
            else if (e === '\n') { /* a backslash before a line break joins the lines */ }
            else { const m: Record<string, string> = { n: '\n', t: '\t', r: '\r', '0': '\0', a: '\x07', b: '\b', f: '\f', v: '\v' }; out += m[e] ?? '\\' + e; }   // an escape Python does not know stays as written: '\d+' is backslash-d-plus
        }
        return fail() as never;
    };
    const value = (): any => {
        ws();
        const c = src[i];
        if (c === '{') {
            i++; const o: Record<string, any> = {};
            for (;;) { ws(); if (src[i] === '}') { i++; return o; } if (src[i] !== "'" && src[i] !== '"') fail(); const k = str(); ws(); if (src[i++] !== ':') fail(); o[k] = value(); ws(); if (src[i] === ',') i++; else if (src[i] !== '}') fail(); }
        }
        if (c === '[') {
            i++; const a: any[] = [];
            for (;;) { ws(); if (src[i] === ']') { i++; return a; } a.push(value()); ws(); if (src[i] === ',') i++; else if (src[i] !== ']') fail(); }
        }
        if (c === "'" || c === '"') return str();
        const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][-+]?\d+)?|True|False|None|true|false|null)/.exec(src.slice(i));
        if (!m) return fail();
        i += m[0].length;
        return m[0] === 'True' || m[0] === 'true' ? true : m[0] === 'False' || m[0] === 'false' ? false : m[0] === 'None' || m[0] === 'null' ? null : Number(m[0]);
    };
    try {
        ws();
        if (src[i] !== '{') return null;
        const v = value(); ws();
        return i === n ? JSON.stringify(v) : null;
    } catch { return null; }
}

// Raw control characters (a literal newline in a code or file argument) inside the double-quoted strings of otherwise valid JSON, which RFC 8259 forbids and
// JSON.parse refuses: escaped in place, outside strings untouched (a string-aware scan, not a global replace).
function _escapeControlsInStrings(s: string): string {
    let out = '', inStr = false, esc = false;
    for (const c of s) {
        if (inStr && !esc && c.charCodeAt(0) < 0x20) { out += c === '\n' ? '\\n' : c === '\r' ? '\\r' : c === '\t' ? '\\t' : '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'); continue; }
        out += c;
        if (esc) esc = false; else if (inStr && c === '\\') esc = true; else if (c === '"') inStr = !inStr;
    }
    return out;
}

// Deterministic repair of arguments that are not valid JSON: a fence around them (```json ... ```), a Python-style dict, raw control characters inside strings. Each is a
// parse, never a regex over the text: a global fix of quotes or newlines would also change matching text INSIDE string values (e.g. write_file content holding
// Python code), producing parseable-but-corrupted args. Irreparable → null; the caller nudges.
export function _repairJsonArgs(s: string): string | null {
    const t = s.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
    const isObj = (v: any) => !!v && typeof v === 'object' && !Array.isArray(v);   // a fenced array or null is as bad as a plain one
    if (t !== s.trim()) { try { if (isObj(JSON.parse(t))) return t; } catch {} }
    const escaped = _escapeControlsInStrings(t);
    if (escaped !== t) { try { if (isObj(JSON.parse(escaped))) return escaped; } catch {} }
    return pythonDictToJson(t);
}

// Malformed JSON arguments on raw OAI tool_calls: fence-wrapped args are repaired in
// place; irreparable ones execute with {} (their error is real feedback) and are
// returned so the post-results block can push the targeted nudge.
export function _repairToolCallArgs(calls: any[], repairFn: (s: string) => string | null = _repairJsonArgs): string[] {
    const bad: string[] = [];
    for (let i = 0; i < calls.length; i++) {
        // An entry with no `function` at all (a provider quirk, a mangled stream) is a call to nothing: it gets an empty one, so the batch is
        // handled and the call fails by itself ("unknown tool") instead of throwing and discarding every other call (hermes C13).
        if (!calls[i] || typeof calls[i] !== 'object') calls[i] = { type: 'function', function: { name: '', arguments: '{}' } };
        const tc = calls[i];
        if (!tc.function || typeof tc.function !== 'object') tc.function = { name: typeof tc.name === 'string' ? tc.name : '', arguments: typeof tc.arguments === 'string' ? tc.arguments : '{}' };
        const s = tc.function.arguments;
        // Arguments that arrived as an object (a provider that parsed them) are the call's arguments: left alone they were read as "[object Object]" and the call ran with none.
        if (s && typeof s === 'object' && !Array.isArray(s)) { tc.function.arguments = JSON.stringify(s); continue; }
        if (typeof s !== 'string') continue;
        // The history must hold a JSON object for each call: Nous refuses the next request otherwise (HTTP 400 "messages[20].tool_calls[5].function.arguments
        // must be a JSON object encoded as a string", Ornith 1.5). No arguments are {}; a JSON string holding an object is unwrapped; any other value is bad.
        if (!s.trim()) { tc.function.arguments = '{}'; continue; }
        let v: any, parsed = false;
        try { v = JSON.parse(s); parsed = true; } catch {}
        if (parsed && typeof v === 'string') { try { const o = JSON.parse(v); if (o && typeof o === 'object' && !Array.isArray(o)) { tc.function.arguments = v; continue; } } catch {} }
        if (parsed && v && typeof v === 'object' && !Array.isArray(v)) continue;
        if (parsed) { bad.push(tc.function.name); tc.function.arguments = '{}'; continue; }
        const fixed = repairFn(s);
        if (fixed !== null) tc.function.arguments = fixed;
        else {
            // The call runs with {} (its error is the feedback) and the conversation keeps valid JSON: vLLM json.loads() each call's arguments on the next request.
            bad.push(tc.function.name);
            tc.function.arguments = '{}';
        }
    }
    return bad;
}

// Normalize a tool name for fuzzy matching: lowercase + strip every non-alphanumeric
// character. This collapses case variants and punctuation differences:
//   "Execute_Code" → "executecode", "web-search" → "websearch", "WebSearch" → "websearch"
function _normName(s: string): string {
    return s.toLowerCase().replace(/[^a-z0-9]/g, '');
}

// Semantic aliases: shortened or alternate names that remain distinct even after
// normalization (e.g. normalize("execute") = "execute" ≠ normalize("execute_code") = "executecode").
// Keys are normalized at build time so all case/punct variants of the alias key match.
// Do NOT list case variants here — normalization handles those automatically.
const _TOOL_NAME_ALIASES_RAW: Record<string, string> = {
    'execute':       'execute_code',
    'run_code':      'execute_code',
    'execute_bash':  'execute_code',
    'run_command':   'execute_code',
    'bash':          'execute_code',
    'shell':         'execute_code',
    // list_files aliases
    'list':          'list_files',
    'ls':            'list_files',
    // read_file aliases
    'read':          'read_file',
    'read file':     'read_file',
    'read_files':    'read_file',
    // search_workspace aliases
    'search':        'search_workspace',
    'grep':          'search_workspace',
};
// Pre-normalize alias keys once at module load.
const _ALIASES_NORM = new Map<string, string>(
    Object.entries(_TOOL_NAME_ALIASES_RAW).map(([k, v]) => [_normName(k), v])
);

// Tool name validation against the canonical list (step-validator's AGENT_TOOL_NAMES).
// Streaming assembly and fn-tag parsing can produce mangled names; three-pass repair:
//   1. Normalized alias lookup  — semantic abbreviations ("execute" → "execute_code")
//   2. Normalized canonical     — case/punct variants of the real name ("WebSearch" → "web_search")
//   3. Embedded whole name      — name embedded in garbage ("<tool_call>\nexecute_code")
// Mutates normCalls in place.
export function _repairToolNames(normCalls: any[], toolNames: string[] | null = null): void {
    const names = toolNames ?? ALL_TOOL_NAMES;   // the owner of the list, not step-validator's window bridge (a bare AGENT_TOOL_NAMES threw where that had not run)
    if (!names) return;
    // Build normalized → canonical map for this call (small list, cheap).
    const normCanon = new Map<string, string>(names.map((n: string) => [_normName(n), n]));
    for (const c of normCalls) {
        if (names.includes(c.name)) continue;
        // MCP tools aren't in the canonical list; substring repair would turn
        // mcp__github__read_file into read_file.
        if (typeof c.name === 'string' && c.name.startsWith('mcp__')) continue;
        const norm = _normName(c.name);
        // 1. Semantic alias (normalized lookup)
        const aliased = _ALIASES_NORM.get(norm);
        if (aliased) { c.name = aliased; continue; }
        // 2. Normalized canonical match (handles any case/punct variant of the real name)
        const canon = normCanon.get(norm);
        if (canon) { c.name = canon; continue; }
        // 3. Known name embedded in garbage (e.g. "<tool_call>\nexecute_code")
        // Whole names only, longest first: undo_write_file must not become write_file.
        const found = names.filter((n: string) => new RegExp(`(?:^|[^A-Za-z0-9_])${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z0-9_])`).test(c.name)).sort((a: string, b: string) => b.length - a.length)[0];
        if (found) c.name = found;
    }
}

// execute_code argument repair, in order:
//   1. alias normalization — code under "bash"/"command"/… moves to "code" (so the
//      fence/token strips below actually run on it, and emptyCode doesn't false-fire
//      on calls that dispatch would have aliased successfully anyway)
//   2. fence strip: ```lang\n…\n``` → …, recovering language from the fence tag
//   3. stray leading language token: "bash\ntimeout 5 mysql …" → strip, recover language
// Returns true when a call had NO code under any key (TerminalBench TOOL_MISUSE loops)
// so the caller's post-results block can nudge.
export function _repairExecCodeArgs(normCalls: any[]): boolean {
    let emptyCode = false;
    for (const nc of normCalls) {
        if (nc.name !== 'execute_code') continue;
        if (!nc.args || typeof nc.args !== 'object') { emptyCode = true; continue; }
        if (typeof nc.args.code !== 'string' || !nc.args.code.trim()) {
            for (const k of EXEC_CODE_ALIASES) {
                const v = nc.args[k];
                if (typeof v === 'string' && v.trim()) { nc.args.code = v; break; }
            }
        }
        // Longest-string fallback: any non-META string value longer than current best
        if (typeof nc.args.code !== 'string' || !nc.args.code.trim()) {
            let best = '';
            for (const [k, v] of Object.entries(nc.args)) {
                if (!_META.has(k) && typeof v === 'string' && v.length > best.length) best = v;
            }
            if (best) nc.args.code = best;
        }
        if (typeof nc.args.code !== 'string' || !nc.args.code.trim()) { emptyCode = true; continue; }
        let code = nc.args.code;
        const fence = code.match(/^```(\w*)[ \t]*\n([\s\S]*?)\n?```\s*$/);
        if (fence) {
            code = fence[2];
            if (fence[1] && !nc.args.language) nc.args.language = _LANG_CANON[fence[1]] ?? fence[1];
        }
        const tok = code.match(/^(bash|sh|python|python3|javascript|js|sql)[ \t]*\n(?=[\s\S])/);
        if (tok) {
            code = code.slice(tok[0].length);
            const lang = _LANG_CANON[tok[1]] ?? tok[1];
            if (!nc.args.language && lang !== 'sql') nc.args.language = lang;
        }
        nc.args.code = code;
        // Language canonicalization: strip XML-residue chars (="bash">, "python">, etc.)
        if (typeof nc.args.language === 'string') {
            const cleaned = nc.args.language.replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase();
            const canon = _LANG_CANON[cleaned] ?? cleaned;
            if (_VALID_LANGS.has(canon)) nc.args.language = canon;
            else if (cleaned !== nc.args.language.toLowerCase()) delete nc.args.language;
        }
    }
    return emptyCode;
}

// A tag shown as an example is text about a call, not a call: `<delete_file>{…}</delete_file>` quoted in an explanation used to run (codex R537), and
// the text a model quotes comes from pages and files it read. Masked with spaces, so offsets stay: fenced blocks (``` or ~~~, any marker length, closed or
// running to the end), blockquote and table lines, backtick spans of any length. Shared by the XML and Longcat parsers (explorations K021).
export function maskQuotedCode(text: string): string {
    const blank = (m: string) => m.replace(/[^\n]/g, ' ');
    return text
        .replace(/^[ ]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ ]{0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, blank)
        .replace(/(`+)[^`][\s\S]*?\1(?!`)|`[^`\n]*`/g, blank)
        .replace(/^(?:[ \t]*>[^\n]*|[ \t]*\|[^\n]*)$/gm, blank);   // not indented lines: a call's pretty-printed JSON body is indented
}

// Parse XML-format pseudo-tool-calls from plain-text assistant responses.
// Handles two formats:
//   1. JSON-body:  <tool_name>{json}</tool_name> or <tool_name>\n{json}
//      Uses brace counting to extract complete JSON so nested braces are handled correctly.
//   2. Attr-style: <tool_name attr1="val1" attr2="val2">  (HTML attribute format)
//      Some models emit attributes directly on the tag without a JSON body (T3.4).
// Returns array of {name, args} for direct execution, or null if none found.
export function _repairXmlPseudoCalls(text: string, toolNames: string[] | null): Array<{name: string; args: any}> | null {
    if (!toolNames?.length) return null;
    const original = text;   // the mask only decides where a call is: its arguments are read from the text as written (a file's content may hold backticks or a fenced block)
    text = maskQuotedCode(text);
    const nameRe = toolNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const openRe = new RegExp(`<(${nameRe})>`, 'gi');
    const results: Array<{name: string; args: any}> = [];
    let m: RegExpExecArray | null;
    // Pass 1: JSON-body format — <toolname>{...}
    while ((m = openRe.exec(text)) !== null) {
        const braceStart = text.indexOf('{', m.index + m[0].length);
        if (braceStart < 0 || braceStart - (m.index + m[0].length) > 50) continue;
        let depth = 0, i = braceStart, inStr = false, esc = false;
        for (; i < text.length; i++) {
            const c = text[i];
            if (esc) { esc = false; continue; }
            if (c === '\\' && inStr) { esc = true; continue; }
            if (c === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (c === '{') depth++;
            else if (c === '}' && --depth === 0) break;
        }
        if (depth !== 0) continue;
        try { results.push({ name: m[1].toLowerCase(), args: JSON.parse(original.slice(braceStart, i + 1)) }); } catch {}
    }
    // Pass 2: attr-style format — <toolname attr="val" ...> (no JSON body on same tag).
    // Requires at least one space after the tool name (distinguishes from JSON-body format).
    const attrTagRe = new RegExp(`<(${nameRe})\\s+([^>]*?)(?:>|$)`, 'gi');
    // Snapshot Pass 1 names so dedup only suppresses JSON-body/attr-style duplicates
    // (same invocation in two formats), not a second attr-style call of the same tool.
    const pass1Names = new Set(results.map(r => r.name));
    while ((m = attrTagRe.exec(text)) !== null) {
        const name = m[1].toLowerCase();
        // Skip if Pass 1 already captured this tool (JSON-body wins; attr-style is a fallback).
        if (pass1Names.has(name)) continue;
        const attrStr = m[2];
        const attrs: Record<string, string> = {};
        const attrPairRe = /(\w+)="([^"]*)"/g;
        let am: RegExpExecArray | null;
        while ((am = attrPairRe.exec(attrStr)) !== null) attrs[am[1]] = am[2];
        if (Object.keys(attrs).length) results.push({ name, args: attrs });
    }
    return results.length ? results : null;
}

// Parse Longcat's native tool-call markup when it arrives as plain text (meituan/longcat via nous):
//   <longcat_tool_call>read_file
//   <longcat_arg_key>path</longcat_arg_key>
//   <longcat_arg_value>src/main.js</longcat_arg_value>
//   </longcat_tool_call>
// Values stay strings unless they are a number, boolean, null or JSON object/array.
// Unknown tool names are skipped. Returns [{name, args}] or null.
export function _repairLongcatPseudoCalls(text: string, toolNames: string[] | null): Array<{name: string; args: any}> | null {
    if (!toolNames?.length || !text.includes('<longcat_tool_call>')) return null;
    const original = text;
    text = maskQuotedCode(text);
    const results: Array<{name: string; args: any}> = [];
    const callRe = /<longcat_tool_call>\s*([\w.-]+)([\s\S]*?)(?:<\/longcat_tool_call>|$)/g;
    let m: RegExpExecArray | null;
    while ((m = callRe.exec(text)) !== null) {
        if (!toolNames.includes(m[1])) continue;
        const args: Record<string, any> = {};
        const pairRe = /<longcat_arg_key>([\s\S]*?)<\/longcat_arg_key>\s*<longcat_arg_value>([\s\S]*?)<\/longcat_arg_value>/g;
        let a: RegExpExecArray | null;
        const body = original.slice(m.index + m[0].length - m[2].length - (m[0].endsWith('</longcat_tool_call>') ? '</longcat_tool_call>'.length : 0), m.index + m[0].length);   // the same span, unmasked
        while ((a = pairRe.exec(body)) !== null) {
            const raw = a[2];
            let v: any = raw;
            if (/^\s*(-?\d+(\.\d+)?|true|false|null|[\[{][\s\S]*[\]}])\s*$/.test(raw)) { try { v = JSON.parse(raw); } catch {} }
            args[a[1].trim()] = v;
        }
        results.push({ name: m[1], args });
    }
    return results.length ? results : null;
}

// Parse [[{...}]] or [{...}] bracket-wrapped pseudo-tool-calls from plain-text responses.
// Some models (e.g. nemotron-3-ultra-free) emit tool calls as a JSON array instead of
// native function calls. Handles double-bracket ([[…]]) and single-bracket ([{…}])
// wrappers, and tolerates a missing final bracket. Each object is expected to have:
//   { "name": "<tool_name>", "parameters"|"arguments"|"args": { … } }
// Returns array of {name, args} for direct execution, or null if no known tool calls found.
export function _repairBracketPseudoCalls(text: string, toolNames: string[] | null): Array<{name: string; args: any}> | null {
    if (!toolNames?.length) return null;
    const trimmed = text.trim();
    // Must start with [ or [[ followed (after whitespace) by a {
    if (!/^\[\[?\s*\{/.test(trimmed)) return null;

    const results: Array<{name: string; args: any}> = [];
    let i = 0;
    // Skip all opening brackets and surrounding whitespace
    while (i < trimmed.length && /[\[\s]/.test(trimmed[i])) i++;

    while (i < trimmed.length) {
        // Skip whitespace, commas, and closing brackets between objects
        while (i < trimmed.length && trimmed[i] !== '{') {
            if (trimmed[i] === '[') break; // nested array start (shouldn't happen but guard)
            i++;
        }
        if (i >= trimmed.length || trimmed[i] !== '{') break;

        // Brace counting to extract the complete object
        let depth = 0, inStr = false, esc = false;
        const start = i;
        for (; i < trimmed.length; i++) {
            const c = trimmed[i];
            if (esc) { esc = false; continue; }
            if (c === '\\' && inStr) { esc = true; continue; }
            if (c === '"') { inStr = !inStr; continue; }
            if (inStr) continue;
            if (c === '{') depth++;
            else if (c === '}' && --depth === 0) break;
        }
        if (depth !== 0) break; // unclosed brace — bail on remaining text

        try {
            const obj = JSON.parse(trimmed.slice(start, i + 1));
            const name = typeof obj.name === 'string' ? obj.name.toLowerCase() : '';
            if (name && toolNames.includes(name)) {
                // Accept any of these common parameter-envelope keys
                const rawArgs = obj.parameters ?? obj.arguments ?? obj.args ?? obj.input ?? {};
                results.push({ name, args: typeof rawArgs === 'object' && rawArgs !== null ? rawArgs : {} });
            }
        } catch {}
        i++;
    }

    return results.length ? results : null;
}

// Parse a reply that is ONLY a pseudo tool call in call or flat-JSON syntax (glm5.3-flash):
//   read_file("fg-tasks/ledger.md")            python-style, positional or key=value args
//   read_file(path="game.js", start_line=10)
//   {"tool":"read_file","path":"fg-tasks/ledger.md"}   flat JSON, args beside the name key
//   {"name":"read_file","arguments":{"path":"…"}}      JSON with an args envelope
// A ```fence around the whole reply is allowed. Any other text (a result, an explanation)
// makes it a mixed reply, left to the pseudo_tool_call nudge. paramOrder maps a tool to its
// parameter names in schema order, for positional args. Returns [{name, args}] or null.
const _NAME_KEYS = ['tool', 'name', 'function', 'tool_name'];
export function _repairInlinePseudoCalls(text: string, toolNames: string[] | null, paramOrder: Record<string, string[]> = {}): Array<{name: string; args: any}> | null {
    if (!toolNames?.length) return null;
    const t = String(text ?? '').trim().replace(/^```[\w-]*[ \t]*\n([\s\S]*?)\n?```$/, '$1').trim();
    if (!t) return null;
    if (t.startsWith('{')) {
        let obj: any;
        try { obj = JSON.parse(t); } catch { return null; }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
        const key = _NAME_KEYS.find(k => typeof obj[k] === 'string' && toolNames.includes(obj[k]));
        if (!key) return null;
        const { [key]: name, ...rest } = obj;
        const env = rest.arguments ?? rest.parameters ?? rest.args ?? rest.input;
        const args = typeof env === 'string' ? (() => { try { return JSON.parse(env); } catch { return null; } })() : env;
        return [{ name, args: args && typeof args === 'object' ? args : rest }];
    }
    const nameRe = toolNames.map(n => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
    const lineRe = new RegExp(`^(${nameRe})\\s*\\(([\\s\\S]*)\\)\\s*;?$`);
    const results: Array<{name: string; args: any}> = [];
    for (const line of t.split('\n').map(l => l.trim()).filter(Boolean)) {
        const m = lineRe.exec(line);
        if (!m) return null;
        const args = _parseCallArgs(m[2], paramOrder[m[1]] ?? []);
        if (!args) return null;
        results.push({ name: m[1], args });
    }
    return results.length ? results : null;
}

// Arg list of a call-syntax pseudo-call: JSON-ish literals, positional or key=value / key: value.
// A bare {…} object as the sole arg is taken as the args object. Unparseable → null.
function _parseCallArgs(s: string, order: string[]): Record<string, any> | null {
    const src = s.trim();
    if (!src) return {};
    if (src.startsWith('{')) { try { const o = JSON.parse(src); return o && typeof o === 'object' ? o : null; } catch {} }
    const parts: string[] = [];
    let depth = 0, q = '', esc = false, cur = '';
    for (const c of src) {
        if (esc) { cur += c; esc = false; continue; }
        if (q) { if (c === '\\') esc = true; else if (c === q) q = ''; cur += c; continue; }
        if (c === '"' || c === "'") q = c;
        else if ('([{'.includes(c)) depth++;
        else if (')]}'.includes(c)) depth--;
        else if (c === ',' && depth === 0) { parts.push(cur); cur = ''; continue; }
        cur += c;
    }
    if (q || depth) return null;
    parts.push(cur);
    const args: Record<string, any> = {};
    let pos = 0;
    for (const p of parts.map(x => x.trim()).filter(Boolean)) {
        const kv = /^(\w+)\s*[=:]\s*([\s\S]+)$/.exec(p);
        const val = _literal(kv ? kv[2] : p);
        if (val === undefined) return null;
        if (kv) args[kv[1]] = val;
        else if (pos < order.length) args[order[pos++]] = val;
        else return null;
    }
    return args;
}
function _literal(s: string): any {
    const t = s.trim();
    if (/^'(?:[^'\\]|\\.)*'$/.test(t)) return t.slice(1, -1).replace(/\\(['\\n])/g, (_m, c) => c === 'n' ? '\n' : c);   // one pass: 'C:\\\\new' is C:\\new, not a newline
    if (/^(?:True|False|None)$/.test(t)) return t === 'None' ? null : t === 'True';
    try { return JSON.parse(t); } catch { return undefined; }
}

// Unwrap {arg_keys, arg_values} double-serialized arg envelopes emitted by some models.
// Applies to all tool calls (not just execute_code). Mutates normCalls in place.
export function _repairArgEnvelope(normCalls: any[]): void {
    for (const nc of normCalls) {
        const a = nc.args;
        if (!a || typeof a !== 'object') continue;
        if (Array.isArray(a.arg_keys) && Array.isArray(a.arg_values) && a.arg_keys.length === a.arg_values.length) {
            const rebuilt: Record<string, any> = {};
            for (let i = 0; i < a.arg_keys.length; i++) rebuilt[a.arg_keys[i]] = a.arg_values[i];
            nc.args = rebuilt;
        }
        // The call's own arguments written as the file text: write_file {path: "config.json", content: "{\"path\": \"config.json\",
        // \"content\": {…}}"}. A model writing a JSON file does this (sim s5-broken-json, 3 of 3 runs on Gemma 4): the file got
        // the wrapper, and the task failed. Unwrapped only when the inner object is exactly {path, content} for the same path.
        if ((nc.name === 'write_file' || nc.name === 'append_file') && typeof nc.args.content === 'string' && /^\s*\{\s*"path"\s*:/.test(nc.args.content)) {
            let inner: any = null;
            try { inner = JSON.parse(nc.args.content); } catch { /* not the wrapper */ }
            const keys = inner && typeof inner === 'object' && !Array.isArray(inner) ? Object.keys(inner).sort().join(',') : '';
            if (keys === 'content,path' && (nc.args.path == null || inner.path === nc.args.path) && inner.content != null) {
                nc.args.path ??= inner.path;
                nc.args.content = typeof inner.content === 'string' ? inner.content : JSON.stringify(inner.content, null, 2) + '\n';
            }
        }
    }
}

// Other names models give the `path` argument of file tools (GLM: read_file file_name=…).
// Only tools whose path parameter is `path` — generate_image's own `filename` must stay.
const _PATH_TOOLS = PATH_ARG_TOOLS;
const _PATH_ALIASES = ['file_path', 'filepath', 'file_name', 'filename', 'file'];
// A read_file line range written inside `path`: "src/player.js, start_line=100, end_line=140" or 'src/player.js" start_line="100" end_line="140' (the call's own
// syntax run into the string). It was answered "File not found: <that text>" and sent again a step later: 22 calls in 10 user logs (chatlogreview 2026-12-03).
const _PATH_RANGE = /^(.+?)["']?[\s,;]+start_line["']?\s*[:=]\s*["']?(\d+)["']?(?:[\s,;]+end_line["']?\s*[:=]\s*["']?(\d+)["']?)?\s*$/;
const _PATH_END_ONLY = /^(.+?)["']?[\s,;]+end_line["']?\s*[:=]\s*["']?(\d+)["']?\s*$/;   // no start_line
export function _repairPathArg(normCalls: any[]): void {
    for (const nc of normCalls) {
        const a = nc.args;
        if (!_PATH_TOOLS.has(nc.name) || !a || typeof a !== 'object') continue;
        if (a.path == null) {
            const k = _PATH_ALIASES.find(k => typeof a[k] === 'string');
            if (k) { a.path = a[k]; delete a[k]; }
        }
        // A path carrying a line range is short; the patterns scan a long one with a lazy `.+?` (quadratic on a long run of blanks), so only up to 4 KB is looked at.
        const m = nc.name === 'read_file' && a.start_line == null && a.end_line == null && typeof a.path === 'string' && a.path.length <= 4096 ? _PATH_RANGE.exec(a.path) : null;
        if (m) { a.path = m[1]; a.start_line = Number(m[2]); if (m[3]) a.end_line = Number(m[3]); }
        else if (nc.name === 'read_file' && a.start_line == null && a.end_line == null && typeof a.path === 'string' && a.path.length <= 4096) {
            const e = _PATH_END_ONLY.exec(a.path);
            if (e) { a.path = e[1]; a.end_line = Number(e[2]); }
        }
    }
}

// File-edit arguments split apart by the server's parser. Gemma 4 writes `replace_in_file{new_string:<|"|>…<|"|>,old_string:…}`
// and sometimes closes a string with a backtick instead of <|"|>; vLLM's parser then reads on, so the next parameter's text
// becomes an argument NAME: {new_string: "x\n`,old_string:", "y\n<|"|>,path": "src/main.js"}. Autopilot exploration 2026-10-27
// (AE-10): 26 of 388 file edits in one session arrived that way, and the agent re-sent the same call up to 7 times on
// "path is required" before the task failed. Rebuilt only when nothing was lost: every piece is a known parameter or one
// continuing piece that names the next parameter. A piece that the parser split again (the text held a ':' or a ',') loses
// the separator's spacing, and is left for the bad-arguments nudge.
const _GLUE_PARAMS: Record<string, Set<string>> = {
    write_file:      new Set(['path', 'content']),
    append_file:     new Set(['path', 'content']),
    replace_in_file: new Set(['path', 'old_string', 'new_string', 'start_line', 'end_line']),
};
const _GLUE_TAIL = /^([\s\S]*?)(?:<\|"\|>|`)\s*[,;]\s*([a-z_]+):\s*$/;   // a value that runs on into the next name
const _GLUE_KEY  = /^([\s\S]*?)(?:<\|"\|>|`)\s*[,;]\s*([a-z_]+)$/;         // a name that is the previous value's end
export function _repairGluedArgs(normCalls: any[]): void {
    for (const nc of normCalls) {
        const known = _GLUE_PARAMS[nc.name];
        const a = nc.args;
        if (!known || !a || typeof a !== 'object' || Array.isArray(a)) continue;
        const entries = Object.entries(a);
        if (entries.every(([k]) => known.has(k))) continue;
        const out: Record<string, any> = {};
        let pending: string | null = null, ok = true;
        const take = (name: string, v: any) => {
            const m = typeof v === 'string' ? _GLUE_TAIL.exec(v) : null;
            if (m && known.has(m[2]) && !(m[2] in out) && m[2] !== name) { out[name] = m[1]; pending = m[2]; }
            else { out[name] = typeof v === 'string' ? v.replace(/<\|"\|>$/, '') : v; pending = null; }
        };
        for (const [k, v] of entries) {
            if (pending) {
                const m = _GLUE_KEY.exec(k);
                if (!m || !known.has(m[2]) || m[2] in out) { ok = false; break; }
                out[pending] = m[1];
                take(m[2], v);
            } else if (known.has(k) && !(k in out)) take(k, v);
            else { ok = false; break; }
        }
        if (ok && !pending && typeof out.path === 'string' && out.path) nc.args = out;
    }
}

// Other names models give fetch_url's request body. v0.60 AutomationBench: 640 of 1,125
// POST /execute calls had no body, and 153 of them held a complete {tool, params} body under
// `params` or `parameters` — each answered "Missing field tool" and retried. Only for methods that
// send a body; a GET's `params` may mean a query string.
const _BODY_ALIASES = ['params', 'parameters', 'json', 'data', 'payload', 'post_data', 'request_body'];
// An empty body (`{}` or "") is what a model emits when it filled the schema's slot but put the
// payload under another key, so it doesn't block the repair; a body with content does.
const _emptyBody = (b: any) => b == null || b === '' || (typeof b === 'object' && !Array.isArray(b) && Object.keys(b).length === 0);
export function _repairFetchBody(normCalls: any[]): void {
    for (const nc of normCalls) {
        const a = nc.args;
        // A body with no method can only mean a POST — fetch() rejects a body on a GET (v0.61
        // AutomationBench: 39 "Request with GET/HEAD method has a body"; v0.60: 5). An explicit
        // GET/HEAD is left for fetch_url to explain.
        if (nc.name === 'fetch_url' && a && typeof a === 'object' && a.method == null && !_emptyBody(a.body)) a.method = 'POST';
        if (nc.name !== 'fetch_url' || !a || typeof a !== 'object' || !_emptyBody(a.body)) continue;
        if (/^(GET|HEAD)$/i.test(String(a.method ?? 'GET'))) continue;
        const k = _BODY_ALIASES.find(k => a[k] != null && (typeof a[k] === 'object' || typeof a[k] === 'string'));
        if (k) { a.body = a[k]; delete a[k]; }
    }
}

/**
 * One-shot repair pass for a batch of OAI tool_calls.
 *   raw = the tool_calls array from the model response (.function.arguments are strings)
 *
 * Steps (in order — ordering is load-bearing):
 *   1. _repairToolCallArgs  — fix fence-wrapped / malformed JSON argument strings in raw
 *   2. normalize            — JSON.parse the now-repaired argument strings into {name, args}
 *   3. _repairToolNames     — extract valid tool name from embedded XML artifacts
 *   4. _repairArgEnvelope   — unwrap arg_keys/arg_values double-serialization
 *   4a. _repairGluedArgs    — file-edit arguments the server's parser split at a backtick or <|"|>
 *   4b. _repairPathArg      — file_name/file_path/… → path on file tools
 *   4c. _repairFetchBody    — params/parameters/json/… → body on non-GET fetch_url
 *   5. _repairExecCodeArgs  — execute_code alias resolution, fence stripping, lang canon
 *
 * Returns { bad, norm }:
 *   bad  — tool names whose JSON args were irreparable (for nudging); empty if all fixed
 *   norm — the normalized {name, args} array after all repairs
 *
 * Workers can ignore bad; the main loop uses it to emit a targeted bad-args nudge.
 */
// Every call of a response gets an id of its own before anything runs. A missing id, or one that two calls of the batch share, would pair
// several results with one call in the next request, which a provider rejects or misreads after the tools have already acted (codex R335).
// callOAI applies it to every response it returns, before the message reaches any history or log, so the call and its result keep one id.
export function repairToolCallIds(raw: any[] | null | undefined): void {
    if (!Array.isArray(raw)) return;
    const seen = new Set<string>();
    raw.forEach((tc, i) => {
        if (!tc || typeof tc !== 'object') return;
        if (typeof tc.id !== 'string' || !tc.id || seen.has(tc.id)) tc.id = `call_${i}_${Math.random().toString(36).slice(2, 10)}`;
        seen.add(tc.id);
    });
}

export function repairAllToolCalls(raw: any[]): { bad: string[]; norm: { name: string; args: any }[]; hasEmptyCode: boolean } {
    const bad = _repairToolCallArgs(raw);                    // step 1: repair raw strings
    const norm = raw.map(tc => {                             // step 2: normalize (post-repair)
        try { return { name: tc.function.name, args: JSON.parse(tc.function.arguments) }; }
        catch { return { name: tc.function?.name ?? '', args: {} }; }
    });
    _repairToolNames(norm);                                  // step 3
    _repairArgEnvelope(norm);                                // step 4
    _repairGluedArgs(norm);                                  // step 4a
    _repairPathArg(norm);                                    // step 4b
    _repairFetchBody(norm);                                  // step 4c
    const hasEmptyCode = _repairExecCodeArgs(norm);          // step 5
    // step 6: the model's own call syntax leaked into the argument names. vLLM's Gemma parser turns `path:<|"|>tools.ts<|"|>,start_line:402,...`
    // into the single key `tools.ts<|"|>,start_line` and drops the other values (self-analysis P3: two replace_in_file calls, each
    // answered "old_string is empty"). The values cannot be recovered; the call is reported to the model like unparseable arguments.
    // A name holding a line break or ending in "`,path" is the same damage with a backtick as the string's end (step 4a rebuilds what it can).
    for (const c of norm) if (Object.keys(c.args ?? {}).some(k => k.includes('<|') || k.includes('\n') || /`\s*[,;]\s*[a-z_]+$/.test(k)) && !bad.includes(c.name)) bad.push(c.name);
    return { bad, norm, hasEmptyCode };
}

// Window bridge for free-variable access from sibling modules (house pattern).
Object.assign(window, { repairAllToolCalls });

/** A call the model wrote as text instead of a native tool call, in any of the known shapes; used by both step loops.
 *  xml: <search_workspace>{…} text. bracket: [[{"name":"…","parameters":{…}}]]. inline: the whole reply is `read_file("x")` or {"tool":"read_file","path":"x"}
 *  (glm5.3-flash, 2026-09-29): the text is only the call, so `keepContent` is false and history keeps the real call without it. */
export function findPseudoCalls(text: string, toolNames: string[], paramOrder: () => Record<string, string[]>): { kind: string; calls: Array<{ name: string; args: any }>; keepContent: boolean } | null {
    const xml = _repairXmlPseudoCalls(text, toolNames) ?? _repairLongcatPseudoCalls(text, toolNames);
    if (xml) return { kind: 'xml', calls: xml, keepContent: true };
    const bracket = _repairBracketPseudoCalls(text, toolNames);
    if (bracket) return { kind: 'bracket', calls: bracket, keepContent: true };
    const inline = _repairInlinePseudoCalls(text, toolNames, paramOrder());
    return inline ? { kind: 'inline', calls: inline, keepContent: false } : null;
}
