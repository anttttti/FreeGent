import { base64ToBytes } from '../shiro/utils/bytes.js';
import { fsError as makeFsError } from '../shiro/utils/errors.js';
import { basename, dirname, extname } from '../shiro/utils/posix-path.js';
// exec-sandbox/js-fs.ts — the `fs` and `path` modules for execute_code JavaScript.
//
// The same /workspace the bash shell and Python see: the working directory is /workspace, and
// paths resolve like there — "a.txt", "./a.txt" and "/workspace/a.txt" are the same file.
// The page sends a copy of the workspace files with each run and applies `written` and
// `deleted` afterwards. Paths outside /workspace (/tmp/…) are scratch space for the run.

export const WORKSPACE = '/workspace';

const posix = {
    normalize(p: string): string {
        const abs = p.startsWith('/');
        const out: string[] = [];
        for (const seg of p.split('/')) {
            if (!seg || seg === '.') continue;
            if (seg === '..') { if (out.length && out[out.length - 1] !== '..') out.pop(); else if (!abs) out.push('..'); continue; }
            out.push(seg);
        }
        const joined = (abs ? '/' : '') + out.join('/') || (abs ? '/' : '.');
        return p.endsWith('/') && !joined.endsWith('/') ? joined + '/' : joined;   // Node keeps a trailing /
    },
    resolve(...parts: string[]): string {
        let p = '';
        for (const part of parts) p = part.startsWith('/') ? part : (p ? `${p}/${part}` : part);
        return posix.normalize(p.startsWith('/') ? p : `${WORKSPACE}/${p}`).replace(/(.)\/$/, '$1');   // no trailing /
    },
};

export const path = {
    sep: '/',
    normalize: posix.normalize,
    resolve: posix.resolve,
    join:     (...a: string[]) => posix.normalize(a.filter(Boolean).join('/')),
    dirname, basename, extname,   // Node's, without normalising first (codex R191/R192)
    isAbsolute: (p: string) => p.startsWith('/'),
    relative: (from: string, to: string) => {
        const a = posix.resolve(from).split('/').filter(Boolean), b = posix.resolve(to).split('/').filter(Boolean);
        let k = 0; while (k < a.length && a[k] === b[k]) k++;
        return [...a.slice(k).map(() => '..'), ...b.slice(k)].join('/');
    },
};

function fsError(code: string, op: string, p: string): Error {
    const what = code === 'ENOENT' ? 'no such file or directory' : code === 'EISDIR' ? 'illegal operation on a directory'
        : code === 'EEXIST' ? 'file already exists' : code === 'ENOTDIR' ? 'not a directory' : 'operation failed';
    return makeFsError(code, `${code}: ${what}, ${op} '${p}'`, op, p);
}

/** A workspace file as the page sends it: text, binary as base64, or `{ omitted: size }` for one that exists but was left out of this run's copy (`large`: over the file limit or not readable as text, so naming it does not help). */
export type WorkspaceFileData = string | { base64: string } | { omitted: number; large?: boolean };
type Content = string | Uint8Array;

const fromBase64 = base64ToBytes;

/**
 * Buffer stands in for Node's Buffer (shiro/node-compat/buffer.ts in the sandbox): reads without
 * an encoding return one, as in Node. Without it they return plain Uint8Arrays.
 */
