// node-fs-adapter.js — NodeFsAdapter: filesystem backend for agent workspace ops (Node.js only).
// Never imported by browser code. Injected via window.setWorkspaceAdapter() in the headless runner.
import { SKIP_DIRS } from './skip-dirs.js';
import { readFile, writeFile, mkdir, unlink, readdir, stat, realpath } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { scrubEnv } from './secret-env.js';
import { join, dirname, resolve } from 'node:path';
import type { WorkspaceAdapter } from './workspace.js';
import { listFiles } from './workspace/workspace-scan.js';

const _LOCAL = 'local/';
const _SKIP = SKIP_DIRS;
// Dot-entries are not listed (tool state, caches, credentials: .git, .venv, .ssh, .env), with these
// exceptions, which are part of a project and which an agent is asked to edit. Hiding them too left
// CI workflows and ignore files invisible to list_files and to the check for what a worker's code
// run had written.
const _SHOWN_DOT_DIRS = new Set(['.github', '.gitlab', '.circleci', '.husky', '.devcontainer', '.storybook']);
const _SHOWN_DOT_FILE_RE = /^\.(?:gitignore|gitattributes|gitmodules|dockerignore|editorconfig|nvmrc|node-version|python-version|ruby-version|tool-versions|env\.(?:example|sample|template)|gitlab-ci\.yml|travis\.yml|pre-commit-config\.ya?ml|eslintrc(?:\.\w+)?|eslintignore|prettierrc(?:\.\w+)?|prettierignore|babelrc(?:\.\w+)?|stylelintrc(?:\.\w+)?|flake8|pylintrc|coveragerc|clang-format|clang-tidy|rubocop\.yml|mocharc(?:\.\w+)?|browserslistrc)$/;
function isListedDotEntry(name: string, isDirectory: boolean): boolean {
    return isDirectory ? _SHOWN_DOT_DIRS.has(name) : _SHOWN_DOT_FILE_RE.test(name);
}

/** What a failed read means, for the model: not every failure is a missing file. */
export function readFailureMessage(err: any, path: string): string {
    switch (err?.code) {
        case 'EISDIR':  return `"${path}" is a directory — use list_files to see what is in it.`;
        case 'EACCES': case 'EPERM': return `Permission denied reading "${path}".`;
        case 'ENOENT': case 'ENOTDIR': return `File not found: ${path}`;
        case 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER': case 'ERR_FS_FILE_TOO_LARGE':
            return `"${path}" is too large to read whole — read a range with start_line/end_line, or use execute_code (head, tail, grep).`;
        default: return `Could not read "${path}" (${err?.code ?? err?.message ?? 'unknown error'}) — it may exist; try again or read it another way.`;
    }
}

// ── Shared by NodeFsAdapter and DockerFsAdapter ──────────────────────────────

const _OFFICE_RE = /\.(odt|ods|odp|odf|docx|xlsx|pptx)$/i;

/** Python that prints the text of an Office/OpenDocument archive; pathExpr is a Python expression. */
function _officeExtractPy(pathExpr: string): string {
    return [
        'import zipfile,sys,re',
        'try:',
        ` z=zipfile.ZipFile(${pathExpr})`,
        ' n=z.namelist()',
        " cands=['content.xml','word/document.xml']+[x for x in n if x.endswith('/content.xml') or x.startswith('xl/')]",
        " t=[re.sub(r'<[^>]+>',' ',z.read(f).decode('utf-8','ignore')) for f in cands if f in n]",
        " print((re.sub(r'\\s+',' ',' '.join(t)).strip() or '[no text in archive]')[:100000])",
        'except Exception as e:',
        " print('[doc extract failed: '+str(e)+']')",
    ].join('\n');
}

/** Extracted text, or '' when extraction failed (the caller then reads the file normally). */
function _usableOfficeText(text: string): string {
    return text.trim() && !text.startsWith('[doc extract failed') ? text : '';
}

/** Throws the "binary file" error when the first 512 bytes hold a NUL; otherwise decodes as UTF-8. */
function _decodeTextOrThrow(buf: Buffer, path: string): string {
    const probe = buf.subarray(0, 512);
    if (probe.includes(0)) {
        const hint = probe.subarray(0, 5).toString('ascii').startsWith('%PDF-')
            ? `Use execute_code(language='bash', code='pdftotext "${path}" -') to extract text.`
            : `Use execute_code(language='bash', code='file "${path}"') to identify the format.`;
        throw new Error(`Binary file — cannot read as text: ${path}. ${hint}`);
    }
    return buf.toString('utf8');
}

