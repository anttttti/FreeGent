// page-expect.ts — FreeGent: expected values for check_page probes.
//
// A page that loads has not been shown to do anything (uploads review 2026-10-14: ring-drain checks read
// G.state, which stayed "title" throughout; mountain checks looked for a canvas). `expect` states the value
// a probe must have at the end of the run, so the answer to "did it work" is a result, not an inference.

export interface Expectation { expr: string; equals?: unknown; matches?: string; truthy?: boolean }
export interface ExpectResult { expr: string; ok: boolean; expected: string; actual: string }

const _FALSY = new Set(['', 'false', '0', 'null', 'undefined', 'NaN', '""', "''"]);

/** Parse the tool argument: only well-formed items with a string `expr` and one condition are kept. */
export function parseExpectations(raw: unknown): Expectation[] {
    if (!Array.isArray(raw)) return [];
    const out: Expectation[] = [];
    for (const r of raw.slice(0, 10)) {
        if (!r || typeof r !== 'object' || typeof (r as any).expr !== 'string' || !(r as any).expr.trim()) continue;
        const e: Expectation = { expr: (r as any).expr };
        if ('equals' in (r as any)) e.equals = (r as any).equals;
        else if (typeof (r as any).matches === 'string') e.matches = (r as any).matches;
        else if (typeof (r as any).truthy === 'boolean') e.truthy = (r as any).truthy;
        else e.truthy = true;
        out.push(e);
    }
    return out;
}

// A group that is itself repeated (`+`, `*`, `{n,`) while it holds a repetition or alternation at any depth: `^((a+))+$` is as costly as `(a+)+$`,
// so the scan carries "holds a repetition" up through plain groups (codex R239, D040).
function repeatsRepetition(p: string): boolean {
    const holds: boolean[] = [false];
    let inClass = false;
    for (let i = 0; i < p.length; i++) {
        const c = p[i];
        if (c === '\\') { i++; continue; }
        if (inClass) { if (c === ']') inClass = false; continue; }
        if (c === '[') inClass = true;
        else if (c === '(') holds.push(false);
        else if (c === ')' && holds.length > 1) {
            const inner = holds.pop()!;
            if (inner && /^\s*(?:[+*]|\{\d*,|\{(?:[2-9]|\d\d+)\})/.test(p.slice(i + 1))) return true;
            if (inner) holds[holds.length - 1] = true;
        } else if (c === '|' || c === '+' || c === '*' || c === '{') holds[holds.length - 1] = true;
    }
    return false;
}
// The pattern runs on the app's own thread (the probe value comes back from the sandbox), so one that backtracks without end froze the
// whole UI (codex R239: `(a+)+$` against a long near-match). Refused: a quantified group that contains a quantifier or an alternation,
// a back-reference, and patterns over 300 characters. The value is at most 4,000 characters, so what is left runs in bounded time.
export function unsafePatternReason(pattern: string): string | null {
    if (pattern.length > 300) return 'longer than 300 characters';
    if (/\\[1-9]|\\k</.test(pattern)) return 'it uses a back-reference';
    if (repeatsRepetition(pattern)) return 'a repeated group contains a repetition or alternation, which can take very long';
    // Adjacent open-ended repetitions (`a+a+a+a+b`) cost a power of the text's length without any group: more than three of them are refused.
    let open = 0, cls = false;
    for (let i = 0; i < pattern.length; i++) {
        const c = pattern[i];
        if (c === '\\') { i++; continue; }
        if (cls) { if (c === ']') cls = false; continue; }
        if (c === '[') cls = true;
        else if (c === '+' || c === '*' || (c === '{' && /^\{\d+,\}/.test(pattern.slice(i)))) open++;
    }
    if (open > 3) return 'it has more than three open-ended repetitions, which can take very long';
    return null;
}

/** Judge one probe value (the page's JSON/string rendering of the expression) against its expectation. */
export function judgeExpectation(e: Expectation, value: unknown, error?: string): ExpectResult {
    const actual = error ? `error: ${error}` : String(value ?? 'undefined');
    if (error) return { expr: e.expr, ok: false, expected: describe(e), actual };
    let ok = false;
    if ('equals' in e) {
        const want = typeof e.equals === 'string' ? e.equals : JSON.stringify(e.equals);
        // probe values arrive as the page's string form: "5", "true", "\"title\""; accept the bare string too
        ok = actual === want || actual === JSON.stringify(e.equals) || actual.replace(/^"|"$/g, '') === String(e.equals);
    } else if (e.matches !== undefined) {
        const unsafe = unsafePatternReason(e.matches);
        if (unsafe) return { expr: e.expr, ok: false, expected: describe(e), actual: `pattern not run: ${unsafe}; use a simpler pattern` };
        try { ok = new RegExp(e.matches).test(actual); } catch { ok = false; }
    } else {
        ok = !_FALSY.has(actual.trim()) === (e.truthy !== false);
    }
    return { expr: e.expr, ok, expected: describe(e), actual };
}
function describe(e: Expectation): string {
    if ('equals' in e) return `= ${typeof e.equals === 'string' ? e.equals : JSON.stringify(e.equals)}`;
    if (e.matches !== undefined) return `matches /${e.matches}/`;
    return e.truthy === false ? 'falsy' : 'truthy';
}

export function summarizeExpectations(results: ExpectResult[]): string {
    const failed = results.filter(r => !r.ok);
    if (!failed.length) return `${results.length}/${results.length} expectations met.`;
    return `${results.length - failed.length}/${results.length} expectations met; not met: `
        + failed.slice(0, 3).map(r => `${r.expr} expected ${r.expected}, got ${r.actual}`).join('; ');
}
