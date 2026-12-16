// write-allow.ts — FreeGent: path allowlist for the file-writing tools (fg-run --write-allow).
//
// When a list is set, write_file, append_file, replace_in_file, apply_patch, delete_file and undo_write may only
// touch the listed files and directories; any other path is refused before anything is written, with a message
// that names the allowed paths so the model can send the call again. For runs whose task says "write only in out/":
// an analysis or test-writing run that rewrote a product file (self-analysis W7r2: a full write_file of
// storage-usage.ts with its backslashes doubled) is stopped at the call instead of being found by a diff afterwards.
//
// Like --fetch-allow this is request policy, not containment: execute_code can still write anywhere the process
// can. No list (the default) → the tools behave exactly as before.

import { normalizeWorkspacePath } from './path-norm.js';

let _allowed: string[] | null = null;

// The same reading as the writers' (path-norm.ts): `a/./b`, `./a` and `/workspace/a` are one name. A path that climbs out keeps a `..` segment, which the checks below refuse.
const _norm = (p: string): string => { const r = normalizeWorkspacePath(p); return r.error ? '../' : r.path; };

/** Comma-separated workspace-relative files or directories ("out/", "notes/report.md"). Throws on an empty list or on `..` / absolute-looking entries that cannot be matched. */
export function parseWriteAllow(spec: string): string[] {
    const raw = spec.split(',').map(s => s.trim()).filter(Boolean);
    // An entry is written as it is meant: `out/../src` is a mistake to refuse, not a spelling of `src`.
    for (const e of raw) if (e.replace(/\\/g, '/').split('/').includes('..')) throw new Error(`--write-allow: ".." is not allowed in ${e}`);
    for (const e of raw) { const r = normalizeWorkspacePath(e); if (r.error) throw new Error(`--write-allow: ${r.error}`); }   // a NUL or a stray surrogate is a mistake to refuse, not an empty list
    const entries = raw.map(_norm).filter(Boolean);
    if (!entries.length) throw new Error('--write-allow: no paths given');
    return entries.map(e => e.replace(/\/+$/, ''));
}

export function setWriteAllow(entries: string[] | null): void { _allowed = entries; }
export function isWriteAllowActive(): boolean { return _allowed !== null; }

/** Error text when `path` is outside the allowed paths, else null. */
export function checkWriteAllowed(toolName: string, path: unknown): string | null {
    if (!_allowed) return null;
    const p = _norm(String(path ?? ''));
    // No usable path at all (the model sent only `content`, or the key was garbled): say so, rather than
    // "undefined is outside…", which gave the model nothing to correct (T15: four identical retries).
    if (!p) return `${toolName}: the call has no "path" argument. Send it again with "path" set to a file inside the allowed paths (${_allowed.join(', ')}). Nothing was written.`;
    if (p.split('/').includes('..')) return `${toolName}: ${String(path)} is outside the paths this run may write. Allowed: ${_allowed.join(', ')}. Nothing was written.`;
    if (_allowed.some(a => p === a || p.startsWith(a + '/'))) return null;
    return `${toolName}: ${p} is outside the paths this run may write. Allowed: ${_allowed.join(', ')}. Nothing was written; send the call again with a path inside them.`;
}