/**
 * Recursive directory listing. skipNoise drops _SKIP directories; maxDepth caps recursion (Infinity
 * = none); withStat adds size/mtime (a failed stat still lists the file). Dot-entries are always skipped.
 */
async function _walkFiles(root: string, { skipNoise = true, maxDepth = Infinity, withStat = false } = {}) {
    const files: Array<{ name: string; size?: number; lastModified?: number }> = [];
    const walk = async (dir: string, prefix: string, depth: number): Promise<void> => {
        let entries;
        try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
        const pending: Promise<void>[] = [];
        for (const e of entries) {
            if ((skipNoise && _SKIP.has(e.name)) || (e.name.startsWith('.') && !isListedDotEntry(e.name, e.isDirectory()))) continue;
            const rel = prefix ? `${prefix}/${e.name}` : e.name;
            const abs = join(dir, e.name);
            if (e.isDirectory()) {
                if (depth < maxDepth) pending.push(walk(abs, rel, depth + 1));
            } else if (withStat) {
                pending.push(stat(abs)
                    .then(s => { files.push({ name: rel, size: s.size, lastModified: s.mtimeMs }); })
                    .catch(() => { files.push({ name: rel, size: 0, lastModified: 0 }); }));
            } else {
                files.push({ name: rel });
            }
        }
        if (pending.length) await Promise.all(pending);
    };
    await walk(root, '', 0);
    return files;
}

// What the listing leaves out, by entry: the noise directories, and dot-entries other than the project's own.
export const _skipEntry = (name: string, isDir: boolean): boolean => (isDir && _SKIP.has(name)) || (name.startsWith('.') && !isListedDotEntry(name, isDir));   // a FILE named dist or build is a file (R110-4)
// A listing is bounded: in a git repository it is the project's files (tracked, and untracked but not ignored — `git ls-files`), whatever
// the size of the folders .gitignore leaves out; elsewhere a walk with a budget. A TUI run in a repo with 160k files in ignored folders spent
// most of its time in the unbounded stat-walk that every worker command, every turn end and every list_files made of the whole tree.
const _LIST_MAX_ENTRIES = 30_000, _LIST_DEADLINE_MS = 3_000;
const _TRUNCATED_NOTE = (n: number) => `[listing truncated at ${n} entries — use execute_code bash \`find\` or \`ls\` for full coverage]`;
async function _projectFiles(root: string, withStat: boolean): Promise<{ listing: Awaited<ReturnType<typeof listFiles>>; files: Array<{ name: string; size?: number; lastModified?: number }> }> {
    const listing = await listFiles(root, { maxEntries: _LIST_MAX_ENTRIES, deadlineMs: _LIST_DEADLINE_MS, skipEntry: _skipEntry });
    const files: Array<{ name: string; size?: number; lastModified?: number }> = listing.files.map(name => ({ name }));
    if (withStat) {
        // A few at a time: enough to keep the disk busy without starving the rest of the program.
        let next = 0;
        const worker = async () => {
            for (let i = next++; i < files.length; i = next++) {
                try { const s = await stat(join(root, files[i].name)); files[i].size = s.size; files[i].lastModified = s.mtimeMs; }
                catch { files[i].size = 0; files[i].lastModified = 0; }   // a file git still lists but that is gone: listed, as the walk listed a failed stat
            }
        };
        await Promise.all(Array.from({ length: 32 }, worker));
    }
    return { listing, files };
}

export class NodeFsAdapter implements WorkspaceAdapter {
    _root: string;
    root: string;
    _sidecarRoot: string | null;
    _sidecarPrefixes: string[];

    constructor(root: any, { sidecarRoot = null, sidecarPrefixes = [] } = {}) {
        this._root = resolve(root);
        this.root = this._root;
        this._sidecarRoot = sidecarRoot ? resolve(sidecarRoot) : null;
        this._sidecarPrefixes = sidecarPrefixes;
    }

