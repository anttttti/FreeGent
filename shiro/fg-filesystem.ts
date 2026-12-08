/**
 * fg-filesystem.ts — FreeGent FileSystem adapter for Shiro's Shell
 *
 * Bridges Shiro's FileSystem interface to FreeGent's workspace (IndexedDB via
 * agentReadFile / agentWriteFile / agentDeleteFile / agentListFiles).
 *
 * Mount layout:
 *   /workspace/**   → FreeGent workspace files (flat key-value, string content)
 *   /tmp/**         → in-memory (ephemeral; used by shell scripts)
 *   /home/user/**   → in-memory (shell history, dot-files)
 *   /               → virtual directory
 *
 * The Shell's CWD starts at /home/user.  Scripts that touch workspace files use
 * /workspace or switch CWD to /workspace.
 */

import { devProvider, FileSystem, globPatternToRegex } from './filesystem';
import type { StatResult } from './filesystem';
import { base64ToBytes, bytesToBase64, bytesToText, isTextBytes, textToBytes } from './utils/bytes';
import {
    agentWriteFile,
    agentDeleteFile,
    agentListFiles,
    readWorkspaceFile,
} from '../workspace';

// ── constants ────────────────────────────────────────────────────────────────

export const WORKSPACE_MOUNT = '/workspace';
/** Reads as empty, swallows writes — for commands that open it as a file (cat /dev/null, cmd < /dev/null). */

// Text records hold UTF-8 text exactly (a BOM, CRLF and lone CRs included).
const dec = new TextDecoder('utf-8', { ignoreBOM: true });

// ── helpers ───────────────────────────────────────────────────────────────────

/** A workspace record's bytes: base64 decoded, or the text as UTF-8. */
/** What stat keeps to notice a file changed: length and a 32-bit FNV-1a, not the content itself (it kept every statted file's full text for the life of the filesystem, day exploration D003). */
function _digest(s: string): string {
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
    return s.length + ':' + (h >>> 0).toString(36);
}

function _recordBytes(rec: { content?: string; encoding?: string | null }): Uint8Array {
    return rec.encoding === 'base64' ? base64ToBytes(rec.content ?? '') : textToBytes(rec.content ?? '');
}

function makeStat(type: 'file' | 'dir', size = 0, mtime = Date.now(), executable = false): StatResult {
    const mt = new Date(mtime);
    return {
        type,
        mode: type === 'dir' || executable ? 0o755 : 0o644,
        size,
        mtime: mt,
        ctime: mt,
        atime: mt,
        isFile: () => type === 'file',
        isDirectory: () => type === 'dir',
        isSymbolicLink: () => false,
    };
}

function makeError(code: string, msg: string): Error {
    const e = new Error(msg) as Error & { code: string };
    e.code = code;
    return e;
}

/**
 * Given an absolute shell path, return the FreeGent workspace-relative path,
 * or null if the path is outside /workspace.
 *
 * /workspace          → '' (workspace root)
 * /workspace/src/x.ts → 'src/x.ts'
 * /tmp/foo            → null (in-memory)
 */
function toWsPath(absPath: string): string | null {
    // `..` and `.` are resolved first: a path that climbs out of /workspace is outside it, and one that stays inside names the file it reaches.
    if (/(?:^|\/)\.\.?(?:\/|$)/.test(absPath)) {
        const parts: string[] = [];
        for (const seg of absPath.split('/')) { if (seg === '..') parts.pop(); else if (seg && seg !== '.') parts.push(seg); }
        absPath = '/' + parts.join('/');
    }
    if (absPath === WORKSPACE_MOUNT) return '';
    if (absPath.startsWith(WORKSPACE_MOUNT + '/')) {
        return absPath.slice(WORKSPACE_MOUNT.length + 1);
    }
    return null;
}

// ── FWFileSystem ──────────────────────────────────────────────────────────────

export class FWFileSystem extends FileSystem {
    /** In-memory store for paths outside /workspace (e.g. /tmp, /home/user). */
    private mem = new Map<string, Uint8Array>();
    /**
     * Directories made with mkdir, by absolute path. The workspace stores files only, so a
     * directory otherwise exists only while it has files in it; these last for the session.
     */
    private dirs = new Set<string>();

