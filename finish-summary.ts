// finish-summary.ts — what a finished headless run can say about the files it changed, from the tool log and the disk, not from
// the model's own account. The self-analysis runs had five runs that ended with a file emptied or unparseable and a
// final message that did not say so. The changed paths come from verification.ts (the same record that decides `verification`).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, extname } from 'node:path';
import { JSONC_RE } from './syntax-check.js';

export interface ChangedFile { path: string; problem: string | null }

let _ts: any | undefined;
async function _typescript(): Promise<any | null> {
    if (_ts !== undefined) return _ts;
    try { _ts = (await import('typescript' as string)).default ?? (await import('typescript' as string)); } catch { _ts = null; }
    return _ts;
}
/** For tests: pretend the typescript package is (null) or is not (undefined: looked up again) installed. */
export function _setTypescriptForTest(v: any | null | undefined): void { _ts = v; }

/** `null` when the file looks fine; otherwise what is wrong with it: gone, empty, or a syntax error. Only obvious breakage is reported. */
async function problemWith(abs: string): Promise<string | null> {
    if (!existsSync(abs)) return 'no longer exists';
    let st; try { st = statSync(abs); } catch { return null; }
    if (!st.isFile()) return st.isDirectory() ? 'is now a directory, not a file' : null;
    if (st.size === 0) return 'EMPTY (0 bytes)';
    if (st.size > 2_000_000) return null;
    const ext = extname(abs).toLowerCase();
    let text: string; try { text = readFileSync(abs, 'utf8'); } catch { return null; }
    if (ext === '.json' && JSONC_RE.test(abs)) {
        // tsconfig.json and the like allow comments and trailing commas: TypeScript's own config parser decides, and without it the file is unchecked (U008).
        const ts = await _typescript();
        const err = ts?.parseConfigFileTextToJson?.(abs, text)?.error;
        return err ? `invalid JSON (${String(ts.flattenDiagnosticMessageText(err.messageText, ' ')).slice(0, 80)})` : null;
    }
    if (ext === '.json') { try { JSON.parse(text); } catch (e: any) { return `invalid JSON (${String(e?.message ?? e).slice(0, 80)})`; } return null; }
    if (['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'].includes(ext)) {
        const ts = await _typescript();
        if (!ts) return null;
        try {
            const out = ts.transpileModule(text, { reportDiagnostics: true, fileName: abs, compilerOptions: { allowJs: true, jsx: ts.JsxEmit?.Preserve } });
            const d = (out.diagnostics ?? []).find((x: any) => x.category === ts.DiagnosticCategory?.Error);
            if (!d) return null;
            const pos = d.file && d.start != null ? d.file.getLineAndCharacterOfPosition(d.start) : null;
            return `syntax error${pos ? ` at line ${pos.line + 1}` : ''}: ${String(ts.flattenDiagnosticMessageText(d.messageText, ' ')).slice(0, 80)}`;
        } catch { return null; }
    }
    return null;
}

/** The files the run changed (workspace-relative where they are inside it), each with its problem or null. `deleted`: paths the run
 *  deleted on purpose; still gone, they are listed as deleted, not broken (codex Review936). `onDisk: false`: the files live elsewhere
 *  (a task container, FG_TARGET_CONTAINER), so this process's disk says nothing about them and they are listed unchecked (codex Review937). */
export async function checkChangedFiles(root: string, files: Iterable<string>, opts: { deleted?: Set<string>; onDisk?: boolean } = {}): Promise<ChangedFile[]> {
    const seen = new Set<string>(), out: ChangedFile[] = [];
    for (const f of files) {
        const abs = isAbsolute(f) ? f : join(root, f);
        const rel = relative(root, abs);
        const shown = rel && !rel.startsWith('..') ? rel : abs;
        if (seen.has(shown)) continue;
        seen.add(shown);
        if (opts.onDisk === false) { out.push({ path: shown, problem: null }); continue; }
        if ((opts.deleted?.has(f) || opts.deleted?.has(shown)) && !existsSync(abs)) { out.push({ path: `${shown} (deleted)`, problem: null }); continue; }
        out.push({ path: shown, problem: await problemWith(abs) });
    }
    return out;
}

/** Lines for stderr at the end of a workflow run; empty when nothing was changed and the run completed. */
export function finishLines(finish: { signal: string; stopReason: string | null; timedOut: boolean; verification: string }, files: ChangedFile[]): string[] {
    const lines: string[] = [];
    const how = finish.signal === 'complete' ? 'complete' : `${finish.signal}${finish.stopReason ? ` (${finish.stopReason})` : finish.timedOut ? ' (time limit)' : ''}`;
    if (finish.signal !== 'complete' || files.length) lines.push(`[fg-run] finished: ${how}; verification: ${finish.verification}`);
    if (files.length) {
        const shown = files.slice(0, 20).map(f => f.problem ? `${f.path} [${f.problem}]` : f.path).join(', ');
        lines.push(`[fg-run] changed ${files.length} file${files.length === 1 ? '' : 's'}: ${shown}${files.length > 20 ? ', ...' : ''}`);
        // Without the typescript package no JS/TS file is checked, and a clean-looking summary said nothing about that (codex N70).
        if (_ts === null && files.some(f => !f.problem && /\.(?:[cm]?[jt]sx?)$/i.test(f.path)))
            lines.push('[fg-run] note: the typescript package is not installed here, so changed JavaScript/TypeScript files were not checked for syntax errors');
        const bad = files.filter(f => f.problem);
        if (bad.length) lines.push(`[fg-run] WARNING: ${bad.length} changed file${bad.length === 1 ? ' is' : 's are'} broken: ${bad.map(f => f.path).join(', ')}`);
    }
    return lines;
}