    _resolve(path: any) {
        if (path == null) throw new Error(`agentWriteFile/agentReadFile: path is required (got ${path})`);
        const rel = path.startsWith(_LOCAL) ? path.slice(_LOCAL.length) : path;
        // Absolute paths outside the workspace root (e.g. /usr/stock.log) cannot be served by
        // this adapter — they live on the container FS, not the agent workspace. Give an
        // actionable error so the model uses execute_code instead of getting a confusing
        // "file not found". Absolute paths that start with the workspace root are fine — strip
        // the prefix to normalise (avoids join('/workspace', '/workspace/x') double-nesting).
        // Inside means the root itself or below it: "/root/ws2/x" is not inside "/root/ws".
        const inside = (p: string, root: string) => p === root || p.startsWith(root.endsWith('/') ? root : root + '/');
        if (rel.startsWith('/') && !inside(rel, this._root)) {
            throw new Error(`Path '${path}' is an absolute container path — use execute_code(language='bash', code='cat "${path}"') to read files outside the workspace`);
        }
        const norm = rel === this._root ? ''
                   : rel.startsWith(this._root + '/') ? rel.slice(this._root.length + 1)
                   : rel.startsWith('/') ? rel.slice(1)
                   : rel;
        let abs: string;
        if (this._sidecarRoot && this._sidecarPrefixes.some(p => norm.startsWith(p))) {
            abs = join(this._sidecarRoot, norm);
            if (!inside(abs, this._sidecarRoot))
                throw new Error(`Path '${path}' escapes workspace — use a relative path`);
        } else {
            abs = join(this._root, norm);
            if (!inside(abs, this._root))
                throw new Error(`Path '${path}' escapes workspace — use a relative path`);
        }
        return abs;
    }

    /** The path to change, after its real location (symlinks followed, as a write follows them) is checked to be inside the workspace: a link in the project that points
     *  elsewhere (a cloned repository's, an archive's, one the code made) would otherwise let write_file and delete_file change any file the user can. `unlinking` is for
     *  a delete, which removes the link itself and so looks at the directory holding it. Reads are not held to this: a project may link to its data. */
    async _resolveForChange(path: any, unlinking = false): Promise<string> {
        const abs = this._resolve(path);
        const root = (this._sidecarRoot && (abs === this._sidecarRoot || abs.startsWith(this._sidecarRoot + '/'))) ? this._sidecarRoot : this._root;
        const real = async (p: string): Promise<string> => {   // the nearest existing ancestor, resolved, with the not-yet-existing rest put back
            let cur = p, rest = '';
            for (;;) {
                try { return join(await realpath(cur), rest); }
                catch (e: any) { if (e?.code !== 'ENOENT' && e?.code !== 'ENOTDIR') throw e; const up = dirname(cur); if (up === cur) return p; rest = rest ? join(cur.slice(up.length + 1), rest) : cur.slice(up.length + 1); cur = up; }
            }
        };
        const target = await real(unlinking ? dirname(abs) : abs), base = await real(root);
        if (target !== base && !target.startsWith(base.endsWith('/') ? base : base + '/'))
            throw new Error(`Path '${path}' goes through a symbolic link that leaves the workspace`);
        return abs;
    }

    /** The files kept in the sidecar (the redirected prefixes, such as fg-tasks/ and memory/), listed under their workspace names. Reads and writes of
     *  those paths go there, so a listing that walked only the project root never found a task that had just been written (codex R47-001). */
    async _sidecarFiles(withStat: boolean): Promise<Array<{ name: string; size?: number; lastModified?: number }>> {
        if (!this._sidecarRoot) return [];
        const out: Array<{ name: string; size?: number; lastModified?: number }> = [];
        for (const prefix of this._sidecarPrefixes) {
            const dir = prefix.replace(/\/+$/, '');
            const found = await _walkFiles(join(this._sidecarRoot, dir), { skipNoise: false, withStat });
            for (const f of found) out.push({ ...f, name: `${dir}/${f.name}` });
        }
        return out;
    }
    /** Replaces the project's entries under the sidecar's prefixes (shadowed: nothing reads or writes them) with the sidecar's own. */
    _mergeSidecar<T extends { name: string }>(project: T[], side: T[]): T[] {
        if (!this._sidecarRoot || !this._sidecarPrefixes.length) return project;
        return [...project.filter(f => !this._sidecarPrefixes.some(p => f.name.startsWith(p))), ...side];
    }

    async agentListFiles() {
        const { listing, files } = await _projectFiles(this._root, true);
        const merged = this._mergeSidecar(files, await this._sidecarFiles(true));
        if (!listing.complete) merged.push({ name: _TRUNCATED_NOTE(files.length), size: 0, lastModified: 0 });
        return merged as Array<{name: string; size: number; lastModified: number}>;
    }