    readonly capabilities = { links:false, ownership:false, permissions:'session', timestamps:'session' } as const;
    private metadata = new Map<string,{mode:number; atime:number; mtime:number; ctime:number; source?:string|Uint8Array}>();

    private fileStat(path:string, type:'file'|'dir', size=0, source?:string|Uint8Array): StatResult {
        let meta = this.metadata.get(path);
        if (!meta) {
            const now = Date.now();
            meta = {mode:type === 'dir' || path.includes('/node_modules/.bin/') ? 0o755 : 0o644,   // modes last for the session: an installed bin stub is a command again after a reload
                     atime:now, mtime:now, ctime:now, source};
            this.metadata.set(path,meta);
        } else if (source !== undefined && source !== meta.source) {
            meta.source = source; meta.mtime = Date.now(); meta.ctime = meta.mtime;
        }
        return {...makeStat(type,size,meta.mtime), mode:meta.mode, atime:new Date(meta.atime), ctime:new Date(meta.ctime)};
    }

    private changed(path:string, mode?:number): void {
        let meta = this.metadata.get(path);
        if (!meta) { this.fileStat(path,'file'); meta = this.metadata.get(path)!; }
        meta.mtime = Date.now(); meta.ctime = meta.mtime;
        if (mode !== undefined) meta.mode = mode;
    }

    /** Skip Shiro's IDB init — FreeGent workspace is already ready. */
    override async init(): Promise<void> {
        // Ensure basic in-memory dirs exist (stat() checks will succeed)
        // No actual IDB needed.
    }

    // One listing of the workspace per run, kept current by this filesystem's own writes: stat() of a directory and readdir() used to ask the page for
    // every file name each time, and writeFile() stats its parent, so a write cost O(files in the workspace) (19 ms with none, 378 ms with 1,600).
    private _names: Set<string> | null = null;
    private _dirIdx: Set<string> | null = null;
    // Size and mtime the listing already carries (bytes, for every record this build wrote; not for a legacy one or an adapter that lists names only), so
    // stat() of a file need not read the whole record just to say how big it is.
    private _meta: Map<string, { size: number; lm: number }> | null = null;
    resetListing(): void { this._names = null; this._dirIdx = null; this._meta = null; }
    private async _listing(): Promise<{ names: Set<string>; dirs: Set<string>; meta: Map<string, { size: number; lm: number }> }> {
        if (!this._names || !this._dirIdx || !this._meta) {
            const all = await agentListFiles();
            const names = new Set<string>(), dirs = new Set<string>(), meta = new Map<string, { size: number; lm: number }>();
            for (const f of all as any[]) {
                this._addName(f.name, names, dirs);
                if (typeof f.size === 'number' && typeof f.lastModified === 'number' && !f.legacy && !f.isLocal) meta.set(f.name, { size: f.size, lm: f.lastModified });
            }
            this._names = names; this._dirIdx = dirs; this._meta = meta;
        }
        return { names: this._names, dirs: this._dirIdx, meta: this._meta };
    }
    private _addName(name: string, names: Set<string>, dirs: Set<string>): void {
        names.add(name);
        for (let k = name.indexOf('/'); k > 0; k = name.indexOf('/', k + 1)) dirs.add(name.slice(0, k));
    }