export function createWorkspaceFs(sent: Record<string, WorkspaceFileData>, Buffer?: { from(data: any, enc?: string): Uint8Array & { toString(enc?: string): string } }) {
    // No prototype: a file named toString, constructor or __proto__ is an ordinary name, and an absent one is absent.
    const files: Record<string, Content> = Object.create(null);
    const left: Record<string, { size: number; large: boolean }> = Object.create(null);   // in the workspace, not copied into this run: listed and sized, never read
    for (const [name, v] of Object.entries(sent)) {
        if (typeof v === 'string') files[name] = v;
        else if ('omitted' in v) left[name] = { size: v.omitted, large: !!v.large };
        else files[name] = fromBase64(v.base64);
    }
    const written: Record<string, Content> = Object.create(null);
    const deleted = new Set<string>();
    const scratch = new Map<string, Content>();    // outside /workspace: this run only
    const dirs = new Set<string>();                 // made with mkdirSync

    // Absolute path → workspace-relative name, or null when outside /workspace.
    const wsName = (abs: string) => abs === WORKSPACE ? '' : abs.startsWith(WORKSPACE + '/') ? abs.slice(WORKSPACE.length + 1) : null;
    const get = (p: string) => {
        const abs = posix.resolve(p), name = wsName(abs);
        return name === null ? scratch.get(abs) : files[name];
    };
    const put = (p: string, content: Content) => {
        const abs = posix.resolve(p), name = wsName(abs);
        // As in Node: the directory must exist (mkdirSync first). Writing anyway made it appear.
        const dir = abs.slice(0, abs.lastIndexOf('/')) || '/';
        if (!isDir(dir)) throw fsError('ENOENT', 'open', p);
        if (name === null) { scratch.set(abs, content); return; }
        if (name === '') throw fsError('EISDIR', 'open', p);
        files[name] = content; written[name] = content; deleted.delete(name);
    };
    const skipped = (p: string): string | null => { const n = wsName(posix.resolve(p)); return n !== null && n in left ? n : null; };
    const notCopied = (op: string, p: string): Error => makeFsError('EIO', left[skipped(p) ?? '']?.large
        ? `EIO: '${p}' is in the workspace but cannot be given to a run (over 10 MB, or not readable as text): the browser sandbox's bash can read it (head, awk, sqlite3, duckdb); Python and JavaScript runs cannot`
        : `EIO: '${p}' is in the workspace but was not copied into this run (a run gets about 24 MB of the workspace, the files its code names first): name its path as a literal string in the code, or use bash or Python for it`, op, p);
    const keys = () => [...Object.keys(files).map(n => `${WORKSPACE}/${n}`), ...Object.keys(left).map(n => `${WORKSPACE}/${n}`), ...scratch.keys(), ...dirs];
    const isDir = (p: string) => {
        const abs = posix.resolve(p);
        return abs === WORKSPACE || abs === '/' || abs === '/tmp' || dirs.has(abs) || keys().some(k => k.startsWith(abs + '/'));
    };
    const toText = (c: any) => typeof c === 'string' ? c : ArrayBuffer.isView(c) ? new TextDecoder().decode(c) : String(c);
    const bytesOf = (c: Content) => typeof c === 'string' ? new TextEncoder().encode(c) : c;
    const size = (c: Content) => bytesOf(c).length;
    const encodingOf = (o: any): string | undefined => typeof o === 'string' ? o : o?.encoding ?? undefined;
    const isUtf8 = (e: string) => /^utf-?8$/i.test(e);
    // Written data as stored: a string in a non-UTF-8 encoding ('base64', 'hex', 'latin1' …) and
    // typed arrays become bytes, other strings stay text.
    const toContent = (c: any, enc?: string): Content =>
        typeof c === 'string' ? (enc && !isUtf8(enc) && Buffer ? new Uint8Array(Buffer.from(c, enc)) : c)
            : c instanceof Uint8Array ? c : ArrayBuffer.isView(c) ? new Uint8Array(c.buffer, c.byteOffset, c.byteLength) : toText(c);

    const stored = (p: string): Content => {
        const c = get(p);
        if (c === undefined && skipped(p) !== null) throw notCopied('open', p);
        if (c === undefined) throw fsError(isDir(p) ? 'EISDIR' : 'ENOENT', 'open', p);
        return c;
    };
    const fs = {
        // As in Node: bytes (a Buffer) without an encoding, text with one.
        readFileSync(p: string, opts?: any): any {
            const c = get(p);
            if (c === undefined && skipped(p) !== null) throw notCopied('open', p);
            if (c === undefined) throw fsError(isDir(p) ? 'EISDIR' : 'ENOENT', 'open', p);
            const enc = encodingOf(opts);
            if (!enc) return Buffer ? Buffer.from(bytesOf(c)) : bytesOf(c);
            if (isUtf8(enc)) return toText(c);
            return Buffer ? Buffer.from(bytesOf(c)).toString(enc) : toText(c);
        },
        writeFileSync(p: string, c: any, opts?: any) { put(p, toContent(c, encodingOf(opts))); },
        appendFileSync(p: string, c: any, opts?: any) {
            const was = get(p) ?? '', add = toContent(c, encodingOf(opts));
            if (typeof was === 'string' && typeof add === 'string') { put(p, was + add); return; }
            const a = bytesOf(was), b = bytesOf(add), all = new Uint8Array(a.length + b.length);
            all.set(a); all.set(b, a.length);
            put(p, all);
        },
        existsSync(p: string) { return get(p) !== undefined || skipped(p) !== null || isDir(p); },
        readdirSync(p: string = '.') {
            if (!isDir(p)) throw fsError('ENOENT', 'scandir', p);
            const pre = posix.resolve(p).replace(/\/?$/, '/');
            return [...new Set(keys().filter(k => k.startsWith(pre)).map(k => k.slice(pre.length).split('/')[0]).filter(Boolean))].sort();
        },
        statSync(p: string) {
            const c = get(p), dir = c === undefined && isDir(p), n = c === undefined ? skipped(p) : null;
            if (n !== null) return { size: left[n].size, isFile: () => true, isDirectory: () => false, mtime: new Date(), mtimeMs: Date.now() };
            if (c === undefined && !dir) throw fsError('ENOENT', 'stat', p);
            return { size: c === undefined ? 0 : size(c), isFile: () => !dir, isDirectory: () => dir, mtime: new Date(), mtimeMs: Date.now() };
        },
        // As Node: without { recursive: true } the parent must exist and the path must not (codex R211). Recursive returns the first
        // directory it made, or undefined when there was none to make.
        mkdirSync(p: string, opts?: any) {
            const abs = posix.resolve(p), recursive = !!(opts && typeof opts === 'object' && opts.recursive);
            if (get(p) !== undefined || skipped(p) !== null) throw fsError('EEXIST', 'mkdir', p);   // a file left out of the copy is still a file (explorations W004)
            if (isDir(p)) { if (recursive) return undefined; throw fsError('EEXIST', 'mkdir', p); }
            const parent = abs.slice(0, abs.lastIndexOf('/')) || '/';
            if (!recursive) { if (!isDir(parent)) throw fsError(get(parent) !== undefined || skipped(parent) !== null ? 'ENOTDIR' : 'ENOENT', 'mkdir', p); dirs.add(abs); return undefined; }   // a file as the parent is ENOTDIR (fa91204#12)
            let first = abs;
            const made: string[] = [abs];   // every directory made, so removing the leaf leaves its parents
            for (let d = parent; d && !isDir(d); d = d.slice(0, d.lastIndexOf('/')) || '/') { if (get(d) !== undefined || skipped(d) !== null) throw fsError('ENOTDIR', 'mkdir', p); first = d; made.push(d); }
            for (const d of made) dirs.add(d);
            return first;
        },
        unlinkSync(p: string) {
            const abs = posix.resolve(p), name = wsName(abs);
            if (get(p) === undefined && skipped(p) !== null) throw notCopied('unlink', p);
            if (get(p) === undefined) throw fsError('ENOENT', 'unlink', p);
            if (name === null) { scratch.delete(abs); return; }
            delete files[name]; delete written[name];
            // Only a file the run was given is a deletion: one it created and removed again never reached the workspace (codex R193).
            if (Object.prototype.hasOwnProperty.call(sent, name) && !(name in left)) deleted.add(name);   // a left-out file the run wrote and then removed was never the run's to delete
        },
        rmSync(p: string, opts?: { recursive?: boolean; force?: boolean }) {
            if (get(p) !== undefined) return fs.unlinkSync(p);
            if (skipped(p) !== null) throw notCopied('rm', p);   // not even with force: the file is there
            if (isDir(p) && opts?.recursive) {
                const pre = posix.resolve(p) + '/';
                // Nothing is removed from a folder that holds a file this run did not get: deleting around it would leave it behind in a half-emptied folder.
                const kept = Object.keys(left).find(n => `${WORKSPACE}/${n}`.startsWith(pre));
                if (kept !== undefined) throw notCopied('rm', `${WORKSPACE}/${kept}`);
                for (const k of keys()) if (k.startsWith(pre) && get(k) !== undefined) fs.unlinkSync(k);
                for (const d of [...dirs]) if (d === pre.slice(0, -1) || d.startsWith(pre)) dirs.delete(d);
                return;
            }
            if (!opts?.force) throw fsError('ENOENT', 'rm', p);
        },
        // The stored content as is: a text file stays text.
        renameSync(from: string, to: string) {
            const c = stored(from);
            if (posix.resolve(from) === posix.resolve(to)) return;
            // A target left out of this run's copy would be refused at write-back while the source's deletion still applied: the source's content was nowhere.
            if (skipped(to) !== null) throw notCopied('rename', to);
            put(to, c);   // first: when the target can't be written, the source stays
            fs.unlinkSync(from);
        },
        copyFileSync(from: string, to: string) { put(to, stored(from)); },
    };
    const promises = Object.fromEntries(Object.entries(fs).map(([k, f]) =>
        [k.replace(/Sync$/, ''), async (...a: any[]) => (f as any)(...a)]));
    return { fs: { ...fs, promises }, written, deleted };
}
