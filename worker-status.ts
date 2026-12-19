// worker-status.ts — reading what a worker answered: the STATUS footer of its report, the first JSON object of a merge answer, and one status for a whole run_workers call.
// Moved out of workers.ts (2026-12-15 deep review §1.2); pure text functions, re-exported by workers.ts.

// Status of a whole run_workers call from its workers' statuses and the number of files that were
// neither applied nor merged. A partial worker used to count as complete: only blocked ones were looked at.

export function _workerRunStatus(statuses: string[], unmergedFiles = 0): 'blocked' | 'partial' | 'complete' {
    const st = statuses.map(s => String(s ?? '').toLowerCase());
    if (st.length > 0 && st.every(s => s === 'blocked')) return 'blocked';
    return st.some(s => s !== 'complete') || unmergedFiles > 0 ? 'partial' : 'complete';
}

/** The first balanced `{…}` in `text` that parses as JSON (braces inside strings do not count), or null.
 *  Bounded (hermes review §26: unmatched braces made it quadratic, 5.8 s on a 60k reply): no scan runs past the last `}`, and at most
 *  _JSON_START_LIMIT opening braces are tried as starts. */

const _JSON_START_LIMIT = 256;

export function _firstJsonObject(text: string, accept?: (v: Record<string, any>) => boolean): Record<string, any> | null {   // accept: the answer's own shape; a small object in the preamble (an example, a note) is passed over
    const end = text.lastIndexOf('}') + 1;
    let tries = 0;
    for (let start = text.indexOf('{'); start !== -1 && start < end && tries++ < _JSON_START_LIMIT; start = text.indexOf('{', start + 1)) {
        let depth = 0, inStr = false, esc = false;
        for (let i = start; i < end; i++) {
            const c = text[i];
            if (inStr) { if (esc) esc = false; else if (c === '\\') esc = true; else if (c === '"') inStr = false; continue; }
            if (c === '"') inStr = true;
            else if (c === '{') depth++;
            else if (c === '}' && --depth === 0) {
                try { const v = JSON.parse(text.slice(start, i + 1)); if (v && typeof v === 'object' && (!accept || accept(v))) return v; } catch { /* not JSON: try the next brace */ }
                break;
            }
        }
    }
    return null;
}

// The worker's final report ends with "STATUS: complete|blocked|partial". The LAST such line outside a fenced block is the footer: an earlier line
// (a quoted example, documentation the worker read, a fenced sample) used to win, so a worker that ended "STATUS: partial" was reported complete
// (codex R26-001). `index` is where the footer starts, so removing it never touches an identical earlier line.

export function parseWorkerStatus(text: string): { status: string; note: string | null; footer: string | null; index: number } {
    const fenced: Array<[number, number]> = [...text.matchAll(/```[\s\S]*?(?:```|$)/g)].map(m => [m.index!, m.index! + m[0].length]);
    const inFence = (i: number) => fenced.some(([from, to]) => i >= from && i < to);
    let last: RegExpMatchArray | null = null;
    for (const m of text.matchAll(/STATUS:\s*(complete|blocked|partial)\b[.!]?[ \t]*(?:[—–:-]+[ \t]*(.*))?$/gim)) if (!inFence(m.index!)) last = m;
    if (!last) return { status: 'complete', note: null, footer: null, index: -1 };
    const [footer, status, note] = last;
    return { status: status.toLowerCase(), note: note?.trim() || null, footer, index: last.index! };
}