    override async stat(path: string): Promise<StatResult> {
        if (devProvider.handles(path)) { const st = devProvider.stat(path); if (st) return st; }
        const wsPath = toWsPath(path);
        if (wsPath !== null) {
            if (wsPath === '') return this.fileStat(path,'dir'); // workspace root
            // Use readWorkspaceFile directly (agentReadFile runs text extraction on binary
            // files, returning the wrong size and potentially throwing for non-doc binaries).
            const m = (await this._listing()).meta.get(wsPath);
            if (m) return this.fileStat(path,'file',m.size,`${m.size}:${m.lm}`);   // from the listing: no record read
            const rec = await readWorkspaceFile(wsPath);
            if (rec !== null && rec !== undefined) {
                return this.fileStat(path,'file',_recordBytes(rec).byteLength,_digest((rec.encoding ?? '') + ':' + (rec.content ?? '')));
            }
            // Not a file — check if it is an implicit directory (has child entries)
            const { dirs } = await this._listing();
            if (dirs.has(wsPath) || this.dirs.has(path)) {
                return this.fileStat(path,'dir');
            }
            throw makeError('ENOENT', `no such file or directory: ${path}`);
        }
        // In-memory
        if (this.mem.has(path)) {
            return this.fileStat(path,'file',this.mem.get(path)!.byteLength,this.mem.get(path));
        }
        // Virtual dirs: /, /tmp, /home, /home/user, /workspace
        if (this._isVirtualDir(path) || this.dirs.has(path)) return this.fileStat(path,'dir');
        // Check if any mem file lives under this path as a dir
        const prefix = path.endsWith('/') ? path : path + '/';
        if ([...this.mem.keys()].some(k => k.startsWith(prefix))) return this.fileStat(path,'dir');
        throw makeError('ENOENT', `no such file or directory: ${path}`);
    }

    override async lstat(path: string): Promise<StatResult> {
        return this.stat(path); // no symlinks
    }

    override async exists(path: string): Promise<boolean> {
        try { await this.stat(path); return true; } catch (error: any) {
            if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return false;
            throw error;
        }
    }

    override async readFile(path: string, encoding?: 'utf8'): Promise<Uint8Array | string> {
        if (devProvider.handles(path)) { const d = devProvider.readFile(path, encoding); if (d !== null) return encoding === 'utf8' && typeof d !== 'string' ? bytesToText(d) : d; throw makeError('EISDIR', `illegal operation on a directory: ${path}`); }
        const wsPath = toWsPath(path);
        // The record is read first and once: stat() of a file reads the whole record as well, so asking "is it a directory?" before the read
        // made every cat/grep/sed of a workspace file two round trips to the page (a 3,000-file `grep -r` took 7 s).
        const rec0 = wsPath !== null && wsPath !== '' ? await readWorkspaceFile(wsPath) : null;
        if (!rec0 && (await this.stat(path)).isDirectory()) throw makeError('EISDIR', `is a directory: ${path}`);
        if (wsPath !== null && wsPath !== '') {
            // Read the raw record so binary files (encoding='base64') return actual bytes,
            // not a text-extraction of their content.
            const rec = rec0;
            if (!rec) throw makeError('ENOENT', `no such file or directory: ${path}`);
            // As text, binary records decode with their non-UTF-8 bytes escaped (utils/bytes.ts).
            if (encoding === 'utf8') return rec.encoding === 'base64' ? bytesToText(_recordBytes(rec)) : rec.content ?? '';
            return _recordBytes(rec);
        }
        if (this.mem.has(path)) {
            const data = this.mem.get(path)!;
            return encoding === 'utf8' ? bytesToText(data) : data;
        }
        throw makeError('ENOENT', `no such file or directory: ${path}`);
    }

    override async writeFile(path: string, data: Uint8Array | string, opts?: { mode?: number }): Promise<void> {
        if (devProvider.handles(path)) return;        // /dev/null and friends swallow writes
        const parent = path.slice(0, path.lastIndexOf('/')) || '/';
        if (!(await this.stat(parent)).isDirectory()) throw makeError('ENOTDIR', `not a directory: ${parent}`);
        if (await this.exists(path) && (await this.stat(path)).isDirectory()) throw makeError('EISDIR', `is a directory: ${path}`);
        const wsPath = toWsPath(path);
        const bytes = typeof data === 'string' ? textToBytes(data) : data;
        if (wsPath !== null && wsPath !== '') {
            // UTF-8 text without NULs is stored as text; anything else (binary, Latin-1 …) as
            // base64, so the bytes come back unchanged.
            if (isTextBytes(bytes)) await agentWriteFile(wsPath, dec.decode(bytes));
            else await agentWriteFile(wsPath, bytesToBase64(bytes), 'base64');
            if (this._names && this._dirIdx) this._addName(wsPath, this._names, this._dirIdx);
            this._meta?.delete(wsPath);   // the new size and time are not known here: the next stat reads the record
            this.changed(path,opts?.mode);
            return;
        }
        this.mem.set(path, bytes);
        this.changed(path,opts?.mode);
    }