    /** Full workspace walk with _SKIP exclusions, WITHOUT stat() calls, and with a
     *  depth cap.  Used by collectWorkspacePaths() for skill-trigger matching.
     *
     *  Why the depth cap matters: a workspace like FreeGent keeps benchmark
     *  output in tmp/ (57K files at full depth).  Without the cap, all those
     *  async readdir callbacks land on the event loop concurrently with Ink's
     *  render cycle and freeze the TUI for several seconds.  maxDepth=4 still
     *  covers every realistic source-tree layout while bounding the total entry
     *  count to a few thousand regardless of how large tmp/, notes/, logs/ etc. grow.
     */
    async agentListFilesNoStat(maxDepth = 4): Promise<Array<{name: string}>> {
        // In a git repository the project's own files are the answer, at any depth; elsewhere the depth cap keeps the walk small.
        const side = await this._sidecarFiles(false);
        const { listing, files } = await _projectFiles(this._root, false);
        if (listing.via === 'git') return this._mergeSidecar(files.map(f => ({ name: f.name })), side);
        return this._mergeSidecar(await _walkFiles(this._root, { maxDepth }), side);
    }

    async agentDirExists(path: string): Promise<boolean> {
        try { return (await stat(this._resolve(path))).isDirectory(); } catch { return false; }
    }

    /** Top-level directories present but left out of every workspace listing (build output, caches,
     *  dependencies). list_files names them so "no build/ directory" is never concluded from a listing. */
    async agentHiddenDirs(): Promise<string[]> {
        try {
            const dirs = (await readdir(this._root, { withFileTypes: true })).filter(e => e.isDirectory() && !e.name.startsWith('.'));
            const hidden = new Set(dirs.filter(e => _SKIP.has(e.name)).map(e => e.name));
            // In a git repository, a folder .gitignore leaves out has no listed files: say so too, or "there is no notes/ here" is concluded from the listing.
            const { listing } = await _projectFiles(this._root, false);
            if (listing.via === 'git') {
                const shown = new Set(listing.files.map(f => f.split('/')[0]));
                for (const e of dirs) {
                    if (shown.has(e.name)) continue;
                    // An empty folder is not "hidden"; only one with something in it that the listing leaves out.
                    try { if ((await readdir(join(this._root, e.name))).length) hidden.add(e.name); } catch {}
                }
            }
            return [...hidden].sort();
        } catch { return []; }
    }

    async agentListFilesInDir(dir: string): Promise<Array<{name: string}>> {
        const abs = this._resolve(dir || '.');   // the same path rules as a read: a path outside the workspace is refused, `local/` is the workspace itself
        if (!this._sidecarRoot) return _walkFiles(abs, { skipNoise: false });
        const base = abs === this._sidecarRoot || abs.startsWith(this._sidecarRoot + '/') ? this._sidecarRoot : this._root;
        const norm = abs.slice(base.length).replace(/^\/+|\/+$/g, '');
        // A directory that is a sidecar prefix, or inside one, is the sidecar's own.
        if (this._sidecarPrefixes.some(p => `${norm}/`.startsWith(p))) return _walkFiles(join(this._sidecarRoot, norm), { skipNoise: false });
        // Elsewhere: the project's files, with the sidecar's files in place of anything it shadows.
        const project = await _walkFiles(join(this._root, norm), { skipNoise: false });
        const full = (name: string) => norm ? `${norm}/${name}` : name;
        const side = (await this._sidecarFiles(false)).filter(f => !norm || f.name.startsWith(`${norm}/`)).map(f => ({ name: norm ? f.name.slice(norm.length + 1) : f.name }));
        return [...project.filter(f => !this._sidecarPrefixes.some(p => full(f.name).startsWith(p))), ...side];
    }

    /** The file's bytes as they are on disk (binary-safe: no text decoding). */
    async agentReadFileBytes(path: any): Promise<Uint8Array> {
        const abs = this._resolve(path);
        try { return new Uint8Array(await readFile(abs)); }
        catch (e) { throw new Error(readFailureMessage(e, path)); }
    }

