// turn-terminal.ts — the pure text rules of the turn protocol: what counts as a terminal state line (COMPLETED, DONE, BLOCKED …), how it is stripped from the text shown, and
// whether a reply asks the user something. No imports, so a Node entry point can load it before its window exists (headless-runner.ts does).
// turn-protocol.ts re-exports these and adds the parts that call the model.

// The detector accepts high-prior synonyms (DONE, TERMINATE, TASK COMPLETE from AutoGen/
// LangChain-style pretraining data) since half-compliant models drift to those.
// The leading blanks stop at a line break ([^\S\n]): with `\s*` every newline of a run of blank lines started a scan to the end of the run (quadratic).
export const _TERMINAL_RE   = /(?:^|\n)[^\S\n]*\*{0,2}(?:DONE|COMPLETED|TASK COMPLETE|TERMINATE)[.!]?\*{0,2}\s*$/;

// Strips terminal tokens and leaked reasoning tags from text shown to the user /
// captured as the benchmark answer. Handles unclosed think-tags too — AgentBench OS
// task 25's entire final answer was a bare "</thinking".
function _stripOnce(text: string): string {
    return (text || '')
        .replace(_TERMINAL_RE, '')
        .replace(/\s+\*{0,2}(?:DONE|COMPLETED|TASK COMPLETE|TERMINATE)[.!]?\*{0,2}\s*$/, '')
        // Same-line leak: the model glues the token to the value ("13COMPLETED", DB-16).
        // End-of-string only, and only when directly attached to non-whitespace — the
        // line-anchored rules above already handle the separated forms.
        // NOTE: no lookbehind — Safari 12 doesn't support (?<=...). Capture the
        // preceding non-whitespace char and restore it instead.
        .replace(/(\S)COMPLETED\s*$/, '$1')
        // Acknowledgment-prefix: "COMPLETED. Here is the answer" or "COMPLETED — summary" —
        // token at start-of-string followed by optional em-dash/en-dash separator and content.
        // _isComplete() recognises this as a valid exit; strip the token and any leading
        // separator so only the result body shows.
        // Requires \s+ or [—–-]\s* so bare "COMPLETED" is left for the end-of-string rules.
        .replace(/^\s*\*{0,2}(?:DONE|COMPLETED|TASK COMPLETE|TERMINATE)[.!:]?\*{0,2}(?:\s*[—–-]+\s*|\s+)/, '')
        // Strip leading BLOCKED: prefix — the reason text is kept for display, but the
        // protocol marker is an internal state token, not user-facing copy.
        .replace(/^\s*\*{0,2}BLOCKED\*{0,2}:\s*/m, '')
        // Worker status footer — models sometimes copy this protocol into their own output
        // when it appears in conversation context (via history injection or tool results).
        // _isComplete() recognises it as a valid exit signal but _stripTerminal must also
        // remove it so the marker never leaks into the user-visible message text.
        .replace(/\n?^STATUS:\s*(?:complete|blocked|partial)[^\n]*$/im, '')   // the whole line, as _isComplete accepts it by its prefix: "STATUS: completed everything" ended the turn and stayed in the text (R114-3)
        // Strip complete <thought>...</thought> blocks (Gemma4 inline reasoning).
        // Then strip any unclosed <thought>… block that reaches end-of-text — Pi can
        // truncate the response before the closing tag is emitted, and the unclosed
        // block never matches the complete-block regex.  Mop up stray tags last.
        // Order matters: full-block first so content doesn't survive as orphaned text.
        .replace(/<thought>[\s\S]*?<\/thought>\n?/gi, '')
        .replace(/<thought>[\s\S]*/gi, '')        // unclosed: from <thought> to EOT
        .replace(/<\/?(?:think|thinking|thought)>?/gi, '')
        .replace(/<\/?(?:handover_context|original_request)>/gi, '')
        .trimEnd();
}

// One pass strips the footer after the terminal-token rules have run, so a token that the footer was hiding stayed ("COMPLETED\n\nSTATUS: complete" left COMPLETED): repeat until the text is stable (R110-2).
export function _stripTerminal(text: string): string {
    let t = _stripOnce(text);
    for (let i = 0; i < 3; i++) { const next = _stripOnce(t); if (next === t) break; t = next; }
    return t;
}

// Matches a genuine BLOCKED state declaration at the start of a line (optionally bolded),
// e.g. "BLOCKED: <reason>" or "**Blocked:**" — not the bare word "blocked" appearing in prose
// (a real incident: a response discussing "hard block"/"blocks completion" as ordinary
// technical content was misdetected as a blocked-exit declaration by a plain \bBLOCKED\b match).
export const _BLOCKED_DECLARATION_RE = /^\*{0,2}(?:BLOCKED\*{0,2}:|STATUS:\s*blocked\b)/im;   // `STATUS: blocked` (the worker-style footer) is a declared block at every check that reads this, not only the last (harness review 1.10, review of c55d7d4)

// Returns true when text looks like a genuine final answer that should not be intercepted.
export function _isComplete(text: string): boolean {
    if (_TERMINAL_RE.test(text)) return true;                    // COMPLETED / DONE / TERMINATE
    if (_BLOCKED_DECLARATION_RE.test(text)) return true;          // BLOCKED: <reason> — declared exit
    if (/^STATUS:\s*(complete|blocked|partial)/im.test(text)) return true; // worker status footer
    if (/^##\s+(?:Task\s+done|Outcome\b)/im.test(text)) return true; // ## Task done / ## Outcome header
    // Same-line terminal: model writes "Helsinki. COMPLETED" or "0 files. COMPLETED." on one line.
    // _TERMINAL_RE requires a leading newline or start-of-string before the token, which doesn't
    // match when the token is glued to the answer on the same line. End-of-string position is
    // unambiguous — a model that writes X at the very end of its response intends to terminate.
    if (/\b(?:COMPLETED|DONE|TASK COMPLETE|TERMINATE)[.!]?\s*$/.test(text)) return true;
    // Acknowledgment-prefix pattern: model writes "COMPLETED. [summary]" — COMPLETED at the
    // start of the response followed by a short explanation. Treat the response as complete.
    if (/^\s*\*{0,2}(?:DONE|COMPLETED|TASK COMPLETE|TERMINATE)[.!:]?\*{0,2}\s+\S/.test(text)) return true;   // `COMPLETED: <answer>` is the form the prompts ask for (L10)   // upper case only, like the rules above: "Done reading the config. Next I will …" is narration, not an exit
    return false;
}

// Detects user-directed questions in model output — interrogatives that ask "you" (the user) for
// something. Used to redirect autonomous agents that stall waiting for clarification.
export function _isUserQuestion(text: string): boolean {
    if (!/\?/.test(text)) return false;
    return /\b(can you|could you|would you|please (?:provide|share|tell|give|send|clarify|specify|confirm)|what (?:is|are|would) your|do you (?:have|want|know)|would it be|is there any(?:thing)? you|are you able|have you)\b/i.test(text);
}