    override async appendFile(path: string, data: Uint8Array | string): Promise<void> {
        if (devProvider.handles(path)) return;        // /dev/null and friends swallow writes
        // Byte-level, for text and binary files alike.
        const existing = await this.readFile(path).catch((error: any) => {
            if (error.code === 'ENOENT') return new Uint8Array(0);
            throw error;
        }) as Uint8Array;
        const toAdd = typeof data === 'string' ? textToBytes(data) : data;
        const merged = new Uint8Array(existing.byteLength + toAdd.byteLength);
        merged.set(existing);
        merged.set(toAdd, existing.byteLength);
        await this.writeFile(path, merged);
    }

    override async mkdir(path: string, opts?: { recursive?: boolean; mode?:number; parentMode?:number }): Promise<void> {
        const dir = path.replace(/\/+$/, '') || '/';
        if (await this.exists(dir)) {
            if (opts?.recursive && (await this.stat(dir)).isDirectory()) return;
            throw makeError('EEXIST', `file exists: ${dir}`);
        }
        const parent = dir.slice(0, dir.lastIndexOf('/')) || '/';
        if (opts?.recursive) await this.mkdir(parent, {...opts,mode:opts.parentMode ?? opts.mode});
        if (!(await this.stat(parent)).isDirectory()) throw makeError('ENOTDIR', `not a directory: ${parent}`);
        this.dirs.add(dir);
        this.fileStat(dir, 'dir');
        if (opts?.mode !== undefined) this.metadata.get(dir)!.mode = opts.mode;
    }

    override async readdir(path: string): Promise<string[]> {
        if (path === '/dev') return devProvider.readdir(path) ?? [];
        if (!(await this.stat(path)).isDirectory()) throw makeError('ENOTDIR', `not a directory: ${path}`);
        const children = new Set<string>();
        const wsPath = toWsPath(path);

        if (wsPath !== null) {
            // Enumerate workspace files under this dir
            const prefix = wsPath ? wsPath + '/' : '';
            const all = await agentListFiles();
            for (const f of all) {
                if (!f.name.startsWith(prefix)) continue;
                const rest = f.name.slice(prefix.length);
                const seg = rest.split('/')[0];
                if (seg) children.add(seg);
            }
        } else {
            // Enumerate in-memory files under this dir
            const prefix = path.endsWith('/') ? path : path + '/';
            for (const k of this.mem.keys()) {
                if (!k.startsWith(prefix)) continue;
                const rest = k.slice(prefix.length);
                const seg = rest.split('/')[0];
                if (seg) children.add(seg);
            }
            // Add well-known virtual subdirs
            if (path === '/') {
                children.add('tmp');
                children.add('home');
                children.add('workspace');
            } else if (path === '/home') {
                children.add('user');
            }
        }
        const dirPrefix = path.endsWith('/') ? path : path + '/';
        for (const d of this.dirs) {
            if (!d.startsWith(dirPrefix)) continue;
            const seg = d.slice(dirPrefix.length).split('/')[0];
            if (seg) children.add(seg);
        }
        return [...children].sort();
    }

    // A listing taken while the operation ran (its own stat of the target) predates the removal: it is dropped again when the operation ends, or the rest of the run sees what is gone.
    override async unlink(path: string): Promise<void> {
        try { await this._unlinkImpl(path); } finally { this.resetListing(); }
    }
    private async _unlinkImpl(path: string): Promise<void> {
        this.resetListing();
        if ((await this.stat(path)).isDirectory()) throw makeError('EISDIR', `is a directory: ${path}`);
        const wsPath = toWsPath(path);
        // The folder stays when its last file goes, as in bash (the workspace keeps only files,
        // so the shell remembers it like one made with mkdir).
        const parent = path.slice(0, path.lastIndexOf('/'));
        if (parent && parent !== WORKSPACE_MOUNT && parent !== '/tmp' && !this._isVirtualDir(parent)) this.dirs.add(parent);
        if (wsPath !== null && wsPath !== '') {
            await agentDeleteFile(wsPath);
            this.metadata.delete(path);
            return;
        }
        if (!this.mem.has(path)) throw makeError('ENOENT', `no such file: ${path}`);
        this.mem.delete(path);
        this.metadata.delete(path);
    }

