// path-norm.ts — the one reading of a workspace path. A file is named relative to the workspace ("src/app.js"); the browser runtimes mount the workspace at /workspace, so
// "/workspace/src/app.js", "/src/app.js" and "./src/app.js" name the same file, and the path is normalised as a shell would: "a//b", "a/./b", "x/../a/b" and "a/b/" are "a/b".
// workspace.ts (workspaceName), write-allow.ts and the sandbox host's credential check used three readings of this, which disagreed on `./` before `/workspace/` and on `a/./b`.
// Pure, no imports.

/** `error` is set when the path cannot be a workspace file (a NUL, or it climbs out of the workspace); `path` is then ''. */
export type NormalizedPath = { path: string; error?: string };

export function normalizeWorkspacePath(raw: unknown): NormalizedPath {
    const given = String(raw ?? '');
    let p = given.trim();
    // A Windows-style path ("C:\\x\\y.txt") is a path inside the workspace like any other, never a drive.
    if (/^[A-Za-z]:[\\/]/.test(p)) p = p.slice(2);
    p = p.replace(/\\/g, '/');
    // A NUL or a lone surrogate cannot be a file name in a ZIP, a folder or a download: two such names collapsed into one or ended early there (Z010).
    if (/\0/.test(p) || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(p) || /(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(p)) return { path: '', error: 'A file name cannot contain a NUL character or an unpaired surrogate; use a plain name.' };
    // The mount point comes off first, then `.` and `..` are resolved: `./workspace/x` is a file called workspace/x, `/workspace/./x` is x.
    if (p === '/workspace' || p.startsWith('/workspace/')) p = p.slice('/workspace'.length);
    const out: string[] = [];
    for (const seg of p.split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') {
            if (!out.length) return { path: '', error: `Path '${given}' is outside the workspace — use a path inside it, e.g. '${p.split('/').filter(x => x && x !== '.' && x !== '..').join('/') || 'file.txt'}'` };
            out.pop();
            continue;
        }
        out.push(seg);
    }
    return { path: out.join('/') };
}