    async agentReadFile(path: any) {
        const abs = this._resolve(path);
        if (_OFFICE_RE.test(abs)) {
            const text = await new Promise<string>((res) => {
                // Reading a document must not run the workspace's code or hand it the credentials: -I ignores the working directory and PYTHON* variables
                // (a workspace zipfile.py was imported and ran with the keys), a scrubbed environment keeps the keys out, a neutral cwd is the second guard (E036).
                execFile('python3', ['-I', '-c', _officeExtractPy('sys.argv[1]'), abs], { maxBuffer: 10_000_000, env: scrubEnv(process.env) as any, cwd: tmpdir(), timeout: 60_000 },   // as the Docker paths: a document that hangs the extractor reads as empty, not as a read that never ends (R121-M6)
               
                    (err, stdout) => res(err ? '' : stdout));
            });
            if (_usableOfficeText(text)) return text;
        }
        let buf: Buffer;
        try {
            buf = await readFile(abs);
        } catch (e) {
            throw new Error(readFailureMessage(e, path));
        }
        return _decodeTextOrThrow(buf, path);
    }

    async agentWriteFile(path: any, content: any, encoding: string | null = null) {
        const abs = await this._resolveForChange(path);
        await mkdir(dirname(abs), { recursive: true });
        if (encoding === 'base64') {
            await writeFile(abs, Buffer.from(content ?? '', 'base64'));
        } else {
            await writeFile(abs, content ?? '', 'utf8');
        }
    }

    async agentDeleteFile(path: any) {
        try {
            await unlink(await this._resolveForChange(path, true));
        } catch (e: any) {
            // A refusal that says why (outside the workspace, a link out of it) is kept; any other failure is the plain one.
            throw new Error(/escapes|absolute container path|symbolic link/.test(String(e?.message)) ? e.message : `Cannot delete: ${path}`);
        }
    }

    async agentFileMtime(path: string): Promise<number | null> {
        try { return (await stat(this._resolve(path))).mtimeMs; } catch { return null; }
    }
}

// DockerFsAdapter — routes read_file/write_file/list_files/delete_file into a running Docker container
// via `docker exec`. Used by Terminal-Bench so the agent's file tools operate on the task container
// instead of the FreeGent container's local workspace.
export class DockerFsAdapter implements WorkspaceAdapter {
    private _ctr: string;
    // The agent sees container paths (/app/…, as agentListFiles lists them). Stripping the "/" made
    // `docker exec cat` resolve them against the image WORKDIR: /app/x → /app/app/x (TerminalBench
    // v0.55–v0.57: 23/23, 40/41, 25/25 absolute-path read_file calls failed).
    readonly absolutePaths = true;
    constructor(ctr: string) { this._ctr = ctr; }