    // A listing taken while the operation ran (its own stat of the target) predates the removal: it is dropped again when the operation ends, or the rest of the run sees what is gone.
    override async rmdir(path: string): Promise<void> {
        try { await this._rmdirImpl(path); } finally { this.resetListing(); }
    }
    private async _rmdirImpl(path: string): Promise<void> {
        this.resetListing();
        if (this._isVirtualDir(path)) throw makeError('EBUSY', `mount directory is busy: ${path}`);
        const entries = await this.readdir(path);
        if (entries.length > 0) throw makeError('ENOTEMPTY', `directory not empty: ${path}`);
        // Implicit dirs vanish when empty; ones made with mkdir are forgotten.
        this.dirs.delete(path);
        this.metadata.delete(path);
    }

    // A listing taken while the operation ran (its own stat of the target) predates the removal: it is dropped again when the operation ends, or the rest of the run sees what is gone.
    override async rm(path: string, opts?: { recursive?: boolean; mode?:number; parentMode?:number }): Promise<void> {
        try { await this._rmImpl(path, opts); } finally { this.resetListing(); }
    }
    private async _rmImpl(path: string, opts?: { recursive?: boolean; mode?:number; parentMode?:number }): Promise<void> {
        this.resetListing();
        let st: StatResult;
        st = await this.stat(path);
        if (st.isDirectory()) {
            if (!opts?.recursive) throw makeError('EISDIR', `is a directory: ${path}`);
            const entries = await this.readdir(path);
            await Promise.all(entries.map(e => this.rm(path + '/' + e, opts)));
            this.dirs.delete(path);
            this.metadata.delete(path);
        } else {
            await this.unlink(path);
        }
    }

    // A listing taken while the operation ran (its own stat of the target) predates the removal: it is dropped again when the operation ends, or the rest of the run sees what is gone.
    override async rename(oldPath: string, newPath: string): Promise<void> {
        try { await this._renameImpl(oldPath, newPath); } finally { this.resetListing(); }
    }
    private async _renameImpl(oldPath: string, newPath: string): Promise<void> {
        this.resetListing();
        const st = await this.stat(oldPath);
        if (oldPath === newPath) return;
        if (this._isVirtualDir(oldPath) || this._isVirtualDir(newPath)) throw makeError('EBUSY', 'cannot rename a mount directory');
        if (st.isDirectory() && newPath.startsWith(oldPath + '/')) throw makeError('EINVAL', 'cannot move a directory into itself');
        const parent = newPath.slice(0, newPath.lastIndexOf('/')) || '/';
        if (!(await this.stat(parent)).isDirectory()) throw makeError('ENOTDIR', `not a directory: ${parent}`);
        const dest = await this.exists(newPath) ? await this.stat(newPath) : null;
        if (dest && st.isDirectory() !== dest.isDirectory()) throw makeError(st.isDirectory() ? 'ENOTDIR' : 'EISDIR', 'incompatible rename target');
        if (dest?.isDirectory() && (await this.readdir(newPath)).length) throw makeError('ENOTEMPTY', `directory not empty: ${newPath}`);
        const moveFile = async (from: string, to: string) => {
            await this.stat(from);
            const old = {...this.metadata.get(from)!};
            await this.writeFile(to, await this.readFile(from));
            await this.stat(to);
            this.metadata.set(to, {...old, source:this.metadata.get(to)!.source, ctime:Date.now()});
            await this.unlink(from);
        };
        if (st.isDirectory()) {
            // Move every file under the directory, and the empty directories made with mkdir.
            const prefix = oldPath.replace(/\/+$/, '') + '/';
            const paths = await this._allPaths();
            const movedDirs = paths.filter(p => p === oldPath || p.startsWith(prefix)).filter(p => !this.mem.has(p));
            this.dirs.add(newPath);
            for (const p of movedDirs) {
                if (!(await this.stat(p)).isDirectory()) continue;
                const target = newPath + p.slice(oldPath.length);
                this.dirs.add(target);
                this.metadata.set(target, {...this.metadata.get(p)!, ctime:Date.now()});
            }
            // Every file is copied first, and the sources go only once all copies are written. Moving them one by one left a split tree
            // when a later write failed (quota, a refused folder write), and the retry was refused because the target was no longer empty
            // (codex R279). A failed copy removes the copies made so far, so the source is as it was.
            const moves: Array<[string, string]> = [];
            for (const p of paths) {
                if (!p.startsWith(prefix) || this.dirs.has(p)) continue;
                const s2 = await this.stat(p);
                if (!s2 || s2.isDirectory()) continue;
                moves.push([p, newPath + '/' + p.slice(prefix.length)]);
            }
            const copied: string[] = [];
            try {
                for (const [from, to] of moves) {
                    const old = {...this.metadata.get(from)!};
                    await this.writeFile(to, await this.readFile(from));
                    copied.push(to);   // listed at once: a failing stat below still rolls this copy back
                    await this.stat(to);
                    this.metadata.set(to, {...old, source:this.metadata.get(to)!.source, ctime:Date.now()});
                }
            } catch (e) {
                for (const to of copied) { try { await this.unlink(to); } catch { /* best effort */ } }
                for (const d of [...this.dirs]) if ((d === newPath && !dest) || d.startsWith(newPath + '/')) { this.dirs.delete(d); this.metadata.delete(d); }
                throw e;
            }
            for (const [from] of moves) await this.unlink(from);
            for (const d of [...this.dirs]) {
                if (d === oldPath || d.startsWith(prefix)) { this.dirs.delete(d); this.metadata.delete(d); }
            }
            this.dirs.add(newPath);
            return;
        }
        await moveFile(oldPath, newPath);
    }

    override async chmod(path:string, mode:number): Promise<void> {
        await this.stat(path);
        const meta = this.metadata.get(path);
        if (!meta) throw makeError('ENOTSUP','device permissions are unsupported');
        meta.mode = mode & 0o7777;
        meta.ctime = Date.now();
    }

    override async utimes(path:string, atime:Date, mtime:Date): Promise<void> {
        await this.stat(path);
        const meta = this.metadata.get(path);
        if (!meta) throw makeError('ENOTSUP','device timestamps are unsupported');
        meta.atime = atime.getTime(); meta.mtime = mtime.getTime(); meta.ctime = Date.now();
    }

    /** Workspace records cannot preserve links. Fail before changing either path. */
    override async symlink(_target: string, _path: string): Promise<void> {
        throw makeError('ENOTSUP', 'workspace symbolic links are unsupported; select native execution');
    }

    override async readlink(_path: string): Promise<string> {
        throw makeError('EINVAL', 'not a symbolic link');
    }

    override async glob(
        pattern: string,
        base = '/',
        opts?: { caseInsensitive?: boolean; dotglob?: boolean },
    ): Promise<string[]> {
        const allPaths = await this._allPaths();
        const regex = globPatternToRegex(pattern, base, opts?.caseInsensitive);
        return allPaths.filter(p => regex.test(p)).sort();
    }

    // ── private helpers ──────────────────────────────────────────────────────

    private _isVirtualDir(path: string): boolean {
        return ['/', '/tmp', '/home', '/home/user', WORKSPACE_MOUNT].includes(path);
    }

    private async _allPaths(): Promise<string[]> {
        const { names } = await this._listing();   // the run's one listing (every glob asked the page for the whole workspace)
        const wsPaths = [...names].map(n => WORKSPACE_MOUNT + '/' + n);
        const memPaths = [...this.mem.keys()];
        // Add canonical dirs
        const dirs = ['/', '/tmp', '/home', '/home/user', WORKSPACE_MOUNT];
        // Directories implied by file paths (the workspace stores files only).
        const implied: string[] = [];
        for (const f of [...wsPaths, ...memPaths]) {
            for (let k = f.indexOf('/', 1); k > 0; k = f.indexOf('/', k + 1)) implied.push(f.slice(0, k));
        }
        return [...new Set([...dirs, ...implied, ...wsPaths, ...memPaths, ...this.dirs])];
    }
}