    async agentReadFile(path: string): Promise<string> {
        const esc = path.replace(/'/g, "'\\''");
        if (_OFFICE_RE.test(path)) {
            const text = await new Promise<string>((res) => {
                execFile('docker', ['exec', this._ctr, 'python3', '-I', '-c', _officeExtractPy(JSON.stringify(path))],
                    { maxBuffer: 10_000_000, timeout: 60_000 },
                    (err, stdout) => res(err ? '' : stdout));
            });
            if (_usableOfficeText(text)) return text;
        }
        return new Promise((resolve, reject) => {
            execFile('docker', ['exec', this._ctr, 'bash', '-c', `cat '${esc}'`],
                { maxBuffer: 10_000_000, encoding: 'buffer', timeout: 60_000 },
                (err, stdout) => {
                    if (err) {
                        const big = (err as any).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
                        const dir = /Is a directory/i.test(String((err as any).stderr ?? err.message));
                        const slow = (err as any).killed === true;   // the 60 s timeout ended docker: the file may well be there
                        reject(new Error(big || dir ? readFailureMessage({ code: big ? 'ERR_FS_FILE_TOO_LARGE' : 'EISDIR' }, path)
                                                    : slow ? `Reading ${path} in the container timed out after 60 s: try again`
                                                    : `File not found in container: ${path}`));
                        return;
                    }
                    try { resolve(_decodeTextOrThrow(stdout as unknown as Buffer, path)); } catch (e) { reject(e); }
                });
        });
    }

    async agentWriteFile(path: string, content: string, encoding: string | null = null): Promise<void> {
        const esc = path.replace(/'/g, "'\\''");
        return new Promise((resolve, reject) => {
            const child = execFile('docker', ['exec', '-i', this._ctr, 'bash', '-c',
                `mkdir -p "$(dirname '${esc}')" && tee '${esc}' > /dev/null`],
                { timeout: 60_000 }, (err) => err
                    ? reject(new Error(`write to container failed: ${err.message}`))
                    : resolve());
            // The timeout kills docker while a large write is still pending: the pipe then fails with EPIPE, and an 'error' nobody listens to ends the process.
            child.stdin?.on('error', () => {});
            if (encoding === 'base64') {
                child.stdin?.write(Buffer.from(content ?? '', 'base64'));
            } else {
                child.stdin?.write(content, 'utf8');
            }
            child.stdin?.end();
        });
    }

    // Files only, with their real size and mtime. Every entry used to carry size 0 and
    // lastModified = now, so a worker's before/after listing comparison saw every file as changed
    // by every run: a read-only scan staged and "wrote" 462 files (TerminalBench v0.66
    // sanitize-git-repo). `find -printf` is GNU; busybox images take the `stat` loop.
    async agentListFiles(): Promise<Array<{name: string, size: number, lastModified: number}>> {
        // The container's working directory first (a task that lives in /srv or /data was not
        // listed at all), then the usual places.
        const roots = `$(case "$PWD" in /|/app|/app/*|/home|/home/*|/root|/root/*|/workspace|/workspace/*|/opt|/opt/*|/proc*|/sys*|/dev*) ;; *) printf '%s' "$PWD";; esac) /app /home /root /workspace /opt`;
        const script =
            `out=$(find ${roots} \\( -name .git -o -name node_modules -o -name __pycache__ \\) -prune -o \\( -type f -o -type l \\) -printf '%s\\t%T@\\t%p\\n' 2>/dev/null | head -500); `
            + `if [ -n "$out" ]; then printf '%s\\n' "$out"; else `
            + `find ${roots} \\( -name .git -o -name node_modules -o -name __pycache__ \\) -prune -o \\( -type f -o -type l \\) -print 2>/dev/null | head -500 | while IFS= read -r f; do `
            + `m=$(stat -c '%s\t%Y' "$f" 2>/dev/null) && printf '%s\\t%s\\n' "$m" "$f"; done; fi`;
        return new Promise((resolve) => {
            execFile('docker', ['exec', this._ctr, 'bash', '-c', script], { maxBuffer: 10_000_000, timeout: 60_000 },
                (err, stdout) => {
                    // A failed docker exec is not an empty container: say so, in the same sentinel form as the truncation notice (codex R351).
                    if (err) { resolve([{ name: `[listing failed: ${String((err as any).stderr || err.message).trim().slice(0, 160)} — the container may be stopped; try execute_code bash \`ls\`]`, size: 0, lastModified: 0 }]); return; }
                    const files: Array<{name: string, size: number, lastModified: number}> = [];
                    for (const line of stdout.split('\n')) {
                        const m = line.match(/^(\d+)\t([\d.]+)\t(.+)$/);
                        if (m) files.push({ name: m[3], size: parseInt(m[1], 10), lastModified: Math.round(parseFloat(m[2]) * 1000) });
                    }
                    // The listing only covers fixed roots and caps at 500 entries — tell
                    // the agent instead of letting it assume the listing is complete.
                    if (files.length >= 500)
                        files.push({ name: '[listing truncated at 500 entries — use execute_code bash `find` or `ls` for full coverage]', size: 0, lastModified: 0 });
                    resolve(files);
                });
        });
    }

    async agentDeleteFile(path: string): Promise<void> {
        const esc = path.replace(/'/g, "'\\''");
        return new Promise((resolve, reject) => {
            // Without -f, as the local adapter: deleting a file that is not there is an error to report.
            execFile('docker', ['exec', this._ctr, 'bash', '-c', `rm '${esc}'`],
                { timeout: 60_000 }, (err) => err ? reject(new Error(`Cannot delete: ${path}${(err as any).killed ? ' (the container did not answer in 60 s)' : ''}`)) : resolve());
        });
    }

    async agentFileMtime(path: string): Promise<number | null> {
        const esc = path.replace(/'/g, "'\\''");
        return new Promise(resolve => {
            // stat -c %Y prints mtime as seconds since epoch; multiply to get ms.
            execFile('docker', ['exec', this._ctr, 'bash', '-c', `stat -c %Y '${esc}'`],
                { timeout: 60_000 }, (err, stdout) => resolve(err ? null : (parseInt(stdout.trim(), 10) * 1000) || null));
        });
    }
}
