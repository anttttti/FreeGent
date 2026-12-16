// workspace.js — FreeGent file workspace
// IndexedDB storage + optional File System Access API

import { restoreRoleForChat, clearMainAgentRole } from './workers.js';
import { sessionLoadHistoryStrict, sessionSaveHistory, sessionHas, sessionDeleteChat, sessionSyncChatList } from './session-store.js';
import { normalizeWorkspacePath } from './path-norm.js';
import { BROWSER_FOLDER_SKIP_DIRS, SKIP_DIRS } from './skip-dirs.js';
import { escapeHtml } from './html-escape.js';
import { extOf, isBinaryExt, isDocExt, mimeOfName, previewKindOfName } from './mime.js';
import { pptxSlides, odfText, docxText, fixXlsxCharRefs } from './office-text.js';
import { decodeTextBytes } from './text-decode.js';
import { bytesToBase64, base64ToBytes } from './shiro/utils/bytes.js';
import { gunzipSync } from './inflate.js';
import { taskTitleKey, isTaskPath, isTaskFile } from './task-status.js';
import { clearChatHistory } from './chat-history.js';
import { tryMerge } from './diff-utils.js';
import { saveBinding, projectKey } from './git-project.js';
import { CloudSyncClient, sha256Hex, cloudSlug, pool, type CloudFile, type CloudManifest } from './cloud-sync.js';
import { DEFAULT_CF_WORKER, getDevKey } from './proxy.js';
import { getPrivacyLevel } from './privacy.js';
import { KEYS } from './storage-keys.js';
import { hashContent, planSync, keepBothName, nextBase, changedSinceImport, type SyncAction, type SyncItem } from './local-sync.js';
import { PYODIDE_CDN } from './pyodide-version.js';
import { bumpWorkspaceEpoch, workspaceEpoch } from './exec-limits.js';
import { readTextCapped } from './read-capped.js';
import { isCredentialPath } from './secret-egress.js';
export interface WorkspaceAdapter {
    agentListFiles(): Promise<Array<{name: string; size?: number; lastModified?: number}>>;
    /** List only files inside a specific subdirectory (relative to workspace root). Paths returned are relative to that subdir. Fast path — no stat calls. */
    agentListFilesInDir?(dir: string): Promise<Array<{name: string}>>;
    /** Top-level directories that exist but are left out of listings (build output, caches, dependencies). */
    agentHiddenDirs?(): Promise<string[]>;
    /** Whether a directory exists, empty or not (a file listing cannot tell an empty directory from an absent one). */
    agentDirExists?(path: string): Promise<boolean>;
    agentReadFile(path: string, encoding?: string): Promise<string>;
    agentWriteFile(path: string, content: string, encoding?: string): Promise<void>;
    agentDeleteFile(path: string): Promise<void>;
    /** Returns the file's last-modified timestamp (ms since epoch), or null if not found. */
    agentFileMtime?(path: string): Promise<number | null>;
    /** Paths are absolute filesystem paths (a Docker task container), not workspace-relative: the
     *  file tools must not strip their leading "/". */
    absolutePaths?: boolean;
}

let _wa: WorkspaceAdapter | null = null; // injected adapter (Node.js/headless only; null → IndexedDB/FSA)

const DB_NAME    = 'FreeGentDB';
const DB_VERSION = 6;   // 6: the 'meta' index on files (size, lastModified), so a listing need not read every file's content
const STORE      = 'files';
const HDL_STORE  = 'handles';
const CKPT_STORE = 'checkpoints';
const PROJ_STORE = 'projects';
const SYNC_STORE = 'syncbase';   // texts the last sync/export/import agreed on (the base of a three-way merge) and the last sync's undo copy

const _extOf = extOf;
const _isBinaryExt = isBinaryExt;
const _isDocExt = isDocExt;
const _mimeOf = mimeOfName;
const _uint8ToBase64 = bytesToBase64;
const _base64ToUint8 = base64ToBytes;

let db: IDBDatabase | null              = null;
let fsaHandle: FileSystemDirectoryHandle | null       = null; // File System Access directory handle
let pendingFsaHandle: FileSystemDirectoryHandle | null = null; // stored handle awaiting user permission gesture


let fsaSyncTimer: ReturnType<typeof setInterval> | null = null;
let fsaSyncMtimes: Map<string, number> = new Map(); // relative path → lastModified timestamp
let fsaSyncSizes: Map<string, number> = new Map();  // relative path → size in bytes (filled by getFsaMtime)

let _fsaSyncGen = 0;   // each start and each stop takes a new number: a start that was overtaken while it enumerated must not install a timer (codex R352)
async function startFsaSync() {
    stopFsaSync();
    const gen = _fsaSyncGen;
    // Seed initial mtimes so first poll doesn't flag everything as changed
    const names = await listFsaFiles();
    if (gen !== _fsaSyncGen) return;
    await Promise.all(names.map(async name => {
        if (name.endsWith('/')) { fsaSyncMtimes.set(name, 0); return; }
        try { const m = await getFsaMtime(name); if (gen === _fsaSyncGen) fsaSyncMtimes.set(name, m); } catch {}
    }));
    if (gen !== _fsaSyncGen) return;
    fsaSyncTimer = setInterval(pollFsaChanges, 1500);
    renderFileList();   // sizes and timestamps are known now
}

function stopFsaSync() {
    _fsaSyncGen++;
    if (fsaSyncTimer) { clearInterval(fsaSyncTimer); fsaSyncTimer = null; }
    fsaSyncMtimes = new Map();
    fsaSyncSizes = new Map();
}

async function getFsaMtime(name) {
    const { dir, filename } = await fsaNavigate(name);
    const fh   = await dir.getFileHandle(filename);
    const file = await fh.getFile();
    fsaSyncSizes.set(name, file.size);
    return file.lastModified;
}

// Instructions, roles, skills and rules are read from both roots: attaching, reconnecting or closing a folder changes what they are, and the poller only sees edits made later (review of 08bc946).
function _reloadAllSetup(): void { const w = window as any; try { w.loadAgentsContext?.(); w.loadRoles?.(); w.loadSkills?.(); } catch {} }
// One poll at a time: a listing of a large folder can outlast the 1.5 s interval, and the polls that piled up each read, compared and wrote the same baseline.
let _fsaPollBusy = false;
async function pollFsaChanges() {
    if (_fsaPollBusy) return;
    _fsaPollBusy = true;
    try { await _pollFsaChangesOnce(); } finally { _fsaPollBusy = false; }
}
async function _pollFsaChangesOnce() {
    if (!fsaHandle) { stopFsaSync(); return; }
    try {
        const names    = await listFsaFiles(null, '', 0, true);   // a failed listing ends the poll with the baseline as it was
        const nameSet  = new Set(names);
        const prevKeys = new Set(fsaSyncMtimes.keys());

        let listChanged  = false;
        const changed: Array<{ name: string; mtime: number }> = [];   // acknowledged (fsaSyncMtimes) only once their content was read
        // A setup file created or deleted outside FreeGent changes the setup too, not only one whose timestamp changed (review of 08bc946).
        let skillFileChanged = false, roleFileChanged = false, agentsFileChanged = false;
        const markSetup = (name: string) => {
            if (name.startsWith('skills/') || name.startsWith('rules/')) skillFileChanged = true;
            if (name.startsWith('roles/')) roleFileChanged = true;
            if (name === 'AGENTS.md') agentsFileChanged = true;
        };

        await Promise.all(names.map(async name => {
            if (name.endsWith('/')) {
                // Directory sentinel — track by presence only, no mtime comparison
                if (!prevKeys.has(name)) { listChanged = true; fsaSyncMtimes.set(name, 0); }
                return;
            }
            try {
                const mtime = await getFsaMtime(name);
                if (!prevKeys.has(name)) { listChanged = true; fsaSyncMtimes.set(name, mtime); markSetup(name); }
                else if (mtime !== fsaSyncMtimes.get(name)) changed.push({ name, mtime });
            } catch {}
        }));

        for (const name of prevKeys)
            if (!nameSet.has(name)) { listChanged = true; fsaSyncMtimes.delete(name); markSetup(name); }

        if (!changed.length && !listChanged) return;
        if (listChanged || changed.length) await renderFileList();   // changed files: new size / timestamp

        let taskFileChanged  = false;
        await Promise.all(changed.map(async ({ name, mtime }) => {
            try {
                const content = await readFsaFile(name);
                // A bare path the workspace store mirrors was edited on disk: the store's copy is refreshed, or the next read answers with the old text and the next write puts it
                // back over the person's edit (T1). Text only; a binary or document record is left to its own readers.
                if (typeof content === 'string' && !_isDocExt(name)) {
                    try { const rec = await readWorkspaceFile(name); if (rec && rec.encoding !== 'base64' && rec.content !== content) await writeWorkspaceFile(name, content, null, undefined); } catch (e) { console.warn('[FSA] could not refresh the workspace copy of', name, e); }
                }
                fsaSyncMtimes.set(name, mtime);
                notifyLocalFileChanged?.('local/' + name, content);
                if (isTaskPath(name))  taskFileChanged  = true;
                markSetup(name);
            } catch (e) { console.warn('[FSA] could not read the changed file, will try again:', name, e); }   // not acknowledged: the next poll sees the change again
        }));

        if (taskFileChanged)  (window as any).refreshTasks?.();
        if (skillFileChanged) loadSkills?.();
        if (roleFileChanged)  loadRoles?.();
        if (agentsFileChanged) loadAgentsContext?.();
    } catch {}
}


async function initDB() {
    return new Promise<any>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
            const d = req.result;
            const files = d.objectStoreNames.contains(STORE) ? req.transaction!.objectStore(STORE) : d.createObjectStore(STORE, { keyPath: 'name' });
            if (!files.indexNames.contains('meta')) files.createIndex('meta', ['size', 'lastModified']);
            if (!d.objectStoreNames.contains(HDL_STORE))
                d.createObjectStore(HDL_STORE, { keyPath: 'id' });
            if (!d.objectStoreNames.contains(CKPT_STORE))
                d.createObjectStore(CKPT_STORE, { keyPath: 'id' });
            if (!d.objectStoreNames.contains(PROJ_STORE))
                d.createObjectStore(PROJ_STORE, { keyPath: 'id' });
            if (!d.objectStoreNames.contains(SYNC_STORE))
                d.createObjectStore(SYNC_STORE, { keyPath: 'id' });
        };
        req.onsuccess = () => {
            db = req.result;
            // iOS Safari closes IndexedDB connections of a backgrounded or memory-pressured tab. The
            // cached handle then throws InvalidStateError on every transaction until a reload, so
            // task status writes (and every file write) failed over and over. Drop it so the next
            // call reopens.
            const d = db;
            d.onclose = () => { if (db === d) db = null; };
            d.onversionchange = () => { try { d.close(); } catch {} if (db === d) db = null; };
            resolve(db);
        };
        req.onerror   = () => reject(req.error);
    });
}

let _dbOpening: Promise<any> | null = null;
// "Is there an imported local/ snapshot" is read from the records, not remembered: a flag set by one upload path and cleared by one
// delete path went stale on project import, clear and reload (opencode §16, §17). Called wherever local/ records can appear or go.
function _resyncImportedLocal(): Promise<void> {
    return new Promise<void>(res => {
        try {
            const r = db.transaction(STORE, 'readonly').objectStore(STORE).count(IDBKeyRange.bound('local/', 'local0', false, true));   // every name starting "local/"
            r.onsuccess = () => { _hasImportedLocal = (r.result as number) > 0; res(); };
            r.onerror = () => res();
        } catch { res(); }
    });
}

async function ensureDB() {
    if (db) {
        try { db.transaction(STORE, 'readonly').abort(); return; }   // cheap liveness probe
        catch { db = null; }
    }
    if (!_dbOpening) _dbOpening = initDB().then(() => _resyncImportedLocal()).finally(() => { _dbOpening = null; });
    await _dbOpening;
}

async function listWorkspaceFiles() {
    await ensureDB();
    return new Promise<any>((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror   = () => reject(req.error);
    });
}

export async function readWorkspaceFile(name) {
    await ensureDB();
    return new Promise<any>((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(name);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror   = () => reject(req.error);
    });
}

async function writeWorkspaceFile(name, content, lastModified = null, encoding = null) {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        // size in bytes: decoded for base64 records, UTF-8 for text (not the stored string length)
        const size = encoding === 'base64'
            ? Math.floor(String(content || '').replace(/[^A-Za-z0-9+/]/g, '').length * 3 / 4)
            : new TextEncoder().encode(content || '').length;
        const record: any = { name, content, lastModified: lastModified || Date.now(), size };
        if (encoding) record.encoding = encoding;
        const tx = db.transaction(STORE, 'readwrite');
        tx.objectStore(STORE).put(record);
        // Resolve on COMMIT, not when the request is queued: a quota failure surfaces as an abort
        // afterwards, and a write reported as done that never landed left task files unchanged.
        tx.oncomplete = () => { try { scheduleArtifactRefresh?.(name); } catch {} try { (window as any).refreshOpenFileTab?.(name); } catch {} try { (window as any).invalidateWorkspacePaths?.(); } catch {} if (String(name).startsWith('local/')) _hasImportedLocal = true; resolve(); };
        tx.onabort    = () => reject(tx.error ?? new Error('IndexedDB write aborted (storage full?)'));
        tx.onerror    = () => reject(tx.error ?? new Error('IndexedDB write failed'));
    });
}

// Returns only {name, size, lastModified} for each IDB file — content is never
// held in a JS reference, so earlier records are eligible for GC as the cursor advances.
async function listWorkspaceFilesMetaOnly() {
    await ensureDB();
    // Names from getAllKeys and (size, lastModified) from the 'meta' index's key cursor: neither reads a file's content. The plain cursor this replaces
    // loaded every record's whole value, so a listing cost the size of the workspace: 0.5 s per shell command at 3,000 x 20 KB, against 30 ms now.
    // Records without the fields (legacy, or written without a size) are not in the index and are read whole, as before.
    return new Promise<any>((resolve, reject) => {
        const tx = db.transaction(STORE, 'readonly');
        const st = tx.objectStore(STORE);
        const meta = new Map<string, { size: number; lastModified: any }>();
        let names: string[] = [];
        const keysReq = st.getAllKeys();
        keysReq.onsuccess = () => { names = keysReq.result as string[]; };
        const idxReq = st.index('meta').openKeyCursor();
        idxReq.onsuccess = () => {
            const c = idxReq.result;
            if (c) { meta.set(c.primaryKey as string, { size: (c.key as any)[0], lastModified: (c.key as any)[1] }); c.continue(); return; }
            const out: any[] = []; const legacy: string[] = [];
            for (const n of names) { const m = meta.get(n); if (m) out.push({ name: n, size: m.size, lastModified: m.lastModified }); else legacy.push(n); }
            if (!legacy.length) { resolve(out); return; }
            let left = legacy.length;
            const done = () => resolve(out.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0));   // as the plain cursor listed them, by name
            for (const n of legacy) {
                const g = st.get(n);
                g.onsuccess = () => { const r = g.result; if (r) out.push({ name: r.name, size: r.size ?? (r.content?.length ?? 0), lastModified: r.lastModified, legacy: true }); if (--left === 0) done(); };
                g.onerror = () => reject(g.error);
            }
        };
        idxReq.onerror = () => reject(idxReq.error);
        keysReq.onerror = () => reject(keysReq.error);
        tx.onerror = () => reject(tx.error);
    });
}

async function listWorkspaceFileNames(): Promise<string[]> {
    await ensureDB();
    return new Promise<string[]>((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).getAllKeys();
        req.onsuccess = () => resolve((req.result as string[]) || []);
        req.onerror   = () => reject(req.error);
    });
}

// Writes and deletes in ONE transaction: all of it commits or none of it does, including when the tab closes or the browser dies
// half-way (separate transactions left a mix of restored, deleted and untouched files). Used by the checkpoint restore.
async function applyWorkspaceBatch(writes: Array<{ name: string; content: string; encoding?: string | null; lastModified?: number | null }>, deletes: string[], opts: { clearAll?: boolean; checkpoints?: any[] } = {}): Promise<void> {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(opts.checkpoints ? [STORE, CKPT_STORE] : STORE, 'readwrite');
        tx.oncomplete = () => {
            for (const n of deletes) { try { scheduleArtifactRefresh?.(n); } catch {} }
            for (const w of writes) { try { scheduleArtifactRefresh?.(w.name); } catch {} try { (window as any).refreshOpenFileTab?.(w.name); } catch {} }
            try { (window as any).invalidateWorkspacePaths?.(); } catch {}
            // A batch (project merge, checkpoint restore) can change AGENTS.md, roles, skills or rules; one reload per kind (codex R397).
            const kinds = new Set<string>();
            for (const n of [...deletes, ...writes.map(w => w.name)]) { const p = n.replace(/^local\//, ''); kinds.add(p === 'AGENTS.md' ? 'a' : p.startsWith('roles/') ? 'r' : p.startsWith('skills/') || p.startsWith('rules/') ? 's' : ''); }
            if (opts.clearAll) ['a', 'r', 's'].forEach(k => kinds.add(k));
            if (kinds.has('a')) loadAgentsContext?.();
            if (kinds.has('r')) loadRoles?.();
            if (kinds.has('s')) loadSkills?.();
            if (opts.clearAll || deletes.some(n => n.startsWith('local/')) || writes.some(w => w.name.startsWith('local/'))) _resyncImportedLocal().then(() => resolve());
            else resolve();
        };
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted (storage full?)'));
        tx.onerror = () => { /* the abort that follows rejects */ };
        try {
            const store = tx.objectStore(STORE);
            const now = Date.now();
            if (opts.clearAll) store.clear();   // queued in the same transaction: the clear and the puts commit together or not at all
            for (const w of writes) {
                const size = w.encoding === 'base64'
                    ? Math.floor(String(w.content || '').replace(/[^A-Za-z0-9+/]/g, '').length * 3 / 4)
                    : new TextEncoder().encode(w.content || '').length;
                const record: any = { name: w.name, content: w.content, lastModified: w.lastModified || now, size };
                if (w.encoding) record.encoding = w.encoding;
                store.put(record);
            }
            for (const name of deletes) store.delete(name);
            if (opts.checkpoints) {
                // A chat's snapshots are a chain of deltas from its first one: the imported chain replaces the chat's own, it is never mixed into it.
                const ck = tx.objectStore(CKPT_STORE);
                for (const id of new Set(opts.checkpoints.map(r => r.chatId))) ck.delete(IDBKeyRange.bound(`${id}/`, `${id}/￿`));
                for (const r of opts.checkpoints) ck.put(r);
            }
        } catch (e) {
            try { tx.abort(); } catch {}
            reject(e);
        }
    });
}

async function deleteWorkspaceFile(name) {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        const transaction = db.transaction(STORE, 'readwrite');
        const store = transaction.objectStore(STORE);
        const req = store.delete(name);

        req.onsuccess = () => {
            transaction.oncomplete = () => { try { (window as any).invalidateWorkspacePaths?.(); } catch {} if (String(name).startsWith('local/')) _resyncImportedLocal().then(() => resolve()); else resolve(); };
            transaction.onerror = () => reject(transaction.error);
        };
        req.onerror = () => reject(req.error);
    });
}


function fsaSupported() {
    // showDirectoryPicker requires a secure context (HTTPS or localhost).
    // On HTTP LAN the promise hangs forever, so check isSecureContext first.
    return 'showDirectoryPicker' in window && window.isSecureContext;
}

async function saveFsaHandle(handle) {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(HDL_STORE, 'readwrite');
        tx.objectStore(HDL_STORE).put({ id: 'localFolder', handle });
        tx.oncomplete = () => resolve();   // committed, not just queued (T1)
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
}

async function loadFsaHandle() {
    await ensureDB();
    return new Promise<any>((resolve, reject) => {
        const req = db.transaction(HDL_STORE, 'readonly').objectStore(HDL_STORE).get('localFolder');
        req.onsuccess = () => resolve(req.result?.handle ?? null);
        req.onerror   = () => reject(req.error);
    });
}

async function clearFsaHandle() {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(HDL_STORE, 'readwrite');
        tx.objectStore(HDL_STORE).delete('localFolder');
        tx.oncomplete = () => resolve();   // committed, not just queued (T1)
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
}

// ── Checkpoint workspace snapshots ────────────────────────────────────────

// A checkpoint tells a changed file from an unchanged one by this hash. The 32-bit hash it used (`length:h`) gave the same value for
// `x = Aa;` and `x = BB;`, so an edit of that kind was never checkpointed. The first checkpoint after the change lists every file once as modified.
function _ckptHash(s) { return s == null ? '' : hashContent(s); }

async function _getCkptsForChat(chatId) {
    await ensureDB();
    return new Promise<any>((resolve, reject) => {
        // Records are keyed `${chatId}/${ckptId}`: read that key range only. A getAll() of the whole store pulled every
        // chat's file contents into memory several times per turn end, which a low-memory iPad's Safari did not survive.
        const req = db.transaction(CKPT_STORE, 'readonly').objectStore(CKPT_STORE)
            .getAll(IDBKeyRange.bound(`${chatId}/`, `${chatId}/\uffff`));
        req.onsuccess = () => resolve(
            (req.result || []).filter(r => r.chatId === chatId).sort((a, b) => a.ts - b.ts)
        );
        req.onerror = () => reject(req.error);
    });
}

// Snapshots of one chat are taken one at a time, and each sorts after the one before it. Two could overlap (the post-turn snapshot
// of one message, the opening one of the next, an Autopilot snapshot of the same chat), and each computed its delta against whatever
// was stored when it started; one whose timestamp sorted earlier but was written later replayed on a wrong base.
// The queue serializes one page; another tab of the same chat (the chat lease is not an atomic lock, codex R152) read the same stored base
// and wrote its delta against it (R309). A Web Lock per chat, shared by every tab of the origin, serializes those too, as the task-status
// move does (tools.ts, R236). Without Web Locks it works as before.
const _ckptQueue = new Map<string, Promise<unknown>>();
function _ckptLocked(chatId, ckptId): Promise<void> {
    const locks = typeof navigator !== 'undefined' ? (navigator as any).locks : null;
    return locks?.request ? locks.request(`fg-ckpt:${chatId}`, () => _saveCheckpointSnapshot(chatId, ckptId)) : _saveCheckpointSnapshot(chatId, ckptId);
}
function saveCheckpointSnapshot(chatId, ckptId): Promise<void> {
    const run = (_ckptQueue.get(chatId) ?? Promise.resolve()).catch(() => {}).then(() => _ckptLocked(chatId, ckptId));
    _ckptQueue.set(chatId, run);
    const clear = () => { if (_ckptQueue.get(chatId) === run) _ckptQueue.delete(chatId); };
    run.then(clear, clear);
    return run;
}

async function _saveCheckpointSnapshot(chatId, ckptId): Promise<void> {
    await ensureDB();

    const prev = (await _getCkptsForChat(chatId)).slice(-1)[0];
    // Sort order is the replay order: never at or before the snapshot this one is a delta against.
    const ts = Math.max(parseInt(ckptId, 10) || Date.now(), (prev?.ts ?? 0) + 1);
    // Null-prototype copies: a file called toString or constructor found a function on a plain object and read as already seen (T1).
    const prevIdbH   = Object.assign(Object.create(null), prev?.idbHashes);
    const prevLocalH = Object.assign(Object.create(null), prev?.localHashes);

    // IDB delta
    const idbFiles = await listWorkspaceFiles();
    const idbHashes = Object.create(null);
    const idbDelta  = [];
    for (const f of idbFiles) {
        const h = _ckptHash(f.content || '');
        idbHashes[f.name] = h;
        const op = prevIdbH[f.name] === undefined ? 'add' : prevIdbH[f.name] !== h ? 'modify' : null;
        // `encoding` is the record's own tag ('base64' for binary): without it a restored image came back as
        // base64 text under a .png name (uploads review 2026-10-14, 7.2). Absent for text and for older deltas.
        if (op) idbDelta.push({ name: f.name, content: f.content || '', op, ...(f.encoding ? { encoding: f.encoding } : {}) });
    }
    for (const name of Object.keys(prevIdbH)) {
        if (!idbHashes[name]) idbDelta.push({ name, content: null, op: 'delete' });
    }

    // Local (FSA) delta. A binary file is kept as base64 with its encoding, as the IDB delta does: read as text it came back as text over
    // the image (codex R317). The record names its folder, so a restore never writes into another one (R318), and lists the files it could
    // not read, so a restore does not take them for files made after the snapshot (R308).
    const localHashes = Object.create(null);
    const localDelta  = [];
    const localUnread: string[] = [];
    let localIncomplete = false;   // the folder could not be listed: this snapshot says nothing about which files exist, so a restore to it deletes none (codex R100-02)
    if (fsaHandle) {
        try {
            const names = (await listFsaFiles(null, '', 0, true)).filter(n => !n.endsWith('/'));
            await Promise.all(names.map(async name => {
                try {
                    const { content, encoding, exact } = await _readFsaRecord(name);
                    const h = _ckptHash(exact ?? content);   // the bytes when they differ from the text: a BOM added or removed changes no character
                    localHashes[name] = h;
                    const op = prevLocalH[name] === undefined ? 'add' : prevLocalH[name] !== h ? 'modify' : null;
                    if (op) localDelta.push({ name, content, op, ...(encoding ? { encoding } : {}), ...(exact ? { exact } : {}) });
                } catch { localUnread.push(name); if (prevLocalH[name] !== undefined) localHashes[name] = prevLocalH[name]; }
            }));
            for (const name of Object.keys(prevLocalH)) {
                if (!localHashes[name]) localDelta.push({ name, content: null, op: 'delete' });
            }
        } catch { localIncomplete = true; }
    }

    const record: any = { id: `${chatId}/${ckptId}`, chatId, ckptId, ts, idbDelta, localDelta, idbHashes, localHashes,
        ...(fsaHandle ? { localRoot: fsaHandle, localFolder: fsaHandle.name, localUnread, ...(localIncomplete ? { localIncomplete: true } : {}) } : {}) };
    await new Promise<void>((resolve, reject) => {
        // Done when the transaction is: a quota failure aborts it after the request succeeded, and the checkpoint was reported saved.
        const tx = db.transaction(CKPT_STORE, 'readwrite');
        const req = tx.objectStore(CKPT_STORE).put(record);
        tx.oncomplete = () => resolve();
        tx.onabort    = () => reject(tx.error ?? req.error ?? new Error('IndexedDB write aborted (storage full?)'));
        req.onerror   = () => reject(req.error);
    });
    await _foldOldCheckpoints(chatId).catch(() => {});   // the save succeeded; a failed fold only leaves more history than the cap
}

// A chat's snapshots are a chain of deltas (replay from the first), so the oldest cannot simply be deleted: its changes are folded into the next
// one, which then starts the chain. Past CKPT_MAX snapshots the oldest pairs are folded; restoring to a snapshot that was folded away is no
// longer possible (a restore point that old is not one the Rewind list can still offer). Unbounded, every message of every chat kept a record forever (ZE25e).
export const CKPT_MAX = 100;
export function foldCheckpointDeltas(a: any, b: any): any {
    const fold = (x: any[], y: any[]) => {
        const last = new Map<string, any>();
        for (const f of [...x, ...y]) last.set(f.name, f);
        // A file whose last operation is a delete has nothing before the new start to delete from: it leaves the chain.
        return [...last.values()].filter(f => f.content !== null).map(f => ({ ...f, op: 'add' }));
    };
    return { ...b, idbDelta: fold(a.idbDelta ?? [], b.idbDelta ?? []), localDelta: fold(a.localDelta ?? [], b.localDelta ?? []) };
}
async function _foldOldCheckpoints(chatId): Promise<void> {
    let ckpts = await _getCkptsForChat(chatId);
    while (ckpts.length > CKPT_MAX) {
        const folded = foldCheckpointDeltas(ckpts[0], ckpts[1]);
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(CKPT_STORE, 'readwrite');
            const st = tx.objectStore(CKPT_STORE);
            st.put(folded); st.delete(ckpts[0].id);
            tx.oncomplete = () => resolve(); tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
        });
        ckpts = [folded, ...ckpts.slice(2)];
    }
}

// Returns { localFiles: [{name, content, encoding}] (content null: delete), localFolder, localFolderMismatch, found } — IDB is restored in place; local files returned for caller to handle.
async function restoreCheckpointWorkspace(chatId, ckptId) {
    const ckpts = await _getCkptsForChat(chatId);
    const targetIdx = ckpts.findIndex(c => c.ckptId === ckptId);
    if (targetIdx < 0) return { localFiles: [], localFolder: null, localFolderMismatch: false, found: false };   // no snapshot of this point: the caller says so, it did not restore anything

    // Replay deltas from first checkpoint up to target to reconstruct state
    const idbState   = Object.create(null);
    const idbEnc     = Object.create(null);
    const localState = Object.create(null);
    const localEnc   = Object.create(null);
    for (let i = 0; i <= targetIdx; i++) {
        for (const f of ckpts[i].idbDelta) {
            if (f.content === null) { delete idbState[f.name]; delete idbEnc[f.name]; }
            else { idbState[f.name] = f.content; if (f.encoding) idbEnc[f.name] = f.encoding; else delete idbEnc[f.name]; }
        }
        for (const f of ckpts[i].localDelta) {
            if (f.content === null) { delete localState[f.name]; delete localEnc[f.name]; }
            else if (f.exact) { localState[f.name] = f.exact; localEnc[f.name] = 'base64'; }   // the bytes of a text file that does not re-encode to itself
            else { localState[f.name] = f.content; if (f.encoding) localEnc[f.name] = f.encoding; else delete localEnc[f.name]; }
        }
    }

    // One transaction: the target's files are written and the files it does not have are deleted together, or nothing changes.
    // (Before, each file was its own transaction, with a rollback for a thrown error that a crash or a closed tab never reached.)
    const current = await listWorkspaceFileNames();
    await applyWorkspaceBatch(
        Object.entries(idbState).map(([name, content]) => ({ name, content: content as string, encoding: idbEnc[name] ?? null })),
        current.filter(name => !(name in idbState)),
    );

    // The local part applies only to the folder the snapshot was taken from (R318). There, the files the folder has now and the snapshot
    // did not are deleted too (R308): as for the workspace above, except files the snapshot could not read. A snapshot from before these
    // fields names no folder: its files are written as before, and nothing is deleted.
    const target = ckpts[targetIdx];
    const localFolder: string | null = target.localFolder ?? fsaHandle?.name ?? null;
    let localFolderMismatch = false;
    const localDeletes: string[] = [];
    if (fsaHandle && target.localFolder) {
        const same = typeof target.localRoot?.isSameEntry === 'function'
            ? await target.localRoot.isSameEntry(fsaHandle).catch(() => false)
            : target.localFolder === fsaHandle.name;
        if (!same) localFolderMismatch = true;
        else if (!target.localIncomplete) {
            const unread = new Set<string>(target.localUnread ?? []);
            for (const n of await listFsaFiles().catch(() => [] as string[]))
                if (!n.endsWith('/') && !(n in localState) && !unread.has(n)) localDeletes.push(n);
        }
    }
    const localFiles = localFolderMismatch ? [] : [
        ...Object.entries(localState).map(([name, content]) => ({ name, content: content as string | null, encoding: (localEnc[name] ?? null) as string | null })),
        ...localDeletes.map(name => ({ name, content: null as string | null, encoding: null as string | null })),
    ];
    return { localFiles, localFolder, localFolderMismatch, found: true };
}

// Workspace state after replaying a chat's snapshot deltas up to index `upto` (inclusive).
function _replayCkpts(ckpts, upto) {
    const idb = Object.create(null), local = Object.create(null);
    for (let i = 0; i <= upto && i < ckpts.length; i++) {
        for (const f of ckpts[i].idbDelta)   { if (f.content === null) delete idb[f.name];   else idb[f.name]   = f.content; }
        for (const f of ckpts[i].localDelta) { if (f.content === null) delete local[f.name]; else local[f.name] = f.content; }
    }
    return { idb, local };
}

// What a chat's first and last workspace snapshots hold, for the Chats tab: the start state is the
// workspace as it was when the chat's first message was sent, the end state the one after its
// last turn. Returns null for a chat with no snapshots.
async function getChatSnapshotInfo(chatId) {
    const ckpts = await _getCkptsForChat(chatId);
    if (!ckpts.length) return null;
    const summarize = (idx) => {
        const st = _replayCkpts(ckpts, idx);
        const all = { ...st.idb, ...Object.fromEntries(Object.entries(st.local).map(([k, v]) => ['local/' + k, v])) };
        let bytes = 0;
        for (const v of Object.values(all)) bytes += (v as any)?.length || 0;
        return { ckptId: ckpts[idx].ckptId, ts: ckpts[idx].ts, files: Object.keys(all).length, bytes, all };
    };
    const first = summarize(0), last = summarize(ckpts.length - 1);
    let added = 0, modified = 0, deleted = 0;
    for (const k of Object.keys(last.all)) {
        if (!(k in first.all)) added++;
        else if (first.all[k] !== last.all[k]) modified++;
    }
    for (const k of Object.keys(first.all)) if (!(k in last.all)) deleted++;
    const strip = ({ all, ...rest }) => rest;
    return { count: ckpts.length, start: strip(first), end: strip(last), changes: { added, modified, deleted } };
}

async function getCheckpointDiff(chatId, ckptId) {
    const ckpts = await _getCkptsForChat(chatId);
    const ckpt = ckpts.find(c => c.ckptId === ckptId);
    if (!ckpt) return null;
    const targetIdx = ckpts.indexOf(ckpt);
    const prevIdb = Object.create(null), prevLocal = Object.create(null);
    for (let i = 0; i < targetIdx; i++) {
        for (const f of ckpts[i].idbDelta)   { if (f.content === null) delete prevIdb[f.name];   else prevIdb[f.name]   = f.content; }
        for (const f of ckpts[i].localDelta) { if (f.content === null) delete prevLocal[f.name]; else prevLocal[f.name] = f.content; }
    }
    const annotate = (f, prev) => f.op === 'modify' ? { ...f, oldContent: prev[f.name] ?? '' } : f;
    return {
        idbDelta:   ckpt.idbDelta.map(f   => annotate(f, prevIdb)),
        localDelta: ckpt.localDelta.map(f => annotate(f, prevLocal)),
    };
}

async function deleteCheckpointData(chatId) {
    const ckpts = await _getCkptsForChat(chatId);
    if (!ckpts.length) return;
    const tx    = db.transaction(CKPT_STORE, 'readwrite');
    const store = tx.objectStore(CKPT_STORE);
    for (const c of ckpts) store.delete(c.id);
    return new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
}

async function cleanupDanglingCheckpoints(validChatIds) {
    await ensureDB();
    const valid    = new Set(validChatIds);
    // An empty id list means the chat list was not loaded (or failed to load), not that every chat
    // was deleted: there is always at least the current chat. Never purge on it.
    if (!valid.size) return;
    // Keys only (`<chatId>/<ckptId>`): the whole-store getAll() this replaces pulled every chat's file contents into memory once per run
    // (the reason _getCkptsForChat reads one key range). A key belongs to a live chat when some prefix of it up to a "/" is a live chat id.
    const keys = await new Promise<string[]>((resolve, reject) => {
        const req = db.transaction(CKPT_STORE, 'readonly').objectStore(CKPT_STORE).getAllKeys();
        req.onsuccess = () => resolve((req.result || []) as string[]);
        req.onerror   = () => reject(req.error);
    });
    const owned = (key: string): boolean => { for (let i = key.indexOf('/'); i > 0; i = key.indexOf('/', i + 1)) if (valid.has(key.slice(0, i))) return true; return false; };
    const dangling = keys.filter(k => !owned(String(k)));
    if (!dangling.length) return;
    console.warn(`[checkpoints] Removing ${dangling.length} dangling snapshot record(s) from deleted chats`);   // housekeeping, not a failure
    const tx    = db.transaction(CKPT_STORE, 'readwrite');
    const store = tx.objectStore(CKPT_STORE);
    for (const k of dangling) store.delete(k);
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
}

async function tryRestoreLocalFolder() {
    if (!fsaSupported()) return;
    try {
        const handle = await loadFsaHandle();
        if (!handle) return;
        const perm = await handle.queryPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
            fsaHandle = handle;
            await renderFileList();
            startFsaSync();
            _reloadAllSetup();
            maybeRunInitAgent?.().catch(() => {});
            generateAndShowSuggestion?.().catch(() => {});
        } else if (perm === 'prompt') {
            pendingFsaHandle = handle;
            await renderFileList(); // shows Reconnect button
        }
        // 'denied' → leave stored, user can manually open again
    } catch (e) {
        console.warn('[FSA] restore failed:', e);
    }
}

async function reconnectLocalFolder() {
    if (!pendingFsaHandle) return;
    try {
        const perm = await pendingFsaHandle.requestPermission({ mode: 'readwrite' });
        if (perm === 'granted') {
            fsaHandle = pendingFsaHandle;
            pendingFsaHandle = null;
            await renderFileList();
            startFsaSync();
            _reloadAllSetup();
            maybeRunInitAgent?.().catch(() => {});
            generateAndShowSuggestion?.().catch(() => {});
        } else {
            pendingFsaHandle = null;
            await clearFsaHandle();
            await renderFileList();
        }
    } catch (e) {
        console.warn('[FSA] reconnect failed:', e);
    }
}

async function openLocalFolder() {
    if (!fsaSupported()) {
        // Fallback: webkitdirectory input imports files into IDB workspace as a snapshot.
        uploadFiles(true, true);
        return null;
    }
    // Await directly — the user takes as long as they need to navigate the picker.
    try {
        fsaHandle = await showDirectoryPicker({
            mode: 'readwrite',
            id: 'freegent-workspace'
        });
    } catch (e) {
        if (e.name === 'AbortError') return null;
        console.warn('[FSA]', e.name, e.message);
        uploadFiles(true, true);  // fall back on any non-abort error
        return null;
    }
    pendingFsaHandle = null;
    await saveFsaHandle(fsaHandle);
    updateFsaBadge();
    await renderFileList();
    startFsaSync();
    _reloadAllSetup();
    maybeRunInitAgent?.().catch(() => {});
    generateAndShowSuggestion?.().catch(() => {});
    return fsaHandle;
}

function closeFsaFolder() {
    stopFsaSync();
    fsaHandle = null;
    pendingFsaHandle = null;
    clearFsaHandle();
    updateFsaBadge();
    renderFileList();
    _reloadAllSetup();
}

async function updateFsaBadge() {
    const badge   = document.getElementById('fsa-badge');
    const nameEl  = document.getElementById('fsa-name');
    if (!badge) return;
    if (fsaHandle) {
        // A picked folder's path is not exposed by the browser: its name is all there is.
        if (nameEl) nameEl.textContent = fsaHandle.name || 'Local Folder';
        badge.style.display = '';
        badge.title = 'Click to close';
        badge.onclick = () => {
            closeFsaFolder();
        };
    } else {
        badge.style.display = 'none';
    }
}

// `strict`: a listing that fails throws instead of coming back short; the folder poll must not read a failed listing as an empty folder.
async function listFsaFiles(dirHandle = null, prefix = '', depth = 0, strict = false) {
    const dir = dirHandle || fsaHandle;
    if (!dir) return [];
    const files = [];
    try {
        for await (const [name, handle] of dir.entries()) {
            if (handle.kind === 'file') {
                if (name !== '.DS_Store') files.push(prefix + name);   // the OS's own file, not the person's
            } else if (handle.kind === 'directory' && depth < 12 && !BROWSER_FOLDER_SKIP_DIRS.has(name)) {
                const sub = await listFsaFiles(handle, prefix + name + '/', depth + 1, strict);
                if (sub.length) for (const f of sub) files.push(f);
                else files.push(prefix + name + '/'); // empty directory sentinel
            }
        }
    } catch (e) {
        console.error('[FSA] listFsaFiles:', e);
        if (strict) throw e;
    }
    return files;
}

async function fsaNavigate(name, create = false) {
    const parts = name.split('/');
    // A name reaches here from the file list, which a cloud manifest or an import can fill: never step out of the granted folder.
    if (parts.some(p => p === '..' || p === '.')) throw new Error(`Path '${name}' is outside the folder`);
    let dir = fsaHandle;
    for (let i = 0; i < parts.length - 1; i++)
        dir = await dir.getDirectoryHandle(parts[i], { create });
    return { dir, filename: parts[parts.length - 1] };
}

// A file that is not on the binary list: text goes in as text (UTF-16 and legacy 8-bit encodings converted, see
// text-decode.ts); bytes that are not text are kept as they are, in base64, instead of being decoded into garbage.
async function _storeUploadedText(path: string, file: File): Promise<void> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    const text = decodeTextBytes(bytes);
    if (text !== null) await writeWorkspaceFile(path, text);
    else await writeWorkspaceFile(path, _uint8ToBase64(bytes), null, 'base64');
}

/** Bytes of a picked file, or an error after `ms`: an iCloud file that is online-only is fetched on first read, which can take long or never finish. */
function _readBytesWithin(file: File, ms: number): Promise<Uint8Array> {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('not downloaded in time')), ms);
        file.arrayBuffer().then(b => { clearTimeout(t); resolve(new Uint8Array(b)); }, e => { clearTimeout(t); reject(e); });
    });
}

// The text of a base64 workspace record: a document is extracted; a plain text file (task attachments are stored as
// base64 whatever they are) is decoded from its bytes; anything else gets the extractor's message.
async function _readBase64Record(path: string, b64: string): Promise<string> {
    if (!_isDocExt(path)) {
        const text = decodeTextBytes(_base64ToUint8(b64));
        if (text !== null) return text;
    }
    return await _extractDocText(path, b64);
}

/** A local-folder file as a workspace record: text when it decodes as text, otherwise base64 with its encoding. */
async function _readFsaRecord(name: string): Promise<{ content: string; encoding: string | null; exact?: string }> {
    const { dir, filename } = await fsaNavigate(name);
    const bytes = new Uint8Array(await (await (await dir.getFileHandle(filename)).getFile()).arrayBuffer());
    const text = decodeTextBytes(bytes);
    // A Latin-1 or UTF-16 file, or bytes such as 80 81 that merely decode as windows-1252, would be written back as different UTF-8 bytes by a restore (Sol 6.2 review of fbc2c53).
    if (text !== null) {
        const back = new TextEncoder().encode(text);
        if (back.length === bytes.length && back.every((v, i) => v === bytes[i])) return { content: text, encoding: null };
        // Text that would not come back byte for byte (a BOM, Latin-1, UTF-16): the record shows the text, as every reader of a delta expects, and `exact` holds the bytes for a restore.
        return { content: text, encoding: null, exact: _uint8ToBase64(bytes) };
    }
    return { content: _uint8ToBase64(bytes), encoding: 'base64' };
}

async function readFsaFile(name, asBase64 = false) {
    if (!fsaHandle) throw new Error('No local folder is synced — "local/…" paths are unavailable. Use the plain workspace path without the "local/" prefix (e.g. "src/main.js").');
    const { dir, filename } = await fsaNavigate(name);
    const handle = await dir.getFileHandle(filename);
    const file   = await handle.getFile();
    if (asBase64) { const buf = await file.arrayBuffer(); return _uint8ToBase64(new Uint8Array(buf)); }
    return decodeTextBytes(new Uint8Array(await file.arrayBuffer())) ?? await file.text();
}

async function writeFsaFile(name, content, encoding: string | null = null) {
    if (!fsaHandle) throw new Error('No local folder is synced — "local/…" paths are unavailable. Use the plain workspace path without the "local/" prefix (e.g. "src/main.js").');
    const { dir, filename } = await fsaNavigate(name, true);
    const handle   = await dir.getFileHandle(filename, { create: true });
    const writable = await handle.createWritable();
    // A binary record holds base64 text; the bytes go to the file (writing the text put the encoding's characters there while the tool said the
    // decoded size was written: codex R31-001).
    try { await writable.write(encoding === 'base64' ? base64ToBytes(String(content ?? '')) : content); }
    catch (e) { try { await writable.abort(); } catch {} throw e; }   // an unclosed stream leaves its .crswap file and keeps the file locked
    await writable.close();
    try { scheduleArtifactRefresh?.(name); } catch {}   // an open preview of this file, or of a page that reads it, is rebuilt (codex R408)
}
function _fsaMissing(e: any): boolean { return e?.name === 'NotFoundError' || /not[ _-]?found|could not be found|no such/i.test(String(e?.message ?? '')); }
/** Does the synced folder have this file? A folder that cannot be asked (the permission lapsed) is treated as having nothing: the workspace copy is
 *  then the only one, as before. Only a file that IS there and cannot be changed is an error (opencode §12). */
async function _fsaHas(name: string): Promise<boolean> {
    if (!fsaHandle) return false;
    try { const { dir, filename } = await fsaNavigate(name); await dir.getFileHandle(filename); return true; }
    catch (e: any) { if (_fsaMissing(e) || e?.name === 'NotAllowedError' || e?.name === 'SecurityError') return false; throw e; }
}

async function deleteFsaFile(name) {
    if (!fsaHandle) throw new Error('No local folder is synced — "local/…" paths are unavailable. Use the plain workspace path without the "local/" prefix (e.g. "src/main.js").');
    const { dir, filename } = await fsaNavigate(name);
    await dir.removeEntry(filename);
    try { scheduleArtifactRefresh?.(name); } catch {}   // a page that inlined this file is rebuilt without it (codex R414)
}


export function setWorkspaceAdapter(a: WorkspaceAdapter | null) { _wa = a; }
export function workspaceUsesAbsolutePaths(): boolean { return !!_wa?.absolutePaths; }
/** The directory a workspace adapter serves (headless: the workspace on disk), or '' in the browser. */
export function workspaceRootDir(): string { return String((_wa as any)?.root ?? ''); }

// Whether a local folder is synced via the File System Access API this session —
// the system prompt branches its workspace description on this ("local/" paths
// only exist when true).
// Set to true when files are imported via uploadFiles(folder, asLocal=true).
// Allows hasLocalFolder() to return true for imported snapshots within the session.
let _hasImportedLocal = false;

export function hasLocalFolder(): boolean { return !!fsaHandle || _hasImportedLocal; }
/** A live File System Access folder is connected (an imported local/ snapshot does not count): what restoring to disk needs. */
export function hasFsaFolder(): boolean { return !!fsaHandle; }

export async function agentListFiles() {
    if (_wa) return _wa.agentListFiles();
    const wsFiles  = await listWorkspaceFilesMetaOnly();
    const fsaNames = fsaHandle ? (await listFsaFiles()).filter(n => !n.endsWith('/')) : [];
    return [
        // IDB files without local/ prefix → shown in Workspace column
        ...wsFiles.filter(f => !f.name.startsWith('local/')).map(f => ({ name: f.name, size: f.size, lastModified: f.lastModified, ...(f.legacy ? { legacy: true } : {}) })),
        // IDB files with local/ prefix (imported snapshot) → shown in Local Folder column when no FSA
        ...(!fsaHandle ? wsFiles.filter(f => f.name.startsWith('local/')).map(f => ({ name: f.name, size: f.size, lastModified: f.lastModified, isLocal: true, snapshot: true })) : []),   // snapshot: IndexedDB records, not the live folder: a run reads them from the records, with their own encoding (review of d385ad1)
        // Live-synced FSA files → shown in Local Folder column
        ...fsaNames.map(n => ({ name: 'local/' + n, isLocal: true, size: fsaSyncSizes.get(n), lastModified: fsaSyncMtimes.get(n) || undefined })),
    ];
}

/** Delete all IDB files under local/ (clears an imported snapshot). */
async function clearImportedLocalFiles() {
    const wsFiles = await listWorkspaceFilesMetaOnly();
    await Promise.all(wsFiles.filter(f => f.name.startsWith('local/')).map(f => deleteWorkspaceFile(f.name)));
    _hasImportedLocal = false;
    try { for (const k of [_LS_BASE, _LS_IMPORTED, 'fg_localsync_folder']) localStorage.removeItem(k); } catch {}
    await renderFileList();
}

// ── Imported Local Folder ↔ Workspace ────────────────────────────────────────
// Without a folder picker (Safari, Firefox) the Local Folder is a snapshot in IndexedDB under local/. Syncing it with the
// Workspace is a diff against what the two sides agreed on last time; the way back to the real folder is an export.
const _LS_BASE = 'fg_localsync_base';          // path → hash both sides had when last in agreement
const _LS_IMPORTED = 'fg_localsync_imported';  // path → hash the folder had when it was imported
function _lsGet(key: string): Record<string, string> { try { return JSON.parse(localStorage.getItem(key) || '{}') || {}; } catch { return {}; } }
function _lsSet(key: string, v: Record<string, string>): void { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} }

/** Content hashes of both sides, read one record at a time. Paths an import would skip (hidden, vendor dirs) are left out. */
async function _hashBothSides(): Promise<{ workspace: Record<string, string>; local: Record<string, string> }> {
    await ensureDB();
    const workspace: Record<string, string> = {}, local: Record<string, string> = {};
    await new Promise<void>((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).openCursor();
        req.onsuccess = () => {
            const c = req.result;
            if (!c) { resolve(); return; }
            const r = c.value, name: string = r.name;
            const isLocal = name.startsWith('local/'), path = isLocal ? name.slice(6) : name;
            const segs = path.split('/');
            if (!path.endsWith('/') && !segs.some(sg => SKIP_DIRS.has(sg) || sg.startsWith('.')))   // files already in the project: only the base set is hidden, `out/` or `vendor/` there are the person's own (review of fe38c85)
                (isLocal ? local : workspace)[path] = hashContent((r.encoding || '') + '|' + (r.content || ''));
            c.continue();
        };
        req.onerror = () => reject(req.error);
    });
    return { workspace, local };
}

// ── Base texts and undo ──────────────────────────────────────────────────────
// A three-way merge needs the text both sides started from. The sync keeps it per path, in two separate sets: 'folder' (what the Workspace and the
// imported Local Folder last agreed on) and 'project' (what the last project export or import held). The last sync's overwritten files are kept for one undo.
const _BASE_TEXT_MAX = 512 * 1024;
type _BaseNs = string;   // 'folder', 'project' or 'cloud/<project>'
async function _syncTx<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest | void): Promise<T | undefined> {
    await ensureDB();
    return new Promise<T | undefined>((resolve, reject) => {
        const tx = db.transaction(SYNC_STORE, mode);
        let req: IDBRequest | void;
        try { req = fn(tx.objectStore(SYNC_STORE)); } catch (e) { reject(e); return; }
        tx.oncomplete = () => resolve(req ? (req as IDBRequest).result : undefined);
        tx.onabort = () => reject(tx.error ?? new Error('sync store write aborted'));
    });
}
async function _saveBaseTexts(ns: _BaseNs, recs: Array<{ path: string; content: string; encoding?: string | null }>): Promise<void> {
    const texts = recs.filter(r => !r.encoding && typeof r.content === 'string' && r.content.length <= _BASE_TEXT_MAX);
    if (texts.length) await _syncTx('readwrite', st => { for (const r of texts) st.put({ id: `${ns}:${r.path}`, text: r.content }); });
}
async function _loadBaseText(ns: _BaseNs, path: string): Promise<string | null> {
    const rec: any = await _syncTx('readonly', st => st.get(`${ns}:${path}`));
    return rec && typeof rec.text === 'string' ? rec.text : null;
}
/** The base text of a path in the folder sync is only good while it is the text the recorded base hash stands for. */
async function _folderBaseText(path: string, base: Record<string, string>): Promise<string | null> {
    const t = await _loadBaseText('folder', path);
    return t !== null && base[path] !== undefined && hashContent('|' + t) === base[path] ? t : null;
}
async function _snapshotForUndo(names: string[], base: Record<string, string> | null): Promise<void> {
    const files: Array<{ name: string; rec: any }> = [];
    for (const name of names) files.push({ name, rec: (await readWorkspaceFile(name)) || null });
    await _syncTx('readwrite', st => st.put({ id: 'undo', ts: Date.now(), files, base }));
}
async function _hasUndo(): Promise<boolean> {
    try { return !!(await _syncTx<any>('readonly', st => st.get('undo'))); } catch { return false; }
}
/** Put back what the last sync or merge overwrote or removed, and the agreement it started from. */
export async function undoLastSync(): Promise<void> {
    try {
        const u: any = await _syncTx('readonly', st => st.get('undo'));
        if (!u) { alert('There is no sync to undo.'); return; }
        if (!confirm(`Undo the last sync (${u.files.length} file${u.files.length === 1 ? '' : 's'}, ${new Date(u.ts).toLocaleString()})? Changes made to these files since then are lost.`)) return;
        const writes = u.files.filter((f: any) => f.rec).map((f: any) => ({ name: f.name, content: f.rec.content, encoding: f.rec.encoding || null, lastModified: f.rec.lastModified }));
        const deletes = u.files.filter((f: any) => !f.rec).map((f: any) => f.name);
        await applyWorkspaceBatch(writes, deletes);
        if (u.base) _lsSet(_LS_BASE, u.base);
        await _syncTx('readwrite', st => st.delete('undo'));
        document.getElementById('fg-localsync-overlay')?.remove();
        await renderFileList();
    } catch (e: any) { alert(`Undo failed: ${e.message}`); }
}

/** A copy just made the two sides identical for this path: remember it, so a later edit on one side reads as that side's change rather than a conflict. */
function _noteAgreed(path: string, rec: any): void {
    const base = _lsGet(_LS_BASE);
    base[path] = hashContent((rec.encoding || '') + '|' + (rec.content || ''));
    _lsSet(_LS_BASE, base);
    _saveBaseTexts('folder', [{ path, content: rec.content, encoding: rec.encoding }]).catch(() => {});
}

/** After a folder import: drop snapshot files the folder no longer has (only those that were in sync, never a copy still waiting to be exported), and note what the folder holds.
 *  `inventory` is every path the picker listed (filtered, oversize and unreadable ones included): absence from it is the only evidence that the folder lost a file.
 *  `read` maps the paths whose bytes were actually read to the hash the folder held; an unreadable path keeps the version recorded at the last import. */
async function _afterLocalImport(read: Map<string, string>, inventory: Set<string>): Promise<void> {
    const { workspace, local } = await _hashBothSides();
    const base = _lsGet(_LS_BASE);
    const agreed: string[] = [];
    for (const p of read.keys()) if (local[p] !== undefined && local[p] === workspace[p]) { base[p] = local[p]; agreed.push(p); }   // identical files agree from the start
    _lsSet(_LS_BASE, base);
    await _recordFolderBase(agreed);
    const stale = Object.keys(local).filter(p => !inventory.has(p) && base[p] === local[p]);
    if (stale.length) { await applyWorkspaceBatch([], stale.map(p => 'local/' + p)); for (const p of stale) delete local[p]; }
    const folder = _lsGet(_LS_IMPORTED);
    for (const p of Object.keys(folder)) if (!inventory.has(p)) delete folder[p];
    for (const [p, h] of read) folder[p] = h;
    _lsSet(_LS_IMPORTED, folder);
}

/** Forget the base texts of one set ('folder', 'project', 'cloud/<project>'): they belong to a folder or project that is no longer the one being synced. */
async function _clearBaseTexts(ns: _BaseNs): Promise<void> {
    await _syncTx('readwrite', st => {
        const range = IDBKeyRange.bound(`${ns}:`, `${ns}:\uffff`);
        const cur = st.openCursor(range);
        cur.onsuccess = () => { const c = cur.result; if (c) { c.delete(); c.continue(); } };
        return cur;
    });
}

async function _recordFolderBase(paths: string[]): Promise<void> {
    const recs: Array<{ path: string; content: string; encoding?: string | null }> = [];
    for (const p of paths) { const r = await readWorkspaceFile(p); if (r && !r.encoding) recs.push({ path: p, content: r.content }); }
    await _saveBaseTexts('folder', recs);
}

type _Merge = { merged: string; conflicts: boolean };
/** Three-way merges for the paths changed on both sides, where the text they started from is known and all three are text. */
async function _computeMerges(paths: string[], readBase: (p: string) => Promise<string | null>, readA: (p: string) => Promise<any>, readB: (p: string) => Promise<any>): Promise<Record<string, _Merge>> {
    const out: Record<string, _Merge> = {};
    for (const p of paths) {
        const [b, a, c] = [await readBase(p), await readA(p), await readB(p)];
        if (b === null || !a || !c || a.encoding || c.encoding) continue;
        // A file the merge engine cannot take (any failure) is left without a merge: the dialog then offers keep-both and the sides as they are.
        try { out[p] = tryMerge(b, a.content, c.content); } catch (e) { console.warn('[sync] merge of', p, 'failed:', e); }
    }
    return out;
}

type _SyncResult = { changed: number; markers: string[] };
interface _SyncDialog {
    title: string;
    other: string;                       // what the second side is called: "Local Folder", "imported project"
    items: SyncItem[];
    merges: Record<string, _Merge>;
    note: string;
    apply: (items: SyncItem[], chosen: Map<string, SyncAction>) => Promise<_SyncResult>;
    withUndo: boolean;
    /** The project epoch when the comparison BEGAN (the awaits of the comparison can outlast a project replacement); defaults to the time the dialog opens (codex R595). */
    epoch?: number;
    /** Called when Apply is clicked: the paths whose files are no longer what the comparison was made from. They are left out of the apply. */
    staleCheck?: () => Promise<Set<string>>;
    /** Called after Apply failed, so the dialog can be rebuilt from the current state of both sides. */
    onApplyError?: () => void;
    /** Further footer buttons; clicking one closes the dialog and runs `run`. */
    extra?: Array<{ label: string; title: string; run: () => void }>;
}

async function _applyLocalSync(items: SyncItem[], chosen: Map<string, SyncAction>, merges: Record<string, _Merge>): Promise<_SyncResult> {
    const writes: Array<{ name: string; content: string; encoding?: string | null; lastModified?: number | null }> = [];
    const deletes: string[] = [];
    const markers: string[] = [];
    const names = new Set((await listWorkspaceFileNames()));
    for (const i of items) names.add(i.path);   // a copy never takes the name of another file this sync writes
    const put = (name: string, rec: any) => writes.push({ name, content: rec.content, encoding: rec.encoding || null, lastModified: rec.lastModified });
    for (const it of items) {
        let act = chosen.get(it.path) ?? it.action;
        if (!it.choices.includes(act)) act = it.action;
        if (act === 'skip') continue;
        const w = act === 'to-workspace' || act === 'delete-workspace' ? null : await readWorkspaceFile(it.path);
        const l = act === 'to-local' || act === 'delete-local' ? null : await readWorkspaceFile('local/' + it.path);
        if (act === 'to-workspace' && l) put(it.path, l);
        else if (act === 'to-local') { const rec = await readWorkspaceFile(it.path); if (rec) put('local/' + it.path, rec); }
        else if (act === 'keep-both' && w && l) {
            const copy = keepBothName(it.path, n => names.has(n)); names.add(copy);
            put(copy, l); put('local/' + it.path, w);
        }
        else if (act === 'merge' && Object.prototype.hasOwnProperty.call(merges, it.path)) {
            const m = merges[it.path];
            const rec = { content: m.merged, encoding: null, lastModified: Date.now() };
            put(it.path, rec); put('local/' + it.path, rec);
            if (m.conflicts) markers.push(it.path);
        }
        else if (act === 'delete-workspace') deletes.push(it.path);
        else if (act === 'delete-local') deletes.push('local/' + it.path);
    }
    const prevBase = _lsGet(_LS_BASE);
    if (writes.length || deletes.length) {
        await _snapshotForUndo([...new Set([...writes.map(x => x.name), ...deletes])], prevBase);
        await applyWorkspaceBatch(writes, deletes);
    }
    const now = await _hashBothSides();
    const base = nextBase(now.workspace, now.local, prevBase);
    _lsSet(_LS_BASE, base);
    await _recordFolderBase(Object.keys(base).filter(p => base[p] !== prevBase[p]));
    await renderFileList();
    return { changed: writes.length + deletes.length, markers };
}

const _SYNC_KIND_LABEL = (other: string): Record<string, string> => ({
    'new-in-local': `New in ${other}`, 'new-in-workspace': 'New in Workspace',
    'changed-in-local': `Changed in ${other}`, 'changed-in-workspace': 'Changed in Workspace',
    'conflict': 'Changed on both sides', 'removed-from-local': `Gone from ${other}`, 'removed-from-workspace': 'Gone from Workspace',
});
const _SYNC_ACTION_LABEL = (other: string): Record<string, string> => ({
    'to-workspace': `${other} → Workspace`, 'to-local': `Workspace → ${other}`, 'keep-both': 'Keep both', 'merge': 'Merge',
    'delete-workspace': 'Delete from Workspace', 'delete-local': `Delete from ${other}`, 'skip': 'Leave',
});

async function _showSyncDialog(d: _SyncDialog): Promise<void> {
    const { items, merges, other } = d;
    const kindLabel = _SYNC_KIND_LABEL(other), actLabel = _SYNC_ACTION_LABEL(other);
    document.getElementById('fg-localsync-overlay')?.remove();
    const ov = document.createElement('div');
    ov.className = 'fg-modal-overlay'; ov.id = 'fg-localsync-overlay';
    const chosen = new Map<string, SyncAction>();
    const epoch0 = d.epoch ?? workspaceEpoch();
    const MAX_ROWS = 300;
    const groups = new Map<string, SyncItem[]>();
    for (const it of items) { if (!groups.has(it.kind)) groups.set(it.kind, []); groups.get(it.kind)!.push(it); }
    const opts = (choices: SyncAction[], sel: SyncAction, path?: string) => choices.map(c =>
        `<option value="${c}"${c === sel ? ' selected' : ''}>${c === 'merge' && path && merges[path]?.conflicts ? 'Merge (with conflict markers)' : actLabel[c]}</option>`).join('');
    let body = '';
    if (!items.length) body = `<p>The ${escapeHtml(other)} and the Workspace match.</p>`;
    else for (const [kind, list] of groups) {
        body += `<div class="fg-localsync-group"><div style="display:flex;gap:8px;align-items:center;margin:10px 0 4px"><strong style="flex:1">${kindLabel[kind]} (${list.length})</strong>` +
            `<select data-group="${kind}" aria-label="${kindLabel[kind]}: all">${opts(list[0].choices, list[0].action)}</select></div>`;
        for (const it of list.slice(0, MAX_ROWS)) {
            const m = merges[it.path];
            body += `<div style="display:flex;gap:8px;align-items:center;font-size:12px"><code style="flex:1;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(it.path)}">${escapeHtml(it.path)}</code>` +
                (m ? `<button type="button" class="fg-modal-btn" data-preview="${escapeHtml(it.path)}" style="padding:1px 8px;font-size:11px">${m.conflicts ? 'Preview ⚠' : 'Preview'}</button>` : '') +
                `<select data-path="${escapeHtml(it.path)}" data-kind="${kind}" aria-label="${escapeHtml(it.path)}">${opts(it.choices, it.action, it.path)}</select></div>` +
                (m ? `<pre data-preview-for="${escapeHtml(it.path)}" hidden style="font-size:11px;max-height:160px;overflow:auto;margin:2px 0 6px;padding:6px;background:rgba(127,127,127,.12);white-space:pre-wrap"></pre>` : '');
        }
        if (list.length > MAX_ROWS) body += `<div style="font-size:12px;opacity:.7">…and ${list.length - MAX_ROWS} more, handled like the group setting.</div>`;
        body += '</div>';
    }
    const undo = d.withUndo && await _hasUndo();
    ov.innerHTML = `<div class="fg-modal"><div class="fg-modal-header"><span class="fg-modal-title">${escapeHtml(d.title)}</span></div>` +
        `<div class="fg-modal-body" style="max-height:60vh;overflow:auto">${body}<p style="font-size:12px;opacity:.7">${d.note}</p></div>` +
        `<div class="fg-modal-btns" style="flex-wrap:wrap">${undo ? '<button class="fg-modal-btn fg-modal-btn-undo" style="margin-right:auto">↩ Undo last sync</button>' : ''}${(d.extra || []).map((x, i) => `<button class="fg-modal-btn fg-modal-btn-extra" data-extra="${i}" title="${escapeHtml(x.title)}">${escapeHtml(x.label)}</button>`).join('')}<button class="fg-modal-btn fg-modal-btn-cancel">${items.length ? 'Cancel' : 'Close'}</button>${items.length ? '<button class="fg-modal-btn fg-modal-btn-ok">Apply</button>' : ''}</div></div>`;
    document.body.appendChild(ov);
    const rowSel = (g: string) => Array.from(ov.querySelectorAll<HTMLSelectElement>(`select[data-path][data-kind="${g}"]`));
    ov.querySelectorAll<HTMLSelectElement>('select[data-group]').forEach(sel => sel.onchange = () => {
        for (const r of rowSel(sel.dataset.group!)) { if (Array.from(r.options).some(o => o.value === sel.value)) r.value = sel.value; }
        for (const it of groups.get(sel.dataset.group!)!) chosen.set(it.path, sel.value as SyncAction);
    });
    ov.querySelectorAll<HTMLSelectElement>('select[data-path]').forEach(sel => sel.onchange = () => chosen.set(sel.dataset.path!, sel.value as SyncAction));
    ov.querySelectorAll<HTMLElement>('button[data-preview]').forEach(btn => btn.onclick = () => {
        const path = btn.dataset.preview!;
        const pre = Array.from(ov.querySelectorAll<HTMLElement>('pre[data-preview-for]')).find(x => x.dataset.previewFor === path)!;
        if (pre.hidden) {
            const m = merges[path];
            pre.textContent = (m.conflicts ? 'Overlapping edits: the markers show both versions (A = Workspace, B = the other side).\n\n' : '') + m.merged.slice(0, 6000) + (m.merged.length > 6000 ? '\n…' : '');
        }
        pre.hidden = !pre.hidden;
    });
    (ov.querySelector('.fg-modal-btn-cancel') as HTMLElement).onclick = () => ov.remove();
    ov.querySelectorAll<HTMLElement>('button[data-extra]').forEach(b => b.onclick = () => { ov.remove(); d.extra![Number(b.dataset.extra)].run(); });
    const undoBtn = ov.querySelector('.fg-modal-btn-undo') as HTMLElement | null;
    if (undoBtn) undoBtn.onclick = () => { undoLastSync(); };
    const ok = ov.querySelector('.fg-modal-btn-ok') as HTMLButtonElement | null;
    if (ok) ok.onclick = async () => {
        ok.disabled = true; ok.textContent = '…';
        try {
            // The comparison belongs to the project it was made in, and to the file versions it was made from.
            if (workspaceEpoch() !== epoch0) {
                ov.remove();
                alert('The project was replaced while this comparison was open, so nothing was applied. Open the comparison again.');
                return;
            }
            const stale = d.staleCheck ? await d.staleCheck() : new Set<string>();
            const res = await d.apply(stale.size ? items.filter(i => !stale.has(i.path)) : items, chosen);
            ov.remove();
            if (stale.size) {
                alert(`${stale.size} file${stale.size === 1 ? ' was' : 's were'} changed after this comparison was made and ${stale.size === 1 ? 'was' : 'were'} left as ${stale.size === 1 ? 'it is' : 'they are'}:\n\n${[...stale].slice(0, 10).join('\n')}${stale.size > 10 ? '\n…' : ''}\n\nCompare again to see them.`);
            }
            if (res.markers.length) alert(`${res.markers.length} file${res.markers.length === 1 ? '' : 's'} had overlapping edits and now contain conflict markers (<<<<<<< A is the Workspace version, >>>>>>> B the other one):\n\n${res.markers.slice(0, 10).join('\n')}${res.markers.length > 10 ? '\n…' : ''}`);
        }
        catch (e: any) {
            ok.disabled = false; ok.textContent = 'Apply'; alert(`Sync failed: ${e.message}`);
            if (d.onApplyError) { ov.remove(); d.onApplyError(); }
        }
    };
}

/** Compare the imported Local Folder with the Workspace and let the user decide per file or per group. */
export async function openLocalSyncDialog(flags: { onlyIfIncoming?: boolean } = {}): Promise<void> {
    const epoch = workspaceEpoch();
    const { workspace, local } = await _hashBothSides();
    const base = _lsGet(_LS_BASE);
    let items = planSync(workspace, local, base);
    const merges = await _computeMerges(items.filter(i => i.kind === 'conflict').map(i => i.path),
        p => _folderBaseText(p, base), p => readWorkspaceFile(p), p => readWorkspaceFile('local/' + p));
    if (Object.keys(merges).length) items = planSync(workspace, local, base, merges);
    // After an import the Workspace's own files are not news: only open when the folder brought something that differs.
    if (flags.onlyIfIncoming && !items.some(i => i.kind !== 'new-in-workspace')) return;
    await _showSyncDialog({
        title: 'Sync Local Folder with Workspace', other: 'Local Folder', items, merges, withUndo: true, epoch,
        staleCheck: async () => {
            const now = await _hashBothSides();
            return new Set(items.filter(i => now.workspace[i.path] !== workspace[i.path] || now.local[i.path] !== local[i.path]).map(i => i.path));
        },
        note: 'Files changed on both sides merge when their edits do not overlap; the preview shows the result. Nothing is deleted unless you choose it, and “Undo last sync” puts it all back. Changes to the Local Folder reach the real folder through “Export changes”.',
        apply: (its, chosen) => _applyLocalSync(its, chosen, merges),
    });
}

/** The stored project base text of a path is the common ancestor of an incoming project file only when it is the base that copy started
 *  from: the content it was exported with (`exported`, for a copy of this device's export edited elsewhere), the base its exporting device had
 *  (`base`, for a copy imported on another device, edited there and exported again), or its content now (an unchanged copy). One base per path is kept,
 *  and every export and import replaces it: merging an older copy after a newer export took the newer content as the ancestor, and a clean
 *  merge then gave the older copy over the edits made since (codex R307). Without a matching base there is no automatic merge. */
export async function projectBaseFits(baseText: string, incoming: { content?: string; base?: string; exported?: string }): Promise<boolean> {
    const h = await sha256Hex(_enc.encode(baseText));
    return h === incoming.base || h === incoming.exported || h === await sha256Hex(_enc.encode(incoming.content ?? ''));
}

/** Project import as a merge: the project's files are compared with the Workspace; files edited on both sides merge when the base that copy started from is known. Chats stay as they are. */
async function _mergeProjectFiles(data: any): Promise<void> {
    const epoch = workspaceEpoch();
    const incoming: Record<string, any> = {}, incomingHash: Record<string, string> = {};
    let hidden = 0;   // not offered, and said so in the dialog: `.editorconfig` and `.github/` went missing from a merge without a word (codex A41)
    for (const f of data.workspace || []) {
        const segs = String(f.name).split('/');
        if (String(f.name).startsWith('local/') || String(f.name).endsWith('/')) continue;
        if (segs.some((sg: string) => SKIP_DIRS.has(sg) || sg.startsWith('.'))) { hidden++; continue; }
        incoming[f.name] = f; incomingHash[f.name] = hashContent((f.encoding || '') + '|' + (f.content || ''));
    }
    const { workspace } = await _hashBothSides();
    let items = planSync(workspace, incomingHash, {}).filter(i => i.kind === 'new-in-local' || i.kind === 'conflict');
    const merges = await _computeMerges(items.filter(i => i.kind === 'conflict').map(i => i.path),
        async p => { const t = await _loadBaseText('project', p); return t !== null && await projectBaseFits(t, incoming[p]) ? t : null; },
        p => readWorkspaceFile(p), async p => incoming[p]);
    items = items.map(i => i.kind === 'new-in-local'
        ? { ...i, choices: ['to-workspace', 'skip'] as SyncAction[] }
        : (() => { const m = merges[i.path];
            const choices: SyncAction[] = m ? (m.conflicts ? ['keep-both', 'merge', 'to-workspace', 'skip'] : ['merge', 'keep-both', 'to-workspace', 'skip']) : ['keep-both', 'to-workspace', 'skip'];
            return { ...i, action: choices[0], choices }; })());
    await _showSyncDialog({
        title: `Merge project “${data.name || 'Project'}” into the Workspace`, other: 'imported project', items, merges, withUndo: true, epoch,
        staleCheck: async () => {
            const now = (await _hashBothSides()).workspace;
            return new Set(items.filter(i => now[i.path] !== workspace[i.path]).map(i => i.path));
        },
        note: 'Files only: chats and settings stay as they are. A file changed on both sides merges when the project’s previous export or import is known; otherwise both versions are kept (the project’s as “name (imported)”). Nothing is deleted, and “Undo last sync” puts it all back.' + (hidden ? ` ${hidden} file${hidden === 1 ? '' : 's'} of the project ${hidden === 1 ? 'is' : 'are'} not offered: hidden paths (starting with a dot) and dependency or build folders. Importing the project without merging restores them.` : ''),
        apply: async (its, chosen) => {
            const writes: Array<{ name: string; content: string; encoding?: string | null; lastModified?: number | null }> = [];
            const markers: string[] = [];
            const names = new Set(await listWorkspaceFileNames());
            for (const i of its) names.add(i.path);   // a copy never takes the name of another file this import writes
            const put = (name: string, f: any) => writes.push({ name, content: f.content, encoding: f.encoding || null, lastModified: f.lastModified });
            for (const it of its) {
                let act = chosen.get(it.path) ?? it.action;
                if (!it.choices.includes(act)) act = it.action;
                const f = incoming[it.path];
                if (act === 'to-workspace' && f) put(it.path, f);
                else if (act === 'keep-both' && f) { const copy = keepBothName(it.path, n => names.has(n), 'imported'); names.add(copy); put(copy, f); }
                else if (act === 'merge' && Object.prototype.hasOwnProperty.call(merges, it.path)) {
                    put(it.path, { content: merges[it.path].merged, encoding: null, lastModified: Date.now() });
                    if (merges[it.path].conflicts) markers.push(it.path);
                }
            }
            if (writes.length) {
                await _snapshotForUndo([...new Set(writes.map(x => x.name))], null);
                await applyWorkspaceBatch(writes, []);
            }
            await _saveBaseTexts('project', (data.workspace || []).map((f: any) => ({ path: f.name, content: f.content, encoding: f.encoding })));
            await renderFileList();
            return { changed: writes.length, markers };
        },
    });
}

// ── Cloud sync (Developer key): the Workspace ↔ a project on the Worker, file by file ─────────────────────────────────────────────
// Compared by SHA-256 against what the two sides agreed on last time, exactly like the folder sync; only changed files travel. Needs the
// Developer key and a Worker with an R2 bucket bound (see cf-worker/wrangler.toml). A push replaces the manifest only if nobody pushed
// since this device last looked (compare-and-swap); otherwise the sync says so and the user runs it again.
const _CLOUD_BASE = (slug: string) => `fg_cloudsync_base:${slug}`;
const _CLOUD_PULL_MAX = 200 * 1024 * 1024;
const _enc = new TextEncoder();

function _cloudWorkerUrl(): string {
    if (getPrivacyLevel() !== 'routed') return '';
    return (localStorage.getItem(KEYS.SEARCH_PROXY) || '').trim() || DEFAULT_CF_WORKER;
}
function _cloudProjectName(): string {
    return (document.getElementById('project-name-input') as HTMLInputElement | null)?.value?.trim() || localStorage.getItem('fg_project_name') || 'Project';
}
function _cloudProjectSlug(): string { return cloudSlug(_cloudProjectName()); }
function _cloudStatus(msg: string | null): void {
    let el = document.getElementById('fg-cloudsync-status');
    if (msg === null) { el?.remove(); return; }
    if (!el) {
        el = document.createElement('div'); el.id = 'fg-cloudsync-status'; el.setAttribute('role', 'status');
        el.style.cssText = 'position:fixed;left:50%;bottom:16px;transform:translateX(-50%);z-index:100000;background:#222;color:#fff;padding:8px 14px;border-radius:8px;font-size:13px;max-width:90vw';
        document.body.appendChild(el);
    }
    el.textContent = msg;
}
/** The bytes a workspace record stands for: base64 content is the file's bytes, anything else is UTF-8 text. */
function _recBytes(rec: any): Uint8Array {
    return rec.encoding === 'base64' ? base64ToBytes(rec.content || '') : _enc.encode(rec.content || '');
}
/** A downloaded file as a workspace record: text when it is valid UTF-8 (and was text), otherwise base64. */
function _bytesToRec(bytes: Uint8Array, asBase64: boolean): { content: string; encoding: string | null } {
    // ignoreBOM: a leading BOM stays in the text, so the stored file has the pulled bytes and the next sync sees no edit (Z009).
    if (!asBase64) { try { return { content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), encoding: null }; } catch {} }
    return { content: bytesToBase64(bytes), encoding: 'base64' };
}

/** SHA-256 of every project file (not local/, vendor dirs), reusing the last hash while a file's size and modified time are unchanged. */
async function _cloudHashWorkspace(slug: string): Promise<{ files: Record<string, CloudFile>; hashes: Record<string, string> }> {
    const cacheRec: any = await _syncTx('readonly', st => st.get(`hcache:${slug}`));
    const cache: Record<string, [number, number, string]> = cacheRec?.files || {};
    const names = (await listWorkspaceFileNames()).filter(n => !n.startsWith('local/') && !n.endsWith('/') && !isCredentialPath(n) && !n.split('/').some(sg => SKIP_DIRS.has(sg)));   // the base set only: a project file under out/ or vendor/ was synced and must stay in the comparison (review of fe38c85)
    const files: Record<string, CloudFile> = {}, hashes: Record<string, string> = {}, next: Record<string, [number, number, string]> = {};
    let i = 0;
    for (const name of names) {
        if (++i % 25 === 0) _cloudStatus(`Reading files… ${i}/${names.length}`);
        const rec = await readWorkspaceFile(name);
        if (!rec) continue;
        const bytes = _recBytes(rec);
        const hit = cache[name];
        const h = hit && hit[0] === rec.lastModified && hit[1] === bytes.length ? hit[2] : await sha256Hex(bytes);
        next[name] = [rec.lastModified, bytes.length, h];
        files[name] = { h, s: bytes.length, ...(rec.encoding === 'base64' ? { e: 'base64' as const } : {}), m: rec.lastModified };
        hashes[name] = h;
    }
    await _syncTx('readwrite', st => st.put({ id: `hcache:${slug}`, files: next }));
    return { files, hashes };
}

/** Compare the Workspace with the project stored on the Worker and let the user choose, per file or group, what travels which way. */
export async function openCloudSyncDialog(): Promise<void> {
    const key = getDevKey(), url = _cloudWorkerUrl();
    if (!key) { alert('Cloud sync needs the Developer key (Settings → Credentials).'); return; }
    if (!url) { alert('Cloud sync is off while the privacy level is below Default.'); return; }
    const slug = _cloudProjectSlug(), name = _cloudProjectName();
    const baseRec = (() => { try { return JSON.parse(localStorage.getItem(_CLOUD_BASE(slug)) || 'null'); } catch { return null; } })();
    // The cloud project is named by the slug, so two local projects whose names reduce to it ("Release 1.0", "Release 1-0") share it and its
    // base: syncing the second read the first one's files as deleted here (codex R324). The base says which project last synced.
    if (baseRec?.name && baseRec.name !== name && !confirm(`The cloud project “${slug}” was last synced from the project “${baseRec.name}”, not “${name}”. Syncing now would mix the two projects' files. Rename this project to give it a cloud project of its own, or press OK to sync it with “${slug}” anyway.`)) return;
    const client = new CloudSyncClient(url, key);
    const epoch = workspaceEpoch();
    try {
        _cloudStatus('Connecting…');
        const remote = await client.getManifest(slug);
        const ws = await _cloudHashWorkspace(slug);
        const remoteHashes: Record<string, string> = {};
        for (const [p, f] of Object.entries(remote.manifest.files)) remoteHashes[p] = f.h;
        const base: Record<string, string> = baseRec?.files || {};
        let items = planSync(ws.hashes, remoteHashes, base);
        const ns = `cloud/${slug}`;
        const merges = await _computeMerges(items.filter(i => i.kind === 'conflict').map(i => i.path),
            async p => { const t = await _loadBaseText(ns, p); return t !== null && base[p] !== undefined && await sha256Hex(_enc.encode(t)) === base[p] ? t : null; },
            p => readWorkspaceFile(p),
            async p => {
                const f = remote.manifest.files[p];
                if (!f || f.e === 'base64' || f.s > 2 * 1024 * 1024) return null;
                // A cloud file that cannot be fetched only means no merge for it: the dialog (and its Replace buttons) must still open.
                try { const rec = _bytesToRec(await client.getBlob(slug, f.h, 2 * 1024 * 1024), false); return rec.encoding ? null : rec; } catch { return null; }   // the preview's own cap, on the bytes that arrive
            });
        if (Object.keys(merges).length) items = planSync(ws.hashes, remoteHashes, base, merges);
        _cloudStatus(null);
        if (!items.length) {
            // A full or blocked localStorage is not "sync failed" for a project that is in sync: the base only saves the next comparison some work (night exploration D034).
            try { localStorage.setItem(_CLOUD_BASE(slug), JSON.stringify({ etag: remote.etag, files: nextBase(ws.hashes, remoteHashes, base), name })); }
            catch (e: any) { console.warn('[cloud-sync] in sync, but the base could not be saved:', e?.message ?? e); }
            alert(`“${slug}” is in sync with the cloud.`); return;
        }
        await _showSyncDialog({
            title: `Sync “${slug}” with the cloud`, other: 'Cloud', items, merges, withUndo: true, epoch,
            staleCheck: async () => {
                const now = await _cloudHashWorkspace(slug);
                return new Set(items.filter(i => now.hashes[i.path] !== ws.hashes[i.path]).map(i => i.path));
            },
            note: 'Only changed files travel. Files changed on both sides merge when their edits do not overlap (see the preview). Nothing is deleted unless you choose it, and “Undo last sync” restores the Workspace files this sync changed.',
            apply: (its, chosen) => _applyCloudSync({ client, slug, remote, ws, base, items: its, chosen, merges }),
            onApplyError: () => { openCloudSyncDialog(); },      // the cloud may have moved on: compare again, Replace options included
            extra: [
                { label: 'Replace cloud…', title: 'Make the cloud copy identical to this Workspace (uploads changes, deletes cloud-only files)', run: () => { _cloudReplace('cloud', items, { client, slug, remote, ws, base }, epoch); } },
                { label: 'Replace Workspace…', title: 'Make this Workspace identical to the cloud copy (downloads changes, deletes Workspace-only files)', run: () => { _cloudReplace('workspace', items, { client, slug, remote, ws, base }, epoch); } },
            ],
        });
    } catch (e: any) {
        _cloudStatus(null);
        alert(`Cloud sync failed: ${e?.message || e}`);
    }
}

/** One side overwrites the other completely: every difference is settled in its favour, and files only the other side has are deleted. */
function _replaceItems(items: SyncItem[], target: 'cloud' | 'workspace'): SyncItem[] {
    return items.map(it => {
        const inWorkspaceOnly = it.kind === 'new-in-workspace' || it.kind === 'removed-from-local';
        const inCloudOnly = it.kind === 'new-in-local' || it.kind === 'removed-from-workspace';
        let action: SyncAction;
        if (target === 'cloud') action = inCloudOnly ? 'delete-local' : 'to-local';          // "local" is the cloud side in cloud sync
        else action = inWorkspaceOnly ? 'delete-workspace' : 'to-workspace';
        return { ...it, action, choices: [action] };
    });
}

async function _cloudReplace(target: 'cloud' | 'workspace', items: SyncItem[], c: { client: CloudSyncClient; slug: string; remote: { etag: string | null; manifest: CloudManifest };
                                                                                    ws: { files: Record<string, CloudFile>; hashes: Record<string, string> }; base: Record<string, string> }, epoch?: number): Promise<void> {
    // The comparison was made in a project that has been cleared or replaced since: Replace would overwrite or delete in the new one (review of 7bd4d5d).
    if (epoch !== undefined && workspaceEpoch() !== epoch) { alert('The project was cleared or replaced since this comparison was made. Open the cloud sync again.'); return; }
    const its = _replaceItems(items, target);
    const put = its.filter(i => i.action === 'to-local' || i.action === 'to-workspace').length;
    const del = its.length - put;
    const msg = target === 'cloud'
        ? `Replace the cloud copy of “${c.slug}” with this Workspace?\n\nUploads ${put} file${put === 1 ? '' : 's'} and deletes ${del} file${del === 1 ? '' : 's'} that only the cloud has. The cloud’s versions cannot be restored afterwards.`
        : `Replace this Workspace with the cloud copy of “${c.slug}”?\n\nDownloads ${put} file${put === 1 ? '' : 's'} (overwriting different ones) and deletes ${del} Workspace file${del === 1 ? '' : 's'} the cloud does not have. “Undo last sync” can restore them.`;
    if (!confirm(msg)) return;
    if (epoch !== undefined && workspaceEpoch() !== epoch) { alert('The project was cleared or replaced while this was open, so nothing was changed.'); return; }
    try {
        const res = await _applyCloudSync({ ...c, items: its, chosen: new Map(), merges: {} });
        alert(target === 'cloud' ? `The cloud copy now matches this Workspace (${res.changed} change${res.changed === 1 ? '' : 's'}).` : `This Workspace now matches the cloud copy (${res.changed} change${res.changed === 1 ? '' : 's'}).`);
    } catch (e: any) {
        _cloudStatus(null);
        alert(`Cloud sync failed: ${e?.message || e}`);
        openCloudSyncDialog();       // compare again with the current state
    }
}

async function _applyCloudSync(c: { client: CloudSyncClient; slug: string; remote: { etag: string | null; manifest: CloudManifest }; ws: { files: Record<string, CloudFile>; hashes: Record<string, string> };
                                    base: Record<string, string>; items: SyncItem[]; chosen: Map<string, SyncAction>; merges: Record<string, _Merge> }): Promise<_SyncResult> {
    const { client, slug, remote, ws, base } = c;
    const files: Record<string, CloudFile> = { ...remote.manifest.files };      // the manifest as it will be after this sync
    const wsAfter: Record<string, string> = { ...ws.hashes };
    const writes: Array<{ name: string; content: string; encoding?: string | null; lastModified?: number | null }> = [];
    const deletes: string[] = [];
    const uploads = new Map<string, Uint8Array>();                               // hash → bytes still to send
    const markers: string[] = [];
    const names = new Set(await listWorkspaceFileNames());
    for (const p of Object.keys(remote.manifest.files)) names.add(p);   // a copy never takes the name of a file this sync may write (a cloud-only file "x (cloud).txt")
    let pullBytes = 0, actualBytes = 0;
    const pull = async (path: string, as: string) => {
        const f = remote.manifest.files[path];
        const tooMuch = () => new Error('Too much to download in one sync (over 200 MB): choose “Leave” for the large files and sync again.');
        pullBytes += Number.isFinite(f.s) && f.s > 0 ? f.s : 0; if (pullBytes > _CLOUD_PULL_MAX) throw tooMuch();
        // The manifest's size is only a claim (a hand-made one can say 0): the read itself stops at what is left of the cap, and the bytes are checked against the file's hash (codex R354, night exploration D027, D030).
        const bytes = await client.getBlob(slug, f.h, Math.max(0, _CLOUD_PULL_MAX - actualBytes)).catch(e => { throw e?.status === 413 ? tooMuch() : e; });
        actualBytes += bytes.byteLength; if (actualBytes > _CLOUD_PULL_MAX) throw tooMuch();
        const rec = _bytesToRec(bytes, f.e === 'base64');
        writes.push({ name: as, content: rec.content, encoding: rec.encoding, lastModified: f.m || Date.now() });
        return f;
    };
    const push = async (path: string) => {
        const rec = await readWorkspaceFile(path); if (!rec) return;
        const bytes = _recBytes(rec), h = ws.hashes[path];
        files[path] = ws.files[path];
        if (!Object.values(remote.manifest.files).some(f => f.h === h)) uploads.set(h, bytes);
    };
    let step = 0;
    for (const it of c.items) {
        let act = c.chosen.get(it.path) ?? it.action;
        if (!it.choices.includes(act)) act = it.action;
        if (act === 'skip') continue;
        _cloudStatus(`Preparing… ${++step}/${c.items.length}`);
        if (act === 'to-workspace') { const f = await pull(it.path, it.path); wsAfter[it.path] = f.h; }
        else if (act === 'to-local') await push(it.path);
        else if (act === 'keep-both') {
            const copy = keepBothName(it.path, n => names.has(n), 'cloud'); names.add(copy);
            await pull(it.path, copy);       // the cloud version is kept beside the file; the Workspace version goes up
            await push(it.path);
        } else if (act === 'merge' && c.merges[it.path]) {
            const m = c.merges[it.path], bytes = _enc.encode(m.merged), h = await sha256Hex(bytes);
            writes.push({ name: it.path, content: m.merged, encoding: null, lastModified: Date.now() });
            files[it.path] = { h, s: bytes.length, m: Date.now() }; wsAfter[it.path] = h;
            if (!Object.values(remote.manifest.files).some(f => f.h === h)) uploads.set(h, bytes);
            if (m.conflicts) markers.push(it.path);
        } else if (act === 'delete-workspace') { deletes.push(it.path); delete wsAfter[it.path]; }
        else if (act === 'delete-local') delete files[it.path];                    // "local" = the cloud side here
    }
    // Send first: if the project moved on meanwhile nothing in the Workspace has changed yet.
    const pushed = uploads.size > 0 || Object.keys(files).some(p => files[p] !== remote.manifest.files[p]) || Object.keys(remote.manifest.files).some(p => !(p in files));
    let etag = remote.etag;
    if (pushed) {
        const list = [...uploads.entries()]; let done = 0;
        await pool(list, 4, async ([h, bytes]) => {
            _cloudStatus(`Uploading… ${done}/${list.length}`);
            try { await client.putBlob(slug, h, bytes); } catch (e: any) { if (e?.status === 429 || e?.status === 500) { await new Promise(r => setTimeout(r, 1500)); await client.putBlob(slug, h, bytes); } else throw e; }
            done++;
        });
        try { etag = await client.putManifest(slug, { files }, remote.etag); }
        catch (e: any) { if (e?.status === 412) throw new Error('Someone pushed to this project while you were choosing. Nothing was changed here; run the sync again.'); throw e; }
    }
    if (writes.length || deletes.length) {
        await _snapshotForUndo([...new Set([...writes.map(x => x.name), ...deletes])], null);
        await applyWorkspaceBatch(writes, deletes);
    }
    const remoteAfter: Record<string, string> = {};
    for (const [p, f] of Object.entries(files)) remoteAfter[p] = f.h;
    const next = nextBase(wsAfter, remoteAfter, base);
    // The uploads, the manifest and the workspace writes are done by here: a failure to save the bookkeeping must not be reported as a failed sync (and the dialog reopened on
    // changes that were applied). The next sync starts from the old base and shows what it shows (night exploration D031).
    try {
        localStorage.setItem(_CLOUD_BASE(slug), JSON.stringify({ etag, files: next, name: _cloudProjectName() }));
        const recs: Array<{ path: string; content: string; encoding?: string | null }> = [];
        for (const p of Object.keys(next).filter(p => next[p] !== base[p])) { const r = await readWorkspaceFile(p); if (r && !r.encoding) recs.push({ path: p, content: r.content }); }
        await _saveBaseTexts(`cloud/${slug}`, recs);
    } catch (e: any) { console.warn('[cloud-sync] synced, but the base state could not be saved:', e?.message ?? e); }
    _cloudStatus(null);
    await renderFileList();
    return { changed: writes.length + deletes.length + uploads.size, markers };
}

/** Show the "☁ Sync" button only while a Developer key is saved. */
export function refreshCloudSyncButton(): void {
    const b = document.getElementById('fg-cloudsync-btn');
    if (b) b.style.display = getDevKey() ? '' : 'none';
}

/** Local Folder files that are new or edited since the folder was imported, as one zip: shared on devices that offer a share sheet, downloaded elsewhere. */
export async function exportLocalChanges(): Promise<void> {
    try {
        const { local } = await _hashBothSides();
        const changed = changedSinceImport(local, _lsGet(_LS_IMPORTED));
        if (!changed.length) { alert('The Local Folder has no changes since it was imported.'); return; }
        const files: { name: string; data: Uint8Array; mtime?: number }[] = [];
        for (const p of changed) files.push({ name: p, data: await agentReadFileBytes('local/' + p) });
        const { zipFiles } = await import('./workspace-zip.js');
        const zip = await zipFiles(files);
        const file = new File([zip as BlobPart], 'folder-changes.zip', { type: 'application/zip' });
        const nav: any = navigator;
        if (nav.canShare?.({ files: [file] })) {
            try { await nav.share({ files: [file], title: 'Folder changes' }); }
            catch (e: any) { if (e?.name === 'AbortError') return; throw e; }
        } else {
            const url = URL.createObjectURL(file);
            const a = Object.assign(document.createElement('a'), { href: url, download: file.name });
            document.body.appendChild(a); a.click(); document.body.removeChild(a);
            setTimeout(() => URL.revokeObjectURL(url), 10_000);
        }
        // The user now copies them into the folder: what the folder holds is these versions.
        const folder = { ..._lsGet(_LS_IMPORTED) };
        for (const p of changed) folder[p] = local[p];
        _lsSet(_LS_IMPORTED, folder);
    } catch (e: any) {
        alert(`Export failed: ${e.message}`);
    }
}

/** Fast subdirectory scan — skips stat() and walks only the given dir.
 *  Returned names are relative to `dir` (e.g. "name/SKILL.md").
 *  Falls back to filtering the full agentListFiles() result if the adapter
 *  doesn't implement the method (browser / IDB path).
 */
export async function agentListFilesInDir(dir: string): Promise<Array<{name: string}>> {
    if (_wa?.agentListFilesInDir) return _wa.agentListFilesInDir(dir);
    // Browser fallback: filter the full list (slower, but correct)
    const prefix = dir.endsWith('/') ? dir : dir + '/';
    const all = await agentListFiles();
    return all
        .filter(f => f.name.startsWith(prefix))
        .map(f => ({ name: f.name.slice(prefix.length) }));
}

/** Whether `path` is a directory of the workspace, empty or not. Adapters with real directories answer; for the rest (IndexedDB records, containers)
 *  a directory is whatever has a file under it. */
export async function agentDirExists(path: string): Promise<boolean> {
    const dir = String(path).replace(/\/+$/, '');
    if (_wa?.agentDirExists) return _wa.agentDirExists(dir);
    const prefix = dir + '/';
    try { return (await agentListFiles()).some(f => String(f?.name ?? f).startsWith(prefix)); } catch { return false; }
}

/** Top-level directories present in the workspace but omitted from listings; [] where nothing is hidden. */
export async function agentHiddenDirs(): Promise<string[]> {
    return _wa?.agentHiddenDirs ? _wa.agentHiddenDirs() : [];
}

/** Full workspace walk without stat() calls and with standard exclusions
 *  (node_modules, .git, dist, build, …).  Used by collectWorkspacePaths() for
 *  skill-trigger matching: 2–10× faster than agentListFiles() on slow/mounted
 *  filesystems because it skips one stat() syscall per file, while still
 *  excluding the large generated directories that agentListFilesInDir('') misses.
 *  Falls back to agentListFiles() on adapters that don't implement the method.
 */
export async function agentListFilesNoStat(): Promise<Array<{name: string}>> {
    if ((_wa as any)?.agentListFilesNoStat) return ((_wa as any).agentListFilesNoStat() as Promise<Array<{name: string}>>);
    // Fallback: agentListFiles() already applies exclusions; strip size/lastModified.
    return (await agentListFiles()).map(f => ({ name: f.name }));
}

// Read a file as a data URI — for image preview. FSA binary files are read via FileReader;
// IDB files may store binary content as raw base64 (encoding 'base64'), which is wrapped
// into a data URI with the extension's MIME type.
async function readFileAsDataUrl(path) {
    if (path.startsWith('local/')) {
        if (fsaHandle) {
            const { dir, filename } = await fsaNavigate(path.slice('local/'.length));
            const handle = await dir.getFileHandle(filename);
            const file   = await handle.getFile();
            return new Promise<any>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload  = () => resolve(reader.result);
                reader.onerror = () => reject(new Error('FileReader error'));
                reader.readAsDataURL(file);
            });
        }
        // Imported snapshot (no live FSA handle) — the file lives in IDB under local/.
        const rec = await readWorkspaceFile(path);
        if (rec?.encoding === 'base64') return `data:${_mimeOf(path)};base64,${rec.content}`;
        if (rec?.content?.startsWith('data:')) return rec.content;
        throw new Error('No local folder is synced — "local/…" paths are unavailable. Use the plain workspace path without the "local/" prefix (e.g. "src/main.js").');
    }
    const rec = await readWorkspaceFile(path);
    if (rec?.content?.startsWith('data:')) return rec.content;
    if (rec?.encoding === 'base64') return `data:${_mimeOf(path)};base64,${rec.content}`;
    throw new Error('File content is not a data URI');
}
// Workspace file names are relative ("src/app.js"). The browser runtimes mount the workspace at
// /workspace, so "/workspace/src/app.js", "/src/app.js" and "./src/app.js" from any caller name
// the same file — never a file literally called "/workspace/…", which listed as a "workspace"
// folder inside the workspace.
// The path is normalized as a shell would: "a//b", "a/./b", "x/../a/b" and "a/b/" are "a/b", so
// every tool stores and finds one name per file. A path that climbs out of the workspace ("../x",
// "/workspace/../etc") is refused rather than stored under a name like "../x".
export function workspaceName(path: string): string {
    const r = normalizeWorkspacePath(path);   // path-norm.ts: the one reading of a workspace path
    if (r.error) throw new Error(r.error);
    return r.path;
}

export async function agentReadFile(path) {
    if (_wa) return _wa.agentReadFile(path);
    path = workspaceName(path);
    const _fsaRead = async (name) => {
        if (_isDocExt(name)) {
            const b64 = await readFsaFile(name, true);
            return await _extractDocText(name, b64);
        }
        return await readFsaFile(name);
    };
    if (path.startsWith('local/')) {
        // With a folder synced, local/… IS the folder: a file it does not have is not found, whatever an old snapshot in the workspace holds.
        // Only a file the folder does not have is "not found"; one it has and cannot read keeps its own error, so a caller can tell absence from not knowing (Y020).
        if (fsaHandle) { try { return await _fsaRead(path.slice(6)); } catch (e: any) { throw new Error(e?.name === 'NotFoundError' || e?.name === 'TypeMismatchError' ? `File not found: ${path}` : `Could not read ${path}: ${e?.message || e?.name || e}`); } }
        try { return await _fsaRead(path.slice(6)); } catch {}
        const rec = await readWorkspaceFile(path);
        if (rec) return rec.encoding === 'base64' ? await _readBase64Record(path, rec.content) : rec.content;
        throw new Error(`File not found: ${path}`);
    }
    const rec = await readWorkspaceFile(path);
    if (rec) {
        if (rec.encoding === 'base64') return await _readBase64Record(path, rec.content);
        return rec.content;
    }
    // Only a file the folder does not have is "not found"; one it has and cannot read keeps its own error (review of de28506): a caller must be able to tell absence from not knowing.
    try { return await _fsaRead(path); } catch (e: any) { if (fsaHandle && /^(?:NotAllowedError|NotReadableError|SecurityError|AbortError)$/.test(String(e?.name))) throw new Error(`Could not read ${path}: ${e?.message || e?.name || e}`); }
    throw new Error(`File not found: ${path}`);
}

/** Raw bytes of a workspace file (binary-safe; used to attach workspace files to a chat message). */
/** A workspace record as readWorkspaceFile returns it, but with a folder synced a local/ path is read from the folder (null when the folder
 *  lacks it): the exec sandbox's shell read the raw record, so an old snapshot of a deleted local/ file was still there (codex R268, R232). */
export async function readWorkspaceRecord(name: string): Promise<any> {
    const path = workspaceName(name);
    if (path.startsWith('local/') && fsaHandle) {
        try { return { name: path, content: await readFsaFile(path.slice(6), true), encoding: 'base64' }; } catch { return null; }
    }
    const rec = await readWorkspaceFile(path);
    if (rec || !fsaHandle || path.startsWith('local/')) return rec;
    // A bare path only the synced folder has (agentReadFile reads it from there): the shell must see it too, or it answers ENOENT for a file read_file can read (T1).
    try { return { name: path, content: await readFsaFile(path, true), encoding: 'base64' }; } catch { return null; }
}

export async function agentReadFileBytes(path: string): Promise<Uint8Array> {
    if (_wa) return (_wa as any).agentReadFileBytes ? (_wa as any).agentReadFileBytes(path) : new TextEncoder().encode(await agentReadFile(path));
    path = workspaceName(path);
    // As agentReadFile: with a folder synced, local/… IS the folder. Falling back to the snapshot here gave attachments and exports bytes of a
    // file the folder no longer has (codex R232).
    if (path.startsWith('local/') && fsaHandle) {
        try { return _base64ToUint8(await readFsaFile(path.slice(6), true)); } catch { throw new Error(`File not found: ${path}`); }
    }
    const rec = await readWorkspaceFile(path);
    if (rec) return rec.encoding === 'base64' ? _base64ToUint8(rec.content) : new TextEncoder().encode(rec.content);
    if (fsaHandle) { try { return _base64ToUint8(await readFsaFile(path, true)); } catch {} }
    throw new Error(`File not found: ${path}`);
}

// Git metadata is off limits to agent writes: a hook (.git/hooks/*) or repo config (.git/config:
// core.pager, core.fsmonitor, aliases, filters) written into a granted local folder is executed by
// the next git command — run_git, or yours. Browser workspace only; headless runs are contained
// by their container.
export function _refuseGitMetadata(path: string, op: string): void {
    if (String(path).split(/[\\/]+/).some(seg => seg.toLowerCase() === '.git'))
        throw new Error(`${op}: ${path} is inside a .git directory — git metadata can't be changed by the agent`);
}

// A new task file whose title is already on the board is a copy (Autopilot once wrote one while
// working a task): refuse it and point at the original so the agent continues that one.
async function _refuseDuplicateTask(path: string, content: any): Promise<void> {
    // The task folders are task-status.ts's (fg-tasks/, local/fg-tasks/) and any .md file there with a title is a task, numbered name or not, as for the board (codex R118).
    if (typeof content !== 'string' || !isTaskFile(path)) return;
    if (typeof loadTaskFiles !== 'function' || typeof parseFrontmatter !== 'function') return;
    const key = taskTitleKey(parseFrontmatter(content).title);
    if (!key) return;
    const twin = (await loadTaskFiles().catch(() => [])).find((t: any) => t.path !== path && taskTitleKey(t.fm.title) === key);
    if (twin) throw new Error(`write: ${path} duplicates task "${twin.fm.title}" (${twin.path}) — continue that task instead of creating a copy`);
}

// Re-rendering the whole file list after every agent write made 1,500 writes take 150 s (O(n) each).
// Agent writes ask for a render instead; at most one runs per quiet period.
let _fileListRenderTimer: any = null;
function _scheduleFileListRender() {
    if (_fileListRenderTimer) return;
    _fileListRenderTimer = setTimeout(() => { _fileListRenderTimer = null; renderFileList().catch(() => {}); }, 120);
}

// What a changed file means to the agent's own setup: project instructions, roles and skills are read from the workspace, so writing one
// takes effect for the next turn. The browser path did this after its write; an installed adapter (the TUI, the CLI) returned before it, so a
// skill the agent wrote worked only after a restart (TUI report case 046).
function _reloadAfterWorkspaceChange(path: string): void {
    const p = String(path).replace(/^\.?\/+/, '');
    try { (window as any).invalidateWorkspacePaths?.(); } catch {}   // the skill-trigger path index is cached for 30 s: a file the adapter just made or removed must show in it (codex R443)
    _reloadSetupFor(p);
}
// The project's own setup lives in the workspace or in the Local Folder under `local/`: a write to either root reloads it (codex R395, R396).
export function _reloadSetupFor(path: string): void {
    const p = String(path).replace(/^local\//, '');
    if (p === 'AGENTS.md')       loadAgentsContext?.();
    if (p.startsWith('roles/'))  loadRoles?.();
    if (p.startsWith('skills/') || p.startsWith('rules/')) loadSkills?.();
    // The Tasks board follows the task files, written or deleted: a deleted card stayed on it until something else refreshed it (deep review 53). The FSA sync loop
    // handles live-synced folders; a workspace write or delete (no FSA) needs this call.
    if (isTaskPath(path)) (window as any).refreshTasks?.();
}

/** `opts.epoch` stamps the write with the project it was meant for (workspaceEpoch() when the caller's work began). The check is made here, at
 *  the storage call, so a caller cannot forget it: a write whose project was cleared or replaced (in this tab or another) is refused instead of
 *  bringing an old file into the new project (codex report 8, 336/339/406-408/425-430). Without it the write is unconditional. */
export interface WriteOpts { epoch?: number }
function _assertEpoch(what: string, path: string, opts?: WriteOpts): void {
    if (opts?.epoch !== undefined && workspaceEpoch() !== opts.epoch) throw new Error(`${what}: the project was cleared or replaced while this was pending, so ${path} was not changed`);
}
// Checked right before each mutation, after every await: the generation was checked once near the start, so a write or delete paused in the
// folder could land in a project cleared or imported meanwhile (codex R233/R234).
function _stillCurrent(generation: number, what: string, path: string, opts?: WriteOpts): void {
    if (generation !== _workspaceGeneration) throw new Error(`${what}: the project was cleared or replaced while this ${what} of ${path} was pending; it was not applied`);
    _assertEpoch(what, path, opts);
}
export async function agentWriteFile(path, content, encoding = null, opts?: WriteOpts) {
    _assertEpoch('write', path, opts);
    if (_wa) { const r = await _wa.agentWriteFile(path, content, encoding); _reloadAfterWorkspaceChange(path); return r; }
    const generation = _workspaceGeneration;
    path = workspaceName(path);
    _refuseGitMetadata(path, 'write');
    await _refuseDuplicateTask(path, content);
    _stillCurrent(generation, 'write', path, opts);
    if (path.startsWith('local/')) {
        if (fsaHandle) {
            await writeFsaFile(path.slice(6), content, encoding);
        } else {
            // local/ is reserved for a synced folder. Without one, only an imported snapshot of it
            // (local/ files already in IDB) takes writes; otherwise a look-alike folder would be made.
            const snapshot = (await listWorkspaceFilesMetaOnly()).some(f => f.name.startsWith('local/'));
            if (!snapshot) throw new Error(`No local folder is synced — "local/" is reserved for one. Use the path without "local/" (e.g. "${path.slice(6)}").`);
            // No FSA — write back to IDB (imported snapshot; no write-back to filesystem)
            _stillCurrent(generation, 'write', path, opts);
            await writeWorkspaceFile(path, content, null, encoding);
        }
    } else {
        // Always mirror to IDB so listWorkspaceFiles() stays current for the Pyodide
        // worker's next call. Without this, files that exist in an FSA-synced folder get
        // written to FSA only (wroteToFsa=true skips IDB), leaving IDB stale. The Pyodide
        // worker's migration loop then re-reads IDB on the next execute_code call and
        // overwrites the correctly-persisted IDBFS content with the stale IDB version —
        // making Python-written files disappear between calls.
        // A file the synced folder has is written there too, and a failure to write it (read-only, no room) is the write's failure: the workspace
        // copy is not changed either, so the two cannot differ while the tool says it worked (opencode §12). A file the folder does not have stays a
        // workspace file; `local/` is the way to put one on disk.
        const inFolder = await _fsaHas(path);
        _stillCurrent(generation, 'write', path, opts);
        if (inFolder) { await writeFsaFile(path, content, encoding); _stillCurrent(generation, 'write', path, opts); }
        await writeWorkspaceFile(path, content, null, encoding);
    }
    _scheduleFileListRender();
    if (typeof content === 'string' && !encoding) (window as any).notifyAgentFileWritten?.(path, content);   // open editor tabs
    _reloadSetupFor(path);   // roles, skills, AGENTS.md and the Tasks board, when the file is one of theirs
}

export async function agentDeleteFile(path, opts?: WriteOpts) {
    _assertEpoch('delete', path, opts);
    if (_wa) { const r = await _wa.agentDeleteFile(path); _reloadAfterWorkspaceChange(path); return r; }
    const generation = _workspaceGeneration;
    path = workspaceName(path);
    _refuseGitMetadata(path, 'delete');
    _assertEpoch('delete', path, opts);
    // The file goes from the folder (when it has it; a failure there is the delete's failure and nothing else changes) and from the workspace store,
    // both: a snapshot record left behind brought a deleted file back on the next read, and the export (opencode §4.2, §4.3, §12).
    const rel = path.startsWith('local/') ? path.slice('local/'.length) : path;
    const inFolder = !!fsaHandle && await _fsaHas(rel);
    _stillCurrent(generation, 'delete', path, opts);
    if (inFolder) { await deleteFsaFile(rel); _stillCurrent(generation, 'delete', path, opts); }
    await deleteWorkspaceFile(path);
    await renderFileList();
    // The same reload a write does (AGENTS.md, roles/, skills/, rules/): a deleted instruction file stayed in force until a reload (codex R911, R396).
    _reloadAfterWorkspaceChange(path);
}

/** Returns the file's last-modified timestamp (ms since epoch), or null if the file is not found.
 *  Cheap: IDB reads only the record metadata; FSA calls getFile(); Node delegates to stat(). */
export async function agentFileMtime(path: string): Promise<number | null> {
    if (_wa?.agentFileMtime) return _wa.agentFileMtime(path);
    path = workspaceName(path);   // as agentWriteFile reads a path: `./a.txt` and `a.txt` are one file, and the record is stored under the second (deep review 52)
    const fsaName = path.startsWith('local/') ? path.slice('local/'.length) : path;
    // IDB path (non-local files stored in IndexedDB)
    if (!path.startsWith('local/')) {
        const rec = await readWorkspaceFile(path).catch(() => null);
        if (rec?.lastModified != null) return rec.lastModified;
    }
    // FSA path (local/ files, or IDB miss when FSA is active)
    if (fsaHandle) {
        try { return await getFsaMtime(fsaName); } catch {}
    }
    return null;
}


const collapsedDirs = new Set(); // full paths like 'local/fg-tasks' that are collapsed
const selectedFiles = new Set<string>();
let _idbClickAnchorName: string | null = null;
let _localClickAnchorName: string | null = null;
let _draggedFiles: string[] = [];

function updateSelectionUI() {
    document.querySelectorAll('.workspace-file-row[data-filename]').forEach(row => {
        row.classList.toggle('ws-selected', selectedFiles.has((row as HTMLElement).dataset.filename));
    });
    const bar = document.getElementById('ws-selection-bar');
    if (!bar) return;
    const active = selectedFiles.size > 0;
    bar.classList.toggle('active', active);
    if (active) {
        const count = bar.querySelector('.ws-sel-count'), del = bar.querySelector('.ws-sel-btn-del') as HTMLElement | null;
        if (count) count.textContent = `${selectedFiles.size} file${selectedFiles.size !== 1 ? 's' : ''} selected`;
        if (del) del.style.display = [...selectedFiles].some(n => !n.startsWith('local/')) ? '' : 'none';
    }
}

// The Python runner page asks for Pyodide's files (its own frame is sandboxed and has no way to check a download): they are fetched here once, checked against the pinned hashes, and sent
// as copies. Only public CDN files are ever sent, so any frame may ask (ZE27a).
// The pinned runtime files are fixed CDN URLs checked against hashes, which Local allows the sandbox (privacy.ts CSP): the page fetches them with the fetch it had before the privacy guard wraps window.fetch (the Worker path does the same), or the Python runner would fail at Local.
const _pageFetch: typeof fetch | null = typeof window !== 'undefined' ? window.fetch.bind(window) : null;
let _pinnedForFrames: Promise<{ loader: string; files: { url: string; type: string; bytes: ArrayBuffer }[] }> | null = null;
if (typeof window !== 'undefined') window.addEventListener('message', async (e: MessageEvent) => {
    if (e.data?.type !== 'fg-pyodide-files' || !e.source) return;
    const target = e.source as Window;
    try {
        _pinnedForFrames ??= (async () => {
            const { fetchPinnedFiles, patchLoaderModule } = await import('./pyodide-pinned.js');
            const all = await fetchPinnedFiles(_pageFetch ?? fetch, true);
            const mjs = [...all].find(([u]) => u.endsWith('/pyodide.mjs'))![1];
            const files = [...all].filter(([u]) => !/\/pyodide\.m?js$/.test(u)).map(([url, f]) => ({ url, type: f.type, bytes: f.bytes.buffer.slice(f.bytes.byteOffset, f.bytes.byteOffset + f.bytes.byteLength) as ArrayBuffer }));
            return { loader: patchLoaderModule(new TextDecoder().decode(mjs.bytes)), files };
        })();
        const r = await _pinnedForFrames;
        const copies = r.files.map(f => ({ ...f, bytes: f.bytes.slice(0) }));
        target.postMessage({ type: 'fg-pyodide-files-reply', loader: r.loader, files: copies }, '*', copies.map(f => f.bytes));
    } catch (err: any) {
        _pinnedForFrames = null;
        target.postMessage({ type: 'fg-pyodide-files-reply', error: String(err?.message ?? err) }, '*');
    }
});

function _buildPyRunnerHtml(filename, code, files) {
    const sj = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

    // Split text vs binary files for Pyodide FS
    const textFiles = Object.create(null), binFiles = Object.create(null);
    for (const [k, v] of Object.entries(files || {})) {
        if (v == null) continue;
        if (_isBinaryExt(k)) binFiles[k] = v;  // base64 string
        else textFiles[k] = v;
    }

    const workdirRel = filename.includes('/') ? filename.replace(/\/[^/]+$/, '') : '';
    const workDir = workdirRel ? '/workspace/' + workdirRel : '/workspace';

    const needsAgg = /\bimport\s+matplotlib\b|from\s+matplotlib\b/.test(code);
    const hasPygame = /^\s*(?:import|from)\s+pygame\b/m.test(code);
    let runCode = needsAgg ? 'import matplotlib\nmatplotlib.use("Agg")\n' + code : code;


    const imports = Array.from(new Set(
        (code.match(/^(?:import|from)\s+(\w+)/gm) || [])
            .map(m => m.replace(/^(?:import|from)\s+/, '').split(/\s/)[0])
    ));

    // Pre-compute Python snippets that reference workDir (so the inner iframe JS is constant-only)
    // The directory goes into Python source as a JSON string (a valid Python literal): a folder name with an apostrophe ended the old '…' literal (Z005).
    const pyDir = JSON.stringify(workDir);
    const sysPathPy = `import sys\nfor _p in ['/workspace', ${pyDir}]:\n    if _p not in sys.path: sys.path.insert(0, _p)\n`;
    const localCheckPy = `import sys, importlib.util, os\ndef _il(n):\n    for b in ['/workspace', ${pyDir}]:\n        if os.path.exists(b+'/'+n+'.py') or os.path.isdir(b+'/'+n): return True\n    return False\n[m for m in ${JSON.stringify(imports)} if importlib.util.find_spec(m) is None and not _il(m)]\n`;
    const chdirPy = `import os\nos.chdir(${pyDir})\n`;

    const fnEsc = filename.replace(/[<>&]/g, c => c === '<' ? '&lt;' : c === '>' ? '&gt;' : '&amp;');

    return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<title>${fnEsc}</title>
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;background:#1e1e1e;color:#d4d4d4;font:13px/1.5 monospace}
body{display:flex;flex-direction:column}
#_st{padding:5px 12px;background:#252526;border-bottom:1px solid #333;color:#888;font-size:11px;flex-shrink:0}
#_cv{${hasPygame ? '' : 'display:none;'}background:#000;flex-shrink:0;text-align:center;position:relative}
canvas{max-width:100%;display:block;margin:auto}
#_op{flex:1;overflow-y:auto;padding:12px}
pre{margin:0;white-space:pre-wrap;word-break:break-all}
.err{color:#f48}.exit{color:#f48;font-size:11px;margin-top:8px}.empty{color:#555;font-style:italic}
</style>
</head>
<body>
<div id="_st">Loading Pyodide…</div>
<div id="_cv"><canvas id="canvas"></canvas></div>
<div id="_op"></div>
<script>
const _FN=${sj(filename)},_CODE=${sj(runCode)},_FILES=${sj(textFiles)},_BIN=${sj(binFiles)},_IMP=${sj(imports)},_SYS=${sj(sysPathPy)},_CHK=${sj(localCheckPy)},_CD=${sj(chdirPy)},_PYGAME=${sj(hasPygame)};
const _st=document.getElementById('_st'),_op=document.getElementById('_op');
function ss(s){_st.textContent=s;window.parent.postMessage({type:'fg-dbg',msg:'[status] '+s},'*')}
function ap(t,c){const p=document.createElement('pre');if(c)p.className=c;p.textContent=t;_op.appendChild(p);_op.scrollTop=_op.scrollHeight;window.parent.postMessage({type:'fg-dbg',msg:(c?'['+c+'] ':'')+t},'*')}
window.onerror=(msg,src,line,col,err)=>{ap('[uncaught] '+msg+' ('+src+':'+line+')','err')};
window.onunhandledrejection=e=>{ap('[unhandled promise] '+(e.reason?.message||String(e.reason)),'err')};
// Web Audio sound player — called by the Python pygame.mixer.Sound shim
window._fgPlayRaw=function(data,rate,ch){
  try{
    if(!window._fgAudioCtx)window._fgAudioCtx=new AudioContext();
    const ctx=window._fgAudioCtx;
    // Decode PCM: Pyodide passes Python bytes as Uint8Array
    let raw;
    if(data instanceof Uint8Array)raw=data;
    else if(ArrayBuffer.isView(data))raw=new Uint8Array(data.buffer,data.byteOffset,data.byteLength);
    else{try{const j=data.toJs?.();raw=j instanceof Uint8Array?j:null;}catch(_){raw=null;}if(!raw)return;}
    const n=Math.floor(raw.length/2/ch);
    if(n<=0)return;
    const buf=ctx.createBuffer(ch,n,rate);
    const dv=new DataView(raw.buffer,raw.byteOffset,raw.byteLength);
    for(let c=0;c<ch;c++){const out=buf.getChannelData(c);for(let i=0;i<n;i++)out[i]=dv.getInt16((i*ch+c)*2,true)/32768;}
    const play=()=>{const src=ctx.createBufferSource();src.buffer=buf;src.connect(ctx.destination);src.start();};
    ctx.state==='suspended'?ctx.resume().then(play):play();
  }catch(_){}
};
(async()=>{try{
ss('Loading Pyodide…');
// The page fetches Pyodide's files and checks them against the pinned hashes (workspace.ts, pyodide-pinned.ts) and hands the verified bytes over: nothing here runs a file nobody checked.
const pin=await new Promise((res,rej)=>{const t=setTimeout(()=>rej(new Error('the page did not send the verified Pyodide files')),90000);addEventListener('message',function f(e){if(e.source===parent&&e.data&&e.data.type==='fg-pyodide-files-reply'){removeEventListener('message',f);clearTimeout(t);e.data.error?rej(new Error(e.data.error)):res(e.data)}});window.parent.postMessage({type:'fg-pyodide-files'},'*')});
const _bl={},_an={};for(const f of pin.files){if(f.type==='text/javascript')_bl[f.url]=URL.createObjectURL(new Blob([f.bytes],{type:f.type}));else _an[f.url]=f}
window.__fgPyodideUrl=function(u){return _bl[u]||u};
const _of=window.fetch.bind(window);window.fetch=function(i,n){const u=i&&i.url||String(i);const f=_an[u];return f?Promise.resolve(new Response(f.bytes,{status:200,headers:{'Content-Type':f.type}})):_of(i,n)};
const {loadPyodide}=await import(URL.createObjectURL(new Blob([pin.loader],{type:'text/javascript'})));
const py=await loadPyodide({indexURL:'${PYODIDE_CDN}'});
ss('Initializing…');
await py.loadPackage('micropip');
py.FS.mkdirTree('/workspace');
for(const[n,c]of Object.entries(_FILES)){if(c==null)continue;const p='/workspace/'+n,d=p.slice(0,p.lastIndexOf('/'));if(d&&d!=='/workspace')py.FS.mkdirTree(d);py.FS.writeFile(p,c)}
for(const[n,b64]of Object.entries(_BIN)){if(!b64)continue;const p='/workspace/'+n,d=p.slice(0,p.lastIndexOf('/'));if(d&&d!=='/workspace')py.FS.mkdirTree(d);const _s=b64.replace(/=/g,''),_pd=(4-_s.length%4)%4,s=atob(_s+'='.repeat(_pd)),u=new Uint8Array(s.length);for(let i=0;i<s.length;i++)u[i]=s.charCodeAt(i);py.FS.writeFile(p,u);}
await py.runPythonAsync(_SYS);
const _cv=document.getElementById('canvas');
try{py._module.canvas=_cv}catch{}
ss('Loading packages…');
try{await py.loadPackagesFromImports(_CODE,{messageCallback:s=>ss(s)})}catch(e){ap('Warning: '+e.message,'err')}
if(!_PYGAME&&_IMP.length){const miss=await py.runPythonAsync(_CHK);const ti=miss?.toJs?miss.toJs():[];if(ti.length){ss('Installing '+ti.join(', ')+'…');try{await py.runPythonAsync('import micropip; await micropip.install('+JSON.stringify(ti)+')')}catch(e){ap('Warning: could not install '+ti.join(', ')+': '+e.message,'err')}}}
let hadOut=false;
py.setStdout({batched:s=>{hadOut=true;ap(s,'')}});py.setStderr({batched:s=>{hadOut=true;ap(s,'err')}});
if(_PYGAME){
// Resume AudioContext on first user gesture (click or key) so sounds work
// without requiring an explicit "click to start" overlay.
const _resumeAudio=()=>{
  try{if(!window._fgAudioCtx)window._fgAudioCtx=new AudioContext();window._fgAudioCtx.resume();}catch(_){}
};
document.addEventListener('click',_resumeAudio,{once:true});
document.addEventListener('keydown',_resumeAudio,{once:true});
// Remove the overlay immediately so the game starts straight away
const _ov=document.getElementById('_ov');
if(_ov)_ov.remove();
}
ss('Running '+_FN+'…');
let ec=0;
if(_PYGAME){
py.globals.set('_FG_SRC',_CD+_CODE);py.globals.set('_FG_FN',_FN);
py.globals.set('_fg_sleep',()=>new Promise(r=>requestAnimationFrame(r)));
try{await py.runPythonAsync(\`import ast,asyncio as _aio
class _P(ast.NodeTransformer):
 def visit_While(self,n):
  self.generic_visit(n)
  sl=ast.parse('await _fg_sleep()').body[0];ast.fix_missing_locations(sl)
  n.body=[sl]+n.body;return n
def _oa(n,d=0):
 if isinstance(n,ast.Await):return True
 if d and isinstance(n,(ast.FunctionDef,ast.AsyncFunctionDef,ast.ClassDef)):return False
 return any(_oa(c,d+1)for c in ast.iter_child_nodes(n))
class _A(ast.NodeTransformer):
 def __init__(self):self.af=set()
 def visit_FunctionDef(self,n):
  self.generic_visit(n)
  if _oa(n):
   self.af.add(n.name)
   r=ast.AsyncFunctionDef(name=n.name,args=n.args,body=n.body,decorator_list=n.decorator_list,returns=getattr(n,'returns',None),lineno=n.lineno,col_offset=n.col_offset,end_lineno=getattr(n,'end_lineno',n.lineno),end_col_offset=getattr(n,'end_col_offset',n.col_offset))
   ast.fix_missing_locations(r);return r
  return n
class _W(ast.NodeTransformer):
 def __init__(self,af):self.af=af;self._d=0
 def visit_FunctionDef(self,n):
  self._d+=1;self.generic_visit(n);self._d-=1;return n
 visit_AsyncFunctionDef=visit_FunctionDef
 def visit_ClassDef(self,n):
  self._d+=1;self.generic_visit(n);self._d-=1;return n
 def visit_Expr(self,n):
  if isinstance(n.value,ast.Call)and not isinstance(n.value,ast.Await):
   f=n.value.func
   ok=(isinstance(f,ast.Name)and f.id in self.af)or(isinstance(f,ast.Attribute)and f.attr in self.af and self._d==0)
   if ok:n.value=ast.Await(value=n.value);ast.fix_missing_locations(n)
  return n
async def _go():
 t=ast.parse(_FG_SRC)
 t=_P().visit(t)
 for _ in range(5):
  a=_A();t=a.visit(t)
  if not a.af:break
  t=_W(a.af).visit(t)
 import os as _os;_os.environ['SDL_AUDIODRIVER']='dummy'
 try:
  import pygame as _pg,js as _js,math as _ma,array as _ar
  try:_pg.time.Clock.tick=lambda self,*a:16;_pg.time.Clock.tick_busy_loop=lambda self,*a:16
  except:pass
  _fgI=[False];_fgOM=_pg.mixer.init
  def _fgMI(*a,**kw):
   try:_fgOM(*a,**kw)
   except:pass
   _fgI[0]=True
  _pg.mixer.init=_fgMI
  _pg.mixer.get_init=lambda:(44100,-16,2)if _fgI[0] else None
  def _fgTone(f,d,v=.4,rel=.05):
   n=int(44100*d);rl=max(1,int(44100*rel));ph=0.;s=[]
   for i in range(n):
    ph+=6.2832*f/44100;s.append(_ma.sin(ph)*(min(1.,(n-i)/rl)if i>n-rl else 1.)*v*32767)
   return s
  def _fgSweep(f0,f1,d,v=.4):
   n=int(44100*d);rl=max(1,int(44100*.04));ph=0.;s=[]
   for i in range(n):
    ph+=6.2832*(f0+(f1-f0)*i/n)/44100;s.append(_ma.sin(ph)*(min(1.,(n-i)/rl)if i>n-rl else 1.)*v*32767)
   return s
  def _fgBuf(samples):
   return _ar.array('h',[max(-32768,min(32767,int(s)))for s in samples for _ in range(2)]).tobytes()
  _fgPats=[
   ('jump',lambda:_fgSweep(300,900,.18)),
   ('click',lambda:_fgTone(1000,.06,.35,.02)),('button',lambda:_fgTone(1000,.06,.35,.02)),
   ('colli',lambda:_fgSweep(600,150,.2,.5)),('hit',lambda:_fgSweep(600,150,.15,.5)),
   ('hurt',lambda:_fgSweep(600,150,.15,.5)),('die',lambda:_fgSweep(400,100,.25,.5)),
   ('over',lambda:_fgTone(440,.2)+_fgTone(330,.2)+_fgTone(220,.35)),
   ('compl',lambda:_fgTone(523,.12)+_fgTone(659,.12)+_fgTone(784,.12)+_fgTone(1047,.18)),
   ('win',lambda:_fgTone(523,.12)+_fgTone(659,.12)+_fgTone(784,.12)+_fgTone(1047,.18)),
   ('coin',lambda:_fgTone(880,.1,.3,.03)),('collect',lambda:_fgTone(880,.1,.3,.03)),
   ('shoot',lambda:_fgSweep(800,400,.1,.3)),('explod',lambda:_fgSweep(300,50,.3,.5)),
  ]
  class _FGSnd:
   def __init__(self,*a,**kw):
    self._d=b'';b=kw.get('buffer',a[0] if a else None)
    if isinstance(b,(bytes,bytearray)):self._d=bytes(b)
    elif hasattr(b,'tobytes'):self._d=b.tobytes()
    elif isinstance(b,str):
     import os as _o;k=_o.path.splitext(_o.path.basename(b))[0].lower()
     fn=next((v for p,v in _fgPats if p in k),lambda:_fgTone(440,.08))
     self._d=_fgBuf(fn())
   def play(self,*a,**kw):
    try:
     from pyodide.ffi import to_js as _tjs
     _js._fgPlayRaw(_tjs(self._d),44100,2)
    except:pass
   def stop(self):pass
   def fadeout(self,t):pass
   def get_length(self):return 0.
   def get_volume(self):return 1.
   def set_volume(self,v):pass
  _pg.mixer.Sound=_FGSnd
 except:pass
 ast.fix_missing_locations(t)
 g={'__name__':'__main__','asyncio':_aio,'_fg_sleep':_fg_sleep}
 r=eval(compile(t,_FG_FN,'exec',ast.PyCF_ALLOW_TOP_LEVEL_AWAIT),g)
 if _aio.iscoroutine(r):
  try:await r
  except SystemExit:pass
await _go()\`)}catch(e){const _m=e.message||String(e);if(!_m.includes('SystemExit')){hadOut=true;ap(_m,'err');ec=1}}
}else{
try{await py.runPythonAsync(_CD+_CODE)}catch(e){hadOut=true;ap(e.message||String(e),'err');ec=1}
}
ss(ec?'Error (exit '+ec+')':_FN);
if(!hadOut)ap('No output','empty');
if(ec){const d=document.createElement('div');d.className='exit';d.textContent='exit code '+ec;_op.appendChild(d)}
}catch(e){ss('Fatal error');ap(String(e),'err')}})();
</script>
</body>
</html>`;
}

async function downloadSelected() {
    // The files chosen when Download was pressed: the selection can change while earlier files are still being read, and a live
    // Set made the batch skip a file and add another (codex 361).
    for (const name of [...selectedFiles]) {
        try { await downloadFile(name); } catch (e) { console.error('[workspace] download error:', name, e); }
    }
}

async function deleteSelected() {
    const deletable = [...selectedFiles];
    if (!deletable.length) return;
    const failed: string[] = [];   // a delete that failed was dropped without a word; the files stay listed and the person is told which
    for (const name of deletable) {
        try {
            if (name.startsWith('local/')) {
                try { await deleteFsaFile(name.slice('local/'.length)); }
                catch { await deleteWorkspaceFile(name); }
            } else {
                await deleteWorkspaceFile(name);
            }
            selectedFiles.delete(name);
        } catch (e) { failed.push(name); console.warn('[workspace] delete failed:', name, e); }
    }
    await renderFileList();
    if (failed.length) alert(`Could not delete ${failed.length} file(s): ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', …' : ''}`);
}


function makeDraggable(row, fullname) {
    // HTML5 drag events only on fine-pointer (mouse/trackpad) devices.
    // On Android/touch, setting draggable=true causes Chrome to fire touchcancel
    // when it takes over with its own drag UI, which immediately tears down our
    // touchmove listener before the gesture can activate.
    if (window.matchMedia('(pointer: fine)').matches) {
        row.draggable = true;
        row.addEventListener('dragstart', e => {
            _draggedFiles = (selectedFiles.has(fullname) && selectedFiles.size > 1)
                ? [...selectedFiles]
                : [fullname];
            e.dataTransfer.effectAllowed = 'copyMove';
            e.dataTransfer.setData('text/x-freegent-files', JSON.stringify(_draggedFiles));
            setTimeout(() => {
                document.querySelectorAll('.workspace-file-row[data-filename]').forEach(r => {
                    if (_draggedFiles.includes((r as HTMLElement).dataset.filename)) r.classList.add('ws-dragging');
                });
            }, 0);
        });
        row.addEventListener('dragend', () => {
            document.querySelectorAll('.ws-dragging').forEach(r => r.classList.remove('ws-dragging'));
            _draggedFiles = [];
        });
    }

    // ── Touch drag-and-drop (mobile) ────────────────────────────────────────
    // Only the file name is a drag handle (touch-action:none in CSS); a swipe
    // anywhere else on the row scrolls the list natively.
    // touchmove/touchend go on document so Chrome's scroll compositor can't
    // intercept them. preventDefault() fires on every move (not just after a
    // threshold) because Chrome commits to scroll before the threshold fires.
    row.addEventListener('touchstart', e => {
        if (e.touches.length !== 1) return;
        if (!(e.target as HTMLElement).closest('.workspace-file-name')) return;
        const t0 = e.touches[0];
        const startX = t0.clientX, startY = t0.clientY;
        let dragActive = false;
        let ghost: HTMLElement | null = null;
        let lastTarget: HTMLElement | null = null;

        _draggedFiles = (selectedFiles.has(fullname) && selectedFiles.size > 1)
            ? [...selectedFiles] : [fullname];

        // Snapshot drop-zone rects NOW (stable layout, no ghost yet).
        // We use rect-based hit testing instead of elementFromPoint because
        // the ghost element (fixed, z-index 9999) blocks elementFromPoint on
        // Android Chrome even when pointer-events:none is set.
        type Zone = { el: HTMLElement; rect: DOMRect; isTrash: boolean };
        const zones: Zone[] = [];
        document.querySelectorAll<HTMLElement>('.ws-trash-zone, .workspace-col-body').forEach(el => {
            zones.push({ el, rect: el.getBoundingClientRect(), isTrash: el.classList.contains('ws-trash-zone') });
        });
        // Also capture full column rects as a fallback (finger on header/gap).
        type ColZone = { col: HTMLElement; body: HTMLElement | null; rect: DOMRect };
        const colZones: ColZone[] = [];
        document.querySelectorAll<HTMLElement>('.workspace-col').forEach(col => {
            colZones.push({ col, body: col.querySelector('.workspace-col-body'), rect: col.getBoundingClientRect() });
        });

        const inRect = (r: DOMRect, x: number, y: number) =>
            x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;

        const findTarget = (x: number, y: number): HTMLElement | null => {
            // Trash zones first (they sit outside the col-body, so order matters).
            for (const z of zones) if (z.isTrash  && inRect(z.rect, x, y)) return z.el;
            for (const z of zones) if (!z.isTrash && inRect(z.rect, x, y)) return z.el;
            // Fallback: anywhere in the column (header, border) → use its body.
            for (const cz of colZones) if (inRect(cz.rect, x, y)) return cz.body;
            return null;
        };

        const updateHighlight = (target: HTMLElement | null) => {
            document.querySelectorAll('.workspace-col.drag-over').forEach(c => c.classList.remove('drag-over'));
            document.querySelectorAll('.ws-trash-zone.drag-over').forEach(c => c.classList.remove('drag-over'));
            if (!target) return;
            if (target.classList.contains('ws-trash-zone'))
                target.classList.add('drag-over');
            else
                target.closest('.workspace-col')?.classList.add('drag-over');
        };

        const teardown = () => {
            document.removeEventListener('touchmove', onMove);
            document.removeEventListener('touchend',   onEnd);
            document.removeEventListener('touchcancel', onEnd);
            document.querySelectorAll('.ws-dragging').forEach(r => r.classList.remove('ws-dragging'));
            updateHighlight(null);
            if (ghost) { ghost.remove(); ghost = null; }
        };

        const onMove = (ev: TouchEvent) => {
            ev.preventDefault();
            if (ev.touches.length !== 1) { teardown(); return; }
            const t = ev.touches[0];
            const dx = t.clientX - startX, dy = t.clientY - startY;

            if (!dragActive) {
                if (Math.hypot(dx, dy) < 8) return;
                dragActive = true;
                document.querySelectorAll('.workspace-file-row[data-filename]').forEach(r => {
                    if (_draggedFiles.includes((r as HTMLElement).dataset.filename))
                        r.classList.add('ws-dragging');
                });
                ghost = document.createElement('div');
                ghost.className = 'ws-touch-ghost';
                ghost.textContent = _draggedFiles.length === 1
                    ? (_draggedFiles[0].split('/').pop() ?? _draggedFiles[0])
                    : `${_draggedFiles.length} files`;
                document.body.appendChild(ghost);
            }

            if (ghost) { ghost.style.left = t.clientX + 12 + 'px'; ghost.style.top = t.clientY - 28 + 'px'; }

            lastTarget = findTarget(t.clientX, t.clientY);
            updateHighlight(lastTarget);
        };

        const onEnd = async (ev: TouchEvent) => {
            // Use changedTouches for the true lift position — touchmove may not
            // have fired at the exact final coordinate.
            if (dragActive && ev.changedTouches?.length) {
                const ft = ev.changedTouches[0];
                lastTarget = findTarget(ft.clientX, ft.clientY) ?? lastTarget;
            }
            const wasDragging = dragActive;
            const target = lastTarget;
            const names  = [..._draggedFiles];
            teardown();
            _draggedFiles = [];
            if (!wasDragging || !names.length || !target) return;

            if (target.classList.contains('ws-trash-zone')) {
                for (const n of names) {
                    try {
                        if (n.startsWith('local/')) {
                            try { await deleteFsaFile(n.slice('local/'.length)); }
                            catch { await deleteWorkspaceFile(n); }
                        } else {
                            await deleteWorkspaceFile(n);
                        }
                        selectedFiles.delete(n);
                    } catch (err) { console.error('[workspace] touch delete failed:', n, err); }
                }
                updateSelectionUI();
                await renderFileList();
                return;
            }

            const acceptsLocal = target.dataset.dropZoneAcceptsLocal === '1';
            for (const srcName of names) {
                const isLocal = srcName.startsWith('local/');
                if (acceptsLocal !== isLocal) continue;
                try { await copyFileBetween(srcName); }
                catch (err) { console.error('[workspace] touch DnD failed:', srcName, err); }
            }
            await renderFileList();
        };

        document.addEventListener('touchmove',   onMove,  { passive: false });
        document.addEventListener('touchend',    onEnd,   { once: true });
        document.addEventListener('touchcancel', onEnd,   { once: true });
    });
}

function setupDropZone(bodyEl, acceptLocalFiles) {
    bodyEl.dataset.dropZoneAcceptsLocal = acceptLocalFiles ? '1' : '0';
    let dragCount = 0;
    const col = () => bodyEl.closest('.workspace-col');
    const hasFwFiles = e => e.dataTransfer.types.includes('text/x-freegent-files');

    bodyEl.addEventListener('dragover', e => {
        if (!hasFwFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = e.shiftKey ? 'move' : 'copy';
    });
    bodyEl.addEventListener('dragenter', e => {
        if (!hasFwFiles(e)) return;
        dragCount++;
        col()?.classList.add('drag-over');
    });
    bodyEl.addEventListener('dragleave', () => {
        if (--dragCount <= 0) { dragCount = 0; col()?.classList.remove('drag-over'); }
    });
        bodyEl.addEventListener('drop', async e => {
        e.preventDefault();
        dragCount = 0;
        col()?.classList.remove('drag-over');
        let names: string[];
        try { names = JSON.parse(e.dataTransfer.getData('text/x-freegent-files') || '[]'); } catch { return; }
        if (!names.length) return;
        const isMove = e.shiftKey;
        const toDelete = [];
        for (const srcName of names) {
            const isLocal = srcName.startsWith('local/');
            if (acceptLocalFiles !== isLocal) continue; // wrong direction
            try {
                await copyFileBetween(srcName);
                if (isMove && !isLocal) toDelete.push(srcName); // only IDB files can be deleted
            } catch (err) {
                console.error('[workspace] DnD failed:', srcName, err);
            }
        }
        for (const n of toDelete) {
            try { await deleteWorkspaceFile(n); selectedFiles.delete(n); } catch (e) { console.warn('[workspace] delete failed:', n, e); }
        }
        if (toDelete.length) { updateSelectionUI(); await renderFileList(); }
    });
}

let _rbEl: HTMLElement | null = null;

function setupRubberBand(bodyEl) {
    bodyEl.addEventListener('mousedown', e => {
        if (e.button !== 0) return;
        if ((e.target as HTMLElement).closest('.workspace-file-row, .workspace-dir-row, .workspace-file-actions')) return;
        e.preventDefault();

        if (!e.shiftKey) { selectedFiles.clear(); updateSelectionUI(); }

        const startX = e.clientX, startY = e.clientY;

        if (!_rbEl) {
            _rbEl = document.createElement('div');
            _rbEl.className = 'ws-rubber-band';
            document.body.appendChild(_rbEl);
        }
        Object.assign(_rbEl.style, { display: 'block', left: startX + 'px', top: startY + 'px', width: '0', height: '0' });

        const rows = [...bodyEl.querySelectorAll('.workspace-file-row[data-filename]')]
            .map(el => ({ el, name: el.dataset.filename }));
        const initial = new Set(selectedFiles);

        const onMove = e => {
            const x1 = Math.min(e.clientX, startX), y1 = Math.min(e.clientY, startY);
            const x2 = Math.max(e.clientX, startX), y2 = Math.max(e.clientY, startY);
            Object.assign(_rbEl.style, { left: x1 + 'px', top: y1 + 'px', width: (x2 - x1) + 'px', height: (y2 - y1) + 'px' });
            if (!e.shiftKey) selectedFiles.clear();
            else for (const n of initial) selectedFiles.add(n);
            for (const { el, name } of rows) {
                const r = el.getBoundingClientRect();
                if (r.right >= x1 && r.left <= x2 && r.bottom >= y1 && r.top <= y2)
                    selectedFiles.add(name);
            }
            updateSelectionUI();
        };

        const onUp = () => {
            _rbEl.style.display = 'none';
            document.removeEventListener('mousemove', onMove);
            document.removeEventListener('mouseup', onUp);
        };

        document.addEventListener('mousemove', onMove);
        document.addEventListener('mouseup', onUp);
    });
}

function setupTrashZone(el) {
    const hasFwFiles = e => e.dataTransfer.types.includes('text/x-freegent-files');
    el.addEventListener('dragover', e => {
        if (!hasFwFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
    });
    el.addEventListener('dragenter', e => { if (hasFwFiles(e)) el.classList.add('drag-over'); });
    el.addEventListener('dragleave', () => el.classList.remove('drag-over'));
    el.addEventListener('drop', async e => {
        e.preventDefault();
        el.classList.remove('drag-over');
        let names: string[];
        try { names = JSON.parse(e.dataTransfer.getData('text/x-freegent-files') || '[]'); } catch { return; }
        const deletable = names;
        if (!deletable.length) return;
        const failed: string[] = [];
        for (const n of deletable) {
            try {
                if (n.startsWith('local/')) {
                    try { await deleteFsaFile(n.slice('local/'.length)); }
                    catch { await deleteWorkspaceFile(n); }
                } else {
                    await deleteWorkspaceFile(n);
                }
                selectedFiles.delete(n);
            } catch (e) { failed.push(n); console.warn('[workspace] delete failed:', n, e); }
        }
        updateSelectionUI();
        await renderFileList();
        if (failed.length) alert(`Could not delete ${failed.length} file(s): ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', …' : ''}`);
    });
}

async function copyFileBetween(srcName) {
    if (srcName.startsWith('local/')) {
        // local → IDB: preserve binary as base64
        const name = srcName.slice('local/'.length);
        if (fsaHandle) {
            if (_isBinaryExt(name)) {
                const b64 = await readFsaFile(name, true);
                await writeWorkspaceFile(name, b64, null, 'base64');
            } else {
                await writeWorkspaceFile(name, await readFsaFile(name));
            }
        } else {
            // Imported snapshot (no FSA): local/ files live in IDB.
            const rec = await readWorkspaceFile(srcName);
            if (!rec) throw new Error(`File not found: ${srcName}`);
            await writeWorkspaceFile(name, rec.content, null, rec.encoding);
            _noteAgreed(name, rec);
        }
    } else {
        // IDB → local: write raw bytes for binary, text for text
        const rec = await readWorkspaceFile(srcName);
        if (!rec) throw new Error(`File not found: ${srcName}`);
        if (fsaHandle) {
            if (rec.encoding === 'base64') {
                await writeFsaFile(srcName, _base64ToUint8(rec.content));
            } else {
                await writeFsaFile(srcName, rec.content);
            }
        } else {
            // Imported snapshot (no FSA): store the copy under local/ in IDB.
            await writeWorkspaceFile('local/' + srcName, rec.content, null, rec.encoding);
            _hasImportedLocal = true;
            _noteAgreed(srcName, rec);
        }
    }
}

function _fmtFileSize(bytes) {
    if (bytes == null) return null;
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function _hideFileTooltip() {
    const tip = document.getElementById('ws-file-tooltip');
    if (tip) tip.style.display = 'none';
}

let _tooltipDismissalInstalled = false;
function _installTooltipDismissal() {
    if (_tooltipDismissalInstalled) return;
    _tooltipDismissalInstalled = true;
    // Safety net for hybrid touch+pen devices (still match pointer:fine):
    // a touch tap or a backgrounded tab must never leave the tooltip stuck open.
    document.addEventListener('touchstart', _hideFileTooltip, { passive: true });
    document.addEventListener('visibilitychange', () => { if (document.hidden) _hideFileTooltip(); });
}

function _attachFileTooltip(row, info) {
    // Hover tooltips are a fine-pointer (mouse/trackpad) interaction. On touch a
    // tap synthesizes mouseenter but never mouseleave, so the tooltip would open
    // and stay stuck on screen (even across browser-tab switches). Same pointer
    // gate as makeDraggable().
    if (!window.matchMedia('(pointer: fine)').matches) return;
    _installTooltipDismissal();

    let tip: HTMLElement | null = null;
    const show = e => {
        if (!tip) {
            tip = document.getElementById('ws-file-tooltip');
            if (!tip) {
                tip = document.createElement('div');
                tip.id = 'ws-file-tooltip';
                tip.className = 'ws-file-tooltip';
                document.body.appendChild(tip);
            }
        }
        const lines = [`<b>${escapeHtml(info.name)}</b>`];
        if (info.size != null) lines.push(`Size: ${_fmtFileSize(info.size)}`);
        if (info.lastModified) lines.push(`Modified: ${new Date(info.lastModified).toLocaleString()}`);
        tip.innerHTML = lines.join('<br>');
        tip.style.display = 'block';
        _posFileTooltip(tip, e);
    };
    row.addEventListener('mouseenter', show);
    row.addEventListener('mousemove', e => { if (tip?.style.display !== 'none') _posFileTooltip(tip, e); });
    row.addEventListener('mouseleave', _hideFileTooltip);
}

function _posFileTooltip(tip, e) {
    const pad = 14;
    let x = e.clientX + pad, y = e.clientY + pad;
    const w = tip.offsetWidth || 220, h = tip.offsetHeight || 60;
    if (x + w > window.innerWidth - 8)  x = e.clientX - w - pad;
    if (y + h > window.innerHeight - 8) y = e.clientY - h - pad;
    tip.style.left = x + 'px';
    tip.style.top  = y + 'px';
}

// Recursively collect every file name from a tree node (local or IDB).
function _collectNodeFiles(node): string[] {
    const out: string[] = [];
    for (const subtree of node.dirs.values()) for (const f of _collectNodeFiles(subtree)) out.push(f);   // push(...) of a big folder throws RangeError
    for (const f of node.files) out.push(f.name);
    return out;
}

// Augment a directory row with a copy-to-other-side button and drag support.
// `subtree`   – the tree node for this directory (used to enumerate its files)
// `copyLabel` – tooltip text; drives the button glyph. Workspace is the left column and Local Folder the right one, so a
// button that copies to the workspace points left (←) and one that copies to the local folder points right (→).
function _makeDirRow(dirRow: HTMLElement, subtree: any, copyLabel: string): void {
    const glyph = copyLabel.toLowerCase().includes('workspace') ? '←' : '→';

    const actions = document.createElement('div');
    actions.className = 'workspace-dir-actions';

    const copyBtn = document.createElement('button');
    copyBtn.className = 'ws-btn';
    copyBtn.title = copyLabel;
    copyBtn.textContent = glyph;
    copyBtn.onclick = async (e: MouseEvent) => {
        e.stopPropagation();
        const files = _collectNodeFiles(subtree);
        if (!files.length) return;
        copyBtn.disabled = true; copyBtn.textContent = '…';
        for (const name of files) {
            try { await copyFileBetween(name); }
            catch (err) { console.error('[workspace] dir copy:', name, err); }
        }
        copyBtn.disabled = false; copyBtn.textContent = glyph;
        renderFileList();
    };
    actions.appendChild(copyBtn);
    dirRow.appendChild(actions);

    // Drag support (fine-pointer devices only, matching file-row behaviour).
    if (window.matchMedia('(pointer: fine)').matches) {
        dirRow.draggable = true;
        dirRow.addEventListener('dragstart', (e: DragEvent) => {
            _draggedFiles = _collectNodeFiles(subtree);
            e.dataTransfer!.effectAllowed = 'copy';
            e.dataTransfer!.setData('text/x-freegent-files', JSON.stringify(_draggedFiles));
            setTimeout(() => dirRow.classList.add('ws-dragging'), 0);
        });
        dirRow.addEventListener('dragend', () => {
            dirRow.classList.remove('ws-dragging');
            _draggedFiles = [];
        });
    }
}

function buildFileTree(localFiles) {
    const root = { dirs: new Map(), files: [] };
    for (const f of localFiles) {
        const relName = f.name.slice('local/'.length);
        if (relName.endsWith('/')) {
            // Empty directory sentinel — ensure each path segment exists as a dir node
            const parts = relName.slice(0, -1).split('/');
            let node = root;
            for (const p of parts) {
                if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
                node = node.dirs.get(p);
            }
        } else {
            const parts = relName.split('/');
            let node = root;
            for (let i = 0; i < parts.length - 1; i++) {
                const p = parts[i];
                if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
                node = node.dirs.get(p);
            }
            node.files.push(f);
        }
    }
    return root;
}

// One renderer for the Local and the browser-storage tree; `o` holds what differs (copy label, shift-click anchor, row actions, tooltip fields).
function _renderTreeRows(parentEl, node, depth, pathPrefix, fileOrder, o) {
    for (const _e of _wsOrder(node, pathPrefix)) {
        if (_e.kind === 'dir') {
            const dirName = _e.name, subtree = _e.node;
            const fullPath    = pathPrefix + dirName;
            const isCollapsed = collapsedDirs.has(fullPath);

            const dirRow = document.createElement('div');
            dirRow.className = 'workspace-dir-row';
            dirRow.style.paddingLeft = (20 + depth * 16) + 'px';

            const toggle = document.createElement('span');
            toggle.className = 'ws-dir-toggle';
            toggle.textContent = isCollapsed ? '▶' : '▼';

            const nameEl = document.createElement('span');
            nameEl.className = 'ws-dir-name';
            nameEl.textContent = dirName;

            const _agg = _wsAgg(subtree);
            dirRow.append(toggle, nameEl, ..._wsInfoCols(_agg.size, _agg.lastModified));
            const toggleDir = async (refocus: boolean) => {
                if (collapsedDirs.has(fullPath)) collapsedDirs.delete(fullPath);
                else collapsedDirs.add(fullPath);
                await renderFileList();   // it awaits the listing before it rebuilds the rows: focus the new row, not the one about to be replaced
                // The list was rebuilt: a keyboard user keeps their place.
                if (refocus) [...document.querySelectorAll<HTMLElement>('.workspace-dir-row')].find(r => r.dataset.dir === fullPath)?.focus();
            };
            dirRow.onclick = () => toggleDir(false);
            dirRow.tabIndex = 0;
            dirRow.setAttribute('role', 'button');
            dirRow.setAttribute('aria-expanded', String(!isCollapsed));
            dirRow.dataset.dir = fullPath;
            dirRow.addEventListener('keydown', e => {
                if (e.target !== dirRow || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault(); toggleDir(true);
            });
            _makeDirRow(dirRow, subtree, o.copyLabel);

            parentEl.appendChild(dirRow);
            if (!isCollapsed) _renderTreeRows(parentEl, subtree, depth + 1, fullPath + '/', fileOrder, o);
        } else {
            const f = _e.f;
            const basename = f.name.split('/').pop();
            fileOrder.push(f.name);
            const idx = fileOrder.length - 1;

            const row = document.createElement('div');
            row.className = 'workspace-file-row' + (selectedFiles.has(f.name) ? ' ws-selected' : '');
            row.style.paddingLeft = (20 + depth * 16) + 'px';
            row.dataset.filename = f.name;

            const nameEl = document.createElement('span');
            nameEl.className = 'workspace-file-name';
            nameEl.textContent = basename;
            nameEl.dataset.fullname = f.name;
            nameEl.title = f.name;

            row.addEventListener('click', e => {
                if ((e.target as HTMLElement).closest('.workspace-file-actions')) return;
                if (e.shiftKey && o.anchor.get() !== null) {
                    const anchorIdx = fileOrder.indexOf(o.anchor.get());
                    const lo = Math.min(idx, anchorIdx !== -1 ? anchorIdx : idx);
                    const hi = Math.max(idx, anchorIdx !== -1 ? anchorIdx : idx);
                    for (let j = lo; j <= hi; j++) selectedFiles.add(fileOrder[j]);
                } else if (e.ctrlKey || e.metaKey) {
                    selectedFiles.has(f.name) ? selectedFiles.delete(f.name) : selectedFiles.add(f.name);
                } else {
                    selectedFiles.clear();
                    selectedFiles.add(f.name);
                }
                o.anchor.set(f.name);
                updateSelectionUI();
            });
            row.addEventListener('dblclick', e => {
                if ((e.target as HTMLElement).closest('.workspace-file-actions')) return;
                openFileTab(f.name);
            });

            const actions = o.actions(f);
            makeDraggable(row, f.name);
            _attachFileTooltip(row, o.tip(f));
            row.append(nameEl, ..._wsInfoCols(f.size, f.lastModified), actions);
            parentEl.appendChild(row);
        }
    }
}

const _localTree = {
    copyLabel: 'Copy to workspace',
    anchor: { get: () => _localClickAnchorName, set: (n) => { _localClickAnchorName = n; } },
    actions: (f) => {
        const actions = document.createElement('div');
        actions.className = 'workspace-file-actions';
        actions.appendChild(_openButton(f.name));
        const del = document.createElement('button');
        del.className = 'ws-btn ws-btn-del'; del.title = 'Delete'; del.textContent = '×';
        del.onclick = e => { e.stopPropagation(); confirmDeleteFile(f.name); };
        actions.appendChild(del);
        return actions;
    },
    tip: (f) => ({ name: f.name }),
};
const _idbTree = {
    copyLabel: 'Copy to local',
    anchor: { get: () => _idbClickAnchorName, set: (n) => { _idbClickAnchorName = n; } },
    actions: (f) => buildFileActions(f.name),
    tip: (f) => ({ name: f.name, size: f.size, lastModified: f.lastModified }),
};
function renderTree(parentEl, node, depth, pathPrefix, fileOrder = []) { _renderTreeRows(parentEl, node, depth, pathPrefix, fileOrder, _localTree); }

// Opening a file was double-click only: nothing on the row said so, a keyboard could not do it, and a
// double tap on a phone zooms. The same action as a button.
function _openButton(name: string): HTMLButtonElement {
    const b = document.createElement('button');
    b.className = 'ws-btn'; b.title = 'Open (or double-click the row)'; b.textContent = '↗';
    b.setAttribute('aria-label', `Open ${name}`);
    b.onclick = e => { e.stopPropagation(); openFileTab(name); };
    return b;
}

// The ▶ / ↓ / × buttons of a workspace file row. Shared by the Project files list and the
// sidebar Preview entry (playOnly: just the ▶ button, no download / delete).
export function buildFileActions(name: string, opts: { playOnly?: boolean } = {}): HTMLDivElement {
    const actions = document.createElement('div');
    actions.className = 'workspace-file-actions';

    if (/\.html?$/i.test(name)) {
        const play = document.createElement('button');
        play.className = 'ws-btn ws-btn-play'; play.title = 'Open as HTML tab'; play.textContent = '▶';
        play.onclick = async e => {
            e.stopPropagation();
            try { const content = await agentReadFile(name); openArtifactTab(name, content); }
            catch (err) { alert(`Could not open: ${err.message}`); }
        };
        actions.appendChild(play);
    }
    const kind = previewKindOfName(name);
    if (kind) {
        const play = document.createElement('button');
        play.className = 'ws-btn ws-btn-play';
        play.title = { image: 'Preview image', audio: 'Play audio', video: 'Play video', pdf: 'Preview PDF', sheet: 'Preview spreadsheet',
            docx: 'Preview document', odf: 'Preview document', pptx: 'Preview presentation', 'legacy-office': 'Open' }[kind];
        play.textContent = '▶';
        play.onclick = e => { e.stopPropagation(); openFileTab(name); };
        actions.appendChild(play);
    }
    if (/\.py$/i.test(name)) {
        const play = document.createElement('button');
        play.className = 'ws-btn ws-btn-play'; play.title = 'Run Python'; play.textContent = '▶';
        play.onclick = async e => {
            e.stopPropagation();
            play.textContent = '…'; play.disabled = true;
            try {
                const code = await agentReadFile(name);
                const idbRecs = await listWorkspaceFiles();
                const filesDict = Object.create(null);
                for (const rec of idbRecs) filesDict[rec.name] = rec.content;
                openArtifactTab(name, _buildPyRunnerHtml(name, code, filesDict), { isPreview: false });
            } catch (err) { alert(`Run failed: ${err.message}`); }
            finally { play.textContent = '▶'; play.disabled = false; }
        };
        actions.appendChild(play);
    }

    if (opts.playOnly) return actions;

    // ▶ of a previewable file already opens its tab: ↗ would do the same.
    if (!kind) actions.appendChild(_openButton(name));

    const dl = document.createElement('button');
    dl.className = 'ws-btn'; dl.title = 'Download'; dl.textContent = '↓';
    dl.onclick = e => { e.stopPropagation(); downloadFile(name); };

    const del = document.createElement('button');
    del.className = 'ws-btn ws-btn-del'; del.title = 'Delete'; del.textContent = '×';
    del.onclick = e => { e.stopPropagation(); confirmDeleteFile(name); };

    actions.append(dl, del);
    return actions;
}

// ── Size / modified columns and sorting (Workspace and Local Folder lists) ──
type _WsSortKey = 'name' | 'size' | 'time';
let _wsSort: { key: _WsSortKey; dir: 1 | -1 } = (() => {
    try { const v = JSON.parse(localStorage.getItem('fg_ws_sort') || ''); if (['name', 'size', 'time'].includes(v?.key)) return { key: v.key, dir: v.dir === -1 ? -1 : 1 }; } catch {}
    return { key: 'name', dir: 1 };
})();

function _wsSetSort(key: _WsSortKey): void {
    // Name starts ascending; size and modified start with the biggest / newest first.
    _wsSort = _wsSort.key === key ? { key, dir: (_wsSort.dir * -1) as 1 | -1 } : { key, dir: key === 'name' ? 1 : -1 };
    try { localStorage.setItem('fg_ws_sort', JSON.stringify(_wsSort)); } catch {}
    renderFileList();
}

function _fmtWsSize(n?: number): string {
    if (typeof n !== 'number') return '';
    if (n < 1024) return `${n} B`;
    if (n < 1048576) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
    if (n < 1073741824) return `${(n / 1048576).toFixed(n < 10485760 ? 1 : 0)} MB`;
    return `${(n / 1073741824).toFixed(1)} GB`;
}
function _fmtWsTime(ms?: number): string {
    if (!ms) return '';
    const d = new Date(ms), now = new Date();
    const sameYear = d.getFullYear() === now.getFullYear();
    const opts: Intl.DateTimeFormatOptions = sameYear
        ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
        : { year: 'numeric', month: 'short', day: 'numeric' };
    return d.toLocaleString([], opts);
}

// A folder's size is the total of its contents; its timestamp is the newest change inside it.
function _wsAgg(node): { size: number; lastModified: number } {
    if (node._agg) return node._agg;
    let size = 0, lastModified = 0;
    for (const f of node.files) { size += f.size || 0; lastModified = Math.max(lastModified, f.lastModified || 0); }
    for (const sub of node.dirs.values()) { const a = _wsAgg(sub); size += a.size; lastModified = Math.max(lastModified, a.lastModified); }
    return (node._agg = { size, lastModified });
}

// Rank of every entry in the directory order last computed. Ties in a sort keep that order, so
// switching sorts (or re-rendering after a file change) never reshuffles entries that compare equal.
const _wsRank = new Map<string, number>();

type _WsEntry = { kind: 'dir'; name: string; node: any; key: string } | { kind: 'file'; f: any; key: string };

// The entries of one directory in display order. Name sorts keep folders first; size and modified
// rank folders and files together, a folder counting by its contents (see _wsAgg).
function _wsOrder(node, pathPrefix: string): _WsEntry[] {
    const entries: _WsEntry[] = [
        ...[...node.dirs.entries()].map(([name, n]: [string, any]) => ({ kind: 'dir' as const, name, node: n, key: 'd:' + pathPrefix + name })),
        ...node.files.map((f: any) => ({ kind: 'file' as const, f, key: 'f:' + f.name })),
    ];
    const label = (e: _WsEntry) => e.kind === 'dir' ? e.name : e.f.name.split('/').pop() as string;
    const value = (e: _WsEntry) => {
        const a = e.kind === 'dir' ? _wsAgg(e.node) : { size: e.f.size || 0, lastModified: e.f.lastModified || 0 };
        return _wsSort.key === 'size' ? a.size : a.lastModified;
    };
    entries.sort((a, b) => {
        if (_wsSort.key === 'name') {
            if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
            return label(a).localeCompare(label(b)) * _wsSort.dir;
        }
        const d = (value(a) - value(b)) * _wsSort.dir;
        if (d) return d;
        const ra = _wsRank.get(a.key), rb = _wsRank.get(b.key);
        if (ra !== undefined && rb !== undefined && ra !== rb) return ra - rb;
        if ((ra === undefined) !== (rb === undefined)) return ra === undefined ? 1 : -1;
        return label(a).localeCompare(label(b));
    });
    entries.forEach((e, i) => _wsRank.set(e.key, i));
    return entries;
}

function _wsInfoCols(size?: number, lastModified?: number): HTMLElement[] {
    const sz = document.createElement('span');
    sz.className = 'ws-col-size'; sz.textContent = _fmtWsSize(size);
    const tm = document.createElement('span');
    tm.className = 'ws-col-time'; tm.textContent = _fmtWsTime(lastModified);
    if (lastModified) tm.title = new Date(lastModified).toLocaleString();
    return [sz, tm];
}

// Column header row: click Name / Size / Modified to sort; click again to reverse.
function _wsSortHeader(): HTMLElement {
    const row = document.createElement('div');
    row.className = 'ws-sort-hdr';
    for (const [key, label, cls] of [['name', 'Name', 'ws-sort-name'], ['size', 'Size', 'ws-col-size'], ['time', 'Modified', 'ws-col-time']] as [_WsSortKey, string, string][]) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = `ws-sort-btn ${cls}` + (_wsSort.key === key ? ' active' : '');
        b.textContent = label + (_wsSort.key === key ? (_wsSort.dir === 1 ? ' ▲' : ' ▼') : '');
        b.title = `Sort by ${label.toLowerCase()}`;
        b.onclick = () => _wsSetSort(key);
        row.appendChild(b);
    }
    return row;
}

function buildIdbFileTree(idbFiles) {
    const root = { dirs: new Map(), files: [] };
    for (const f of idbFiles) {
        const parts = f.name.split('/');
        let node = root;
        for (let i = 0; i < parts.length - 1; i++) {
            const p = parts[i];
            if (!node.dirs.has(p)) node.dirs.set(p, { dirs: new Map(), files: [] });
            node = node.dirs.get(p);
        }
        node.files.push(f);
    }
    return root;
}

function renderIdbTree(parentEl, node, depth, pathPrefix, fileOrder) { _renderTreeRows(parentEl, node, depth, pathPrefix, fileOrder, _idbTree); }

export async function renderFileList() {
    // Headless (TUI / bench): no browser UI to update — skip the full workspace
    // stat-walk that agentListFiles() would trigger via the NodeFsAdapter.
    // Without this guard the DOMContentLoaded handler stat()s every file in the
    // workspace (including tmp/, which can be 57K files) and blocks the event loop
    // for several seconds immediately after the TUI renders.
    if (_wa) return;
    const listEl = document.getElementById('workspace-file-list');
    if (!listEl) return;

    const allFiles   = await agentListFiles();
    const idbFiles   = allFiles.filter(f => !f.isLocal);
    const localFiles = allFiles.filter(f => f.isLocal);

    const allNames = new Set(allFiles.map(f => f.name));
    for (const n of [...selectedFiles]) if (!allNames.has(n)) selectedFiles.delete(n);

    // Inject selection bar above the columns (created once, persists across re-renders)
    const listWrap = listEl.parentElement;
    if (listWrap && !document.getElementById('ws-selection-bar')) {
        const bar = document.createElement('div');
        bar.id = 'ws-selection-bar';
        bar.className = 'ws-selection-bar';

        const countEl = document.createElement('span');
        countEl.className = 'ws-sel-count';

        const dlBtn = document.createElement('button');
        dlBtn.className = 'ws-sel-btn';
        dlBtn.textContent = '↓ Download';
        dlBtn.onclick = downloadSelected;

        const delBtn = document.createElement('button');
        delBtn.className = 'ws-sel-btn ws-sel-btn-del';
        delBtn.textContent = '× Delete';
        delBtn.onclick = deleteSelected;

        const clearBtn = document.createElement('button');
        clearBtn.className = 'ws-sel-btn ws-sel-btn-clear';
        clearBtn.textContent = '✕ Clear';
        clearBtn.onclick = () => { selectedFiles.clear(); updateSelectionUI(); };

        bar.append(countEl, dlBtn, delBtn, clearBtn);
        listWrap.insertBefore(bar, listEl);
    }

    listEl.innerHTML = '';

    // Columns live in a wrapper so the trash zone can sit BELOW both columns
    // instead of in the seam between them (on portrait phones the trash strip
    // used to intercept cross-column drags and delete the source).
    const colsWrap = document.createElement('div');
    colsWrap.className = 'workspace-cols';

    const idbCol  = document.createElement('div');
    idbCol.className = 'workspace-col';

    const idbHdr  = document.createElement('div');
    idbHdr.className = 'workspace-col-hdr';
    const idbTitle = document.createElement('span');
    idbTitle.textContent = 'Workspace';
    const uploadBtn = document.createElement('button');
    uploadBtn.className = 'ws-col-hdr-btn';
    uploadBtn.textContent = '↑ Files';
    uploadBtn.title = 'Upload files';
    uploadBtn.onclick = () => uploadFiles(false);
    const uploadFolderBtn = document.createElement('button');
    uploadFolderBtn.className = 'ws-col-hdr-btn';
    uploadFolderBtn.textContent = '↑ Folder';
    uploadFolderBtn.title = 'Upload a folder';
    uploadFolderBtn.onclick = () => uploadFiles(true);
    const attachBtn = document.createElement('button');
    attachBtn.className = 'ws-col-hdr-btn';
    attachBtn.textContent = '↑ Attachment';
    attachBtn.title = "Upload from the device's attachment sheet (camera, photos, audio, video)";
    attachBtn.onclick = () => uploadFiles(false, false, true);
    const downloadBtn = document.createElement('button');
    downloadBtn.className = 'ws-col-hdr-btn';
    downloadBtn.textContent = '↓ Download';
    downloadBtn.title = 'Download the whole workspace as a folder (zip)';
    downloadBtn.onclick = () => downloadWorkspaceFolder(downloadBtn);
    uploadBtn.style.marginLeft = 'auto';   // title on the left, the four buttons right-aligned
    idbHdr.append(idbTitle, uploadBtn, uploadFolderBtn, attachBtn, downloadBtn);
    // The Local Folder column is minimized by default so the Workspace gets the whole width; the preference is remembered.
    let localMin = true; try { localMin = localStorage.getItem('fg_local_col_min') !== '0'; } catch {}
    // Rows that are not on screen are not selected: a Delete over a selection the person cannot see removed live folder files (codex R741).
    if (localMin) for (const n of [...selectedFiles]) if (n.startsWith('local/')) selectedFiles.delete(n);
    const setLocalMin = (v: boolean) => { try { localStorage.setItem('fg_local_col_min', v ? '1' : '0'); } catch {} void renderFileList(); };
    if (localMin) {
        const showLocalBtn = document.createElement('button');
        showLocalBtn.className = 'ws-col-hdr-btn';
        showLocalBtn.textContent = '▸ Local Folder';
        showLocalBtn.title = 'Show the Local Folder view';
        showLocalBtn.onclick = () => setLocalMin(false);
        idbHdr.appendChild(showLocalBtn);
    }
    idbCol.appendChild(idbHdr);

    idbCol.appendChild(_wsSortHeader());

    const idbBody = document.createElement('div');
    idbBody.className = 'workspace-col-body';
    setupDropZone(idbBody, true); // accepts drops from local
    setupRubberBand(idbBody);

    if (!idbFiles.length) {
        const empty = document.createElement('div');
        empty.className = 'workspace-empty';
        empty.textContent = 'No files yet. Upload files or ask the agent to create some.';
        idbBody.appendChild(empty);
    } else {
        renderIdbTree(idbBody, buildIdbFileTree(idbFiles), 0, 'ws/', []);
    }

    idbCol.appendChild(idbBody);

    const trashZone = document.createElement('div');
    trashZone.className = 'ws-trash-zone';
    trashZone.textContent = '× Drop to delete';
    setupTrashZone(trashZone);

    colsWrap.appendChild(idbCol);

    const localCol  = document.createElement('div');
    localCol.className = 'workspace-col';

    const localHdr  = document.createElement('div');
    localHdr.className = 'workspace-col-hdr';

    const localTitle = document.createElement('span');
    localTitle.textContent = 'Local Folder';
    localHdr.appendChild(localTitle);

    if (fsaHandle) {
        const folderName = document.createElement('span');
        folderName.className = 'workspace-col-hdr-name';
        folderName.textContent = fsaHandle.name;
        folderName.title = 'Click to change folder';
        folderName.style.cursor = 'pointer';
        folderName.onclick = () => openLocalFolder();
        const closeBtn = document.createElement('button');
        closeBtn.className = 'ws-col-hdr-btn ws-col-hdr-close-btn';
        closeBtn.textContent = '×';
        closeBtn.title = 'Close local folder';
        closeBtn.onclick = () => closeFsaFolder();
        localHdr.append(folderName, closeBtn);
    } else if (pendingFsaHandle) {
        const folderName = document.createElement('span');
        folderName.className = 'workspace-col-hdr-name';
        folderName.textContent = pendingFsaHandle.name;
        folderName.title = pendingFsaHandle.name;
        const reconnBtn = document.createElement('button');
        reconnBtn.className = 'ws-col-hdr-btn';
        reconnBtn.textContent = '↺ Reconnect';
        reconnBtn.onclick = () => reconnectLocalFolder();
        localHdr.append(folderName, reconnBtn);
    } else if (localFiles.length > 0) {
        // Imported snapshot (no live FSA, but IDB has local/ files from a prior import)
        const folderName = document.createElement('span');
        folderName.className = 'workspace-col-hdr-name';
        let savedRoot = ''; try { savedRoot = localStorage.getItem('fg_localsync_folder') || ''; } catch {}
        const firstSeg = savedRoot || localFiles[0].name.replace(/^local\//, '').split('/')[0];
        folderName.textContent = firstSeg || '(imported)';
        folderName.title = `Imported snapshot — ${localFiles.length} file${localFiles.length !== 1 ? 's' : ''}`;
        const clearBtn = document.createElement('button');
        clearBtn.className = 'ws-col-hdr-btn ws-col-hdr-close-btn';
        clearBtn.textContent = '×';
        clearBtn.title = 'Clear imported files from Local Folder';
        clearBtn.onclick = () => clearImportedLocalFiles();
        const mkBtn = (text: string, title: string, fn: () => void) => {
            const b = document.createElement('button');
            b.className = 'ws-col-hdr-btn'; b.textContent = text; b.title = title; b.onclick = fn;
            return b;
        };
        localHdr.append(folderName,
            mkBtn('⇄ Sync', 'Compare this snapshot with the Workspace and choose what to copy', () => openLocalSyncDialog()),
            mkBtn('Export changes', 'Download (or share) a zip of the files changed here since the folder was imported', () => exportLocalChanges()),
            clearBtn);
    } else {
        const openBtn = document.createElement('button');
        openBtn.className = 'ws-col-hdr-btn';
        openBtn.textContent = fsaSupported() ? '+ Open Folder' : '+ Import Folder';
        openBtn.title = fsaSupported()
            ? 'Open a local folder with live read/write sync'
            : 'Import a folder snapshot into the Local Folder panel';
        // Call uploadFiles directly (synchronous) when FSA is unavailable — async
        // wrappers break the trusted user-gesture chain on mobile and the browser
        // silently ignores input.click().
        openBtn.onclick = () => fsaSupported() ? openLocalFolder() : uploadFiles(true, true);
        localHdr.appendChild(openBtn);
    }

    const minLocalBtn = document.createElement('button');
    minLocalBtn.className = 'ws-col-hdr-btn';
    minLocalBtn.textContent = '◂ Minimize';
    minLocalBtn.title = 'Minimize the Local Folder view; the Workspace uses the space';
    minLocalBtn.onclick = () => setLocalMin(true);
    localHdr.appendChild(minLocalBtn);
    localCol.appendChild(localHdr);
    localCol.appendChild(_wsSortHeader());

    const localBody = document.createElement('div');
    localBody.className = 'workspace-col-body';

    if (!fsaHandle && !localFiles.length) {
        const ph = document.createElement('div');
        ph.className = 'workspace-empty';
        ph.textContent = 'No local folder open.';
        localBody.appendChild(ph);
    } else {
        setupDropZone(localBody, false); // accepts drops from IDB (live sync or imported snapshot)
        setupRubberBand(localBody);
        if (!localFiles.length) {
            const empty = document.createElement('div');
            empty.className = 'workspace-empty';
            empty.textContent = 'Folder is empty.';
            localBody.appendChild(empty);
        } else {
            const localFileOrder = [];
            renderTree(localBody, buildFileTree(localFiles), 0, 'local/', localFileOrder);
        }
    }

    localCol.appendChild(localBody);
    if (!localMin) colsWrap.appendChild(localCol);
    listEl.appendChild(colsWrap);
    listEl.appendChild(trashZone);

    updateSelectionUI();
    (window as any).updateRailPreview?.();
}

// The whole Workspace column (not the Local Folder) as one zip; extracting it gives the folder.
async function downloadWorkspaceFolder(btn?: HTMLButtonElement): Promise<void> {
    const label = btn?.textContent ?? '';
    if (btn) { btn.disabled = true; btn.textContent = '…'; }
    try {
        const names = (await agentListFiles()).filter(f => !f.isLocal && !f.name.endsWith('/'));
        if (!names.length) { alert('The workspace has no files to download.'); return; }
        const files: { name: string; data: Uint8Array; mtime?: number }[] = [];
        for (const f of names) files.push({ name: f.name, data: await agentReadFileBytes(f.name), mtime: f.lastModified });
        const { zipFiles } = await import('./workspace-zip.js');
        const zip = await zipFiles(files);
        const base = (document.getElementById('project-name-input') as HTMLInputElement | null)?.value.trim().replace(/[\\/:*?"<>|]+/g, '_') || 'workspace';
        const url = URL.createObjectURL(new Blob([zip as BlobPart], { type: 'application/zip' }));
        const a = Object.assign(document.createElement('a'), { href: url, download: `${base}.zip` });
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
    } catch (e: any) {
        alert(`Download failed: ${e.message}`);
    } finally {
        if (btn) { btn.disabled = false; btn.textContent = label; }
    }
}

async function downloadFile(name) {
    try {
        const rec = await readWorkspaceRecord(name) ?? (() => { throw new Error(`File not found: ${name}`); })();   // a local/ file lives in the folder, not the store (T1)
        let blob: Blob;
        if (rec.encoding === 'base64') {
            const mime = mimeOfName(name);
            blob = new Blob([_base64ToUint8(rec.content)], { type: mime });
        } else {
            blob = new Blob([rec.content], { type: 'text/plain;charset=utf-8' });
        }
        const url = URL.createObjectURL(blob);
        const a   = Object.assign(document.createElement('a'), { href: url, download: name.replace(/^local\//, '') });
        document.body.appendChild(a); a.click(); document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 10_000);   // a synchronous revoke cancels the download in Firefox (codex R344)
    } catch (e) {
        alert(`Download failed: ${e.message}`);
    }
}

async function confirmDeleteFile(name) {
    try {
        await agentDeleteFile(name);
    } catch (e) {
        alert(`Delete failed: ${e.message}`);
        console.error('[workspace] delete error:', name, e);
    }
}

const UPLOAD_MAX_FILES  = 500;
const UPLOAD_READ_MS    = 20_000; // per file: an online-only iCloud file may never arrive
const UPLOAD_MAX_BYTES  = 10 * 1024 * 1024; // 10 MB per file

// asLocal=true: write files under "local/" prefix so they appear in the Local Folder column.
// deviceAttach: offer only what a phone's attachment sheet is for (camera, photos, audio, video).
let _uploadInput: HTMLInputElement | null = null;

function uploadFiles(folder = false, asLocal = false, deviceAttach = false) {
    _uploadInput?.remove();
    const input = _uploadInput = document.createElement('input');
    input.type     = 'file';
    input.multiple = true;
    input.style.display = 'none';
    if (folder) {
        input.webkitdirectory = true;
    } else if (deviceAttach) {
        input.accept = 'image/*,audio/*,video/*';
    }
    // No `accept` filter: with none, phones and tablets offer their full attachment sheet (Photo
    // Library, Take Photo, Files) and desktops show every file type.
    // Must be in the DOM before .click() — mobile browsers ignore detached inputs
    document.body.appendChild(input);
    input.onchange = async () => {
        input.remove(); if (_uploadInput === input) _uploadInput = null;
        const allFiles = Array.from(input.files || []);

        // iCloud leaves a hidden `.name.icloud` stub for a file that is not on the device yet: it is not imported (a placeholder is not the file),
        // and it is counted so the person is told to download it.
        let stubs = 0;
        const tooLarge: string[] = [];
        // Filter out skip-dirs and oversized files before touching IDB.
        const files = allFiles.filter(f => {
            const rel  = f.webkitRelativePath || f.name;
            const segs = rel.split('/');
            // Any directory segment in the skip-list → drop the file.
            // Below the picked folder: webkitRelativePath starts with its name, and picking `out` itself must not skip everything in it (review of fe38c85).
            if (segs.slice(1, -1).some(s => BROWSER_FOLDER_SKIP_DIRS.has(s) || s.startsWith('.'))) return false;
            if (f.name === '.DS_Store') return false;
            if (/^\..+\.icloud$/.test(f.name)) { stubs++; return false; }
            if (f.size > UPLOAD_MAX_BYTES) {
                console.warn(`[workspace] skipping large file: ${rel} (${(f.size/1024/1024).toFixed(1)} MB)`);
                tooLarge.push(rel);
                return false;
            }
            return true;
        });

        const skipped = allFiles.length - files.length;
        const toImport = files.slice(0, UPLOAD_MAX_FILES);
        if (toImport.length !== files.length) {
            console.warn(`[workspace] capped import at ${UPLOAD_MAX_FILES} of ${files.length} files (${skipped} filtered by dir/size)`);
        }
        // Files left out by the size or count cap were only logged to the console: the import looked complete (codex R201).
        const overCap = files.length - toImport.length;
        const _list = (names: string[]) => names.slice(0, 8).join('\n') + (names.length > 8 ? `\n…and ${names.length - 8} more` : '');
        const reportNotDownloaded = (unreadable: string[]) => {
            const parts: string[] = [];
            if (unreadable.length || stubs) {
                const list = _list(unreadable);
                parts.push(`${unreadable.length + stubs} file${unreadable.length + stubs === 1 ? ' was' : 's were'} not imported because iCloud has not downloaded ${unreadable.length + stubs === 1 ? 'it' : 'them'} to this device.\n`
                    + `In Files, long-press the folder and choose Download Now (Finder: Download Now), then import again.${list ? '\n\n' + list : ''}`);
            }
            if (tooLarge.length) parts.push(`${tooLarge.length} file${tooLarge.length === 1 ? ' was' : 's were'} not imported because ${tooLarge.length === 1 ? 'it is' : 'they are'} larger than ${UPLOAD_MAX_BYTES / 1024 / 1024} MB:\n${_list(tooLarge)}`);
            if (overCap) parts.push(`Only the first ${UPLOAD_MAX_FILES} files were selected for import (any that could not be read are named above); ${overCap} more ${overCap === 1 ? 'was' : 'were'} left out. Import a smaller folder to get the rest.`);
            if (parts.length) alert(parts.join('\n\n'));
        };
        if (toImport.length === 0) {
            console.warn('[workspace] no importable files after filtering');
            reportNotDownloaded([]);
            return;
        }

        // Process in batches of 20, yielding to the UI between batches.
        const BATCH = 20;
        const readHashes = new Map<string, string>();      // folder path → hash of the bytes just read from it
        const unreadable: string[] = [];
        const relOf = (f: File) => {
            const r = f.webkitRelativePath || f.name;
            // A Local Folder is addressed from the folder's root (as with a live folder): drop the picked folder's own name.
            return asLocal && folder && r.includes('/') ? r.slice(r.indexOf('/') + 1) : r;
        };
        if (asLocal && folder) {
            const root = (toImport[0].webkitRelativePath || '').split('/')[0];
            if (root) try {
                // Another folder is not the one the agreement and the import hashes were made with: start from "nothing agreed" (conflicts keep both).
                const prevRoot = localStorage.getItem('fg_localsync_folder');
                if (prevRoot && prevRoot !== root) {
                    localStorage.removeItem(_LS_BASE); localStorage.removeItem(_LS_IMPORTED);
                    await _clearBaseTexts('folder');
                }
                localStorage.setItem('fg_localsync_folder', root);
            } catch {}
        }
        const prevImported = asLocal ? _lsGet(_LS_IMPORTED) : {};
        const takenNames = asLocal ? new Set((await listWorkspaceFilesMetaOnly()).map((f: any) => f.name as string)) : new Set<string>();
        for (let i = 0; i < toImport.length; i++) {
            const file = toImport[i];
            const rel  = relOf(file);
            // Prefix with "local/" so files appear in the Local Folder column
            const path = asLocal ? 'local/' + rel : rel;
            try {
                // Photos, audio and video from a device picker can carry an extension the binary list
                // lacks (.heic, .m4a …): reading those as text would corrupt them.
                const bytes = await _readBytesWithin(file, UPLOAD_READ_MS);
                let content: string, encoding: 'base64' | null = null;
                if (_isBinaryExt(path) || (/^(image|audio|video)\//.test(file.type) && file.type !== 'image/svg+xml')) {
                    content = _uint8ToBase64(bytes); encoding = 'base64';
                } else {
                    const text = decodeTextBytes(bytes);
                    if (text !== null) content = text; else { content = _uint8ToBase64(bytes); encoding = 'base64'; }
                }
                const inHash = hashContent((encoding || '') + '|' + content);
                let target = path, targetRel = rel, write = true;
                if (asLocal) {
                    // An edit waiting to be exported is the only copy of that edit: the folder's version must not replace it before the sync can offer both.
                    const cur = takenNames.has(path) ? await readWorkspaceFile(path) : null;
                    const curHash = cur ? hashContent((cur.encoding || '') + '|' + (cur.content || '')) : null;
                    const pending = curHash !== null && prevImported[rel] !== undefined && curHash !== prevImported[rel];
                    if (pending && curHash !== inHash) {
                        if (inHash === prevImported[rel]) write = false;                       // the folder is as imported: the edit stays, still to be exported
                        else {                                                                  // edited on both sides: the folder's version comes in beside it
                            targetRel = keepBothName(rel, n => takenNames.has('local/' + n), 'folder'); target = 'local/' + targetRel;
                            readHashes.set(rel, inHash);
                        }
                    }
                }
                if (write) { await writeWorkspaceFile(target, content, null, encoding); takenNames.add(target); }
                readHashes.set(targetRel, inHash);
            } catch (e) {
                console.error('[workspace] upload error:', path, e);
                unreadable.push(rel);
            }
            // Yield every BATCH files so the UI thread stays responsive.
            if ((i + 1) % BATCH === 0) await new Promise<void>(r => setTimeout(r, 0));
        }
        if (asLocal) {
            _hasImportedLocal = true;
            try { await _afterLocalImport(readHashes, new Set(allFiles.map(relOf))); } catch (e) { console.warn('[workspace] post-import bookkeeping failed:', e); }
        }
        await renderFileList();
        reportNotDownloaded(unreadable);
        // Merge on import: when the folder brought files that are new or differ from the Workspace's, show the diff.
        if (asLocal) openLocalSyncDialog({ onlyIfIncoming: true }).catch(() => {});
    };
    input.click();
}


function initDragAndDrop() {
    const panel   = document.getElementById('workspace-panel');
    const overlay = document.getElementById('ws-drop-overlay');
    if (!panel || !overlay) return;

    let dragCounter = 0;

    panel.addEventListener('dragenter', e => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        dragCounter++;
        overlay.classList.add('active');
    });

    panel.addEventListener('dragleave', () => {
        dragCounter--;
        if (dragCounter <= 0) { dragCounter = 0; overlay.classList.remove('active'); }
    });

    panel.addEventListener('dragover', e => {
        if (!e.dataTransfer?.types?.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
    });

    panel.addEventListener('drop', async e => {
        e.preventDefault();
        dragCounter = 0;
        overlay.classList.remove('active');

        // Collect all file entries recursively (handles both files and folders).
        const readEntry = (entry, prefix = '') => new Promise<any>(resolve => {
            if (entry.isFile) {
                entry.file(f => resolve([{ path: prefix + f.name, file: f }]), () => resolve([]));
            } else if (entry.isDirectory) {
                const reader = entry.createReader();
                const entries = [];
                const readAll = () => reader.readEntries(batch => {
                    if (!batch.length) {
                        Promise.all(entries.map(e2 => readEntry(e2, prefix + entry.name + '/')))
                            .then(nested => resolve(nested.flat()));
                    } else {
                        entries.push(...batch);
                        readAll();
                    }
                }, () => resolve([]));
                readAll();
            } else {
                resolve([]);
            }
        });

        let collected: { path: string; file: File }[] = [];
        if (e.dataTransfer.items) {
            const entryPromises = [];
            for (const item of e.dataTransfer.items) {
                const entry = item.webkitGetAsEntry?.();
                if (entry) entryPromises.push(readEntry(entry));
            }
            collected = (await Promise.all(entryPromises)).flat();
        }
        // Fall back to flat files list if no entries found (e.g. unsupported browser)
        if (!collected.length) {
            collected = Array.from(e.dataTransfer.files || []).map(f => ({ path: f.name, file: f }));
        }

        // A dropped folder can hold a whole dependency tree or repository: git metadata and node_modules are skipped, and the count and size are capped.
        const DROP_MAX_FILES = 2000, DROP_MAX_BYTES = 200 * 1024 * 1024;
        let dropBytes = 0, dropFiles = 0, dropSkipped = 0;
        for (const { path, file } of collected) {
            try {
                if (path.split(/[\\/]+/).some((seg: string) => seg === 'node_modules' || seg.toLowerCase() === '.git')) { dropSkipped++; continue; }
                if (dropFiles >= DROP_MAX_FILES || (dropBytes += file.size || 0) > DROP_MAX_BYTES) { dropSkipped++; continue; }
                dropFiles++;
                if (_isBinaryExt(path)) {
                    const buf     = await file.arrayBuffer();
                    const content = _uint8ToBase64(new Uint8Array(buf));
                    await writeWorkspaceFile(path, content, null, 'base64');
                } else {
                    await _storeUploadedText(path, file);
                }
            } catch (err) {
                console.error('[workspace] drop error:', path, err);
            }
        }
        if (dropSkipped) console.warn(`[workspace] drop: ${dropSkipped} file(s) skipped (.git, node_modules, or past ${DROP_MAX_FILES} files / ${DROP_MAX_BYTES >> 20} MB)`);
        if (collected.length) await renderFileList();
    });
}



document.addEventListener('DOMContentLoaded', async () => {
    // Headless (TUI / bench): _wa is the NodeFsAdapter — no browser UI to init.
    // Skip initDB (IndexedDB unused when SQLite/node-sqlite is the real store),
    // tryRestoreLocalFolder (requires showDirectoryPicker — never available headless),
    // renderFileList (already guarded, but cheap to skip the whole path), and
    // initDragAndDrop (attaches mouse/touch event handlers to stub JSDOM elements).
    if (_wa) return;
    await initDB();
    await tryRestoreLocalFolder(); // renders file list (with Reconnect if needed)
    if (!fsaHandle && !pendingFsaHandle) await renderFileList();
    initDragAndDrop();
});

document.addEventListener('keydown', e => {
    if (e.key !== 'Delete') return;
    const tag = document.activeElement?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || (document.activeElement as HTMLElement)?.isContentEditable) return;
    if (!selectedFiles.size) return;
    // Only where the person can see the files: Delete pressed on another tab (Settings, the chat) removed a selection that was out of sight (codex M22).
    if (!document.getElementById('workspace-file-list')?.getClientRects().length) return;
    e.preventDefault();
    deleteSelected();
});

// ── Project save / load / export / import ─────────────────────────────────

// The id a saved project is stored under. Letters and digits of any script count: reducing the name to a-z0-9 gave every
// Persian, Japanese or Hindi project name the same id, so saving one replaced another.
function _projectSlug(name) {
    return (name || 'project').toLowerCase().normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '') || 'project';
}

// The localStorage keys that belong to a project's chats. Anything else (settings, API keys,
// role bodies that run as JavaScript) is out of project scope.
function _isProjectChatKey(k: string): boolean {
    return k === 'fg_chat_list' || k === 'fg_active_chat' || k.startsWith('fg_chat_') || k.startsWith('fg_draft_');
}

// A chat's rendered-message HTML. The app writes it from its own DOM, but a project file is
// external input, so it is never restored: the view is rebuilt from the validated history.
const _isChatHtmlSnapshot = (k: string) => /^fg_chat_.+_msgs$/.test(k);

function _chatKeys() {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && _isProjectChatKey(k)) keys.push(k);
    }
    return keys;
}

// A backup taken while a turn runs read the files first and the chats after, so a file the turn wrote in between was missing from the files
// while the chat in the same backup described it (codex R319). Save and Export wait for an idle moment instead.
function _busyRefusesBackup(what: string): boolean {
    if (typeof aiBusy !== 'function' || !aiBusy()) return false;
    alert(`An AI task is running. Stop it, or let it finish, before you ${what}: the files and the chats of a backup must be from the same moment.`);
    return true;
}

// The chats' workspace snapshots (what the Chats tab resets the workspace to), for a project archive. Each chat's chain goes in whole or not at all: it is
// deltas from its first snapshot, so a part of it replays to nothing. Recent chats first, up to a budget, so an archive stays small enough to import (the
// import refuses more than 256 MB) and to build on a low-memory device. Only the workspace part goes in: the Local Folder's files are not in an archive, and a
// snapshot that named the folder would, at a restore, delete the files of a folder it knows nothing about.
const PROJECT_CKPT_MAX_BYTES = 48 * 1024 * 1024;
async function _collectCheckpoints(chats: any[]): Promise<{ records: any[]; omitted: string[] }> {
    const records: any[] = [], omitted: string[] = [];
    let bytes = 0;
    for (const c of [...chats].sort((a, b) => (b.lastAt || 0) - (a.lastAt || 0))) {
        let chain: any[];
        try { chain = await _getCkptsForChat(c.id); } catch { omitted.push(String(c.name || c.id)); continue; }
        if (!chain.length) continue;
        const slim = chain.map(r => ({ chatId: r.chatId, ckptId: r.ckptId, ts: r.ts, idbDelta: r.idbDelta, idbHashes: r.idbHashes }));
        const size = slim.reduce((n, r) => n + r.idbDelta.reduce((m: number, f: any) => m + f.name.length + (f.content?.length ?? 0) + 32, 0) + Object.keys(r.idbHashes ?? {}).length * 80, 0);   // the hashes of every file count too
        if (bytes + size > PROJECT_CKPT_MAX_BYTES) { omitted.push(String(c.name || c.id)); continue; }
        bytes += size;
        records.push(...slim);
    }
    return { records, omitted };
}

async function _collectProjectData(name, opts: { checkpoints?: boolean } = {}) {
    const wsFiles = await listWorkspaceFiles();
    const chatData = {};
    for (const k of _chatKeys()) chatData[k] = localStorage.getItem(k);
    // localStorage caches only the most recent chats' history — read the rest from IndexedDB.
    const unreadableChats: string[] = [];
    if (typeof getChatList === 'function' && typeof sessionLoadHistory === 'function') {
        for (const c of getChatList()) {
            const k = `fg_chat_${c.id}_oh`;
            let h: any[] | null;
            try {
                if (typeof sessionLoadHistoryStrict !== 'function') h = await sessionLoadHistory(c.id);
                else { try { h = await sessionLoadHistoryStrict(c.id); } catch { h = await sessionLoadHistoryStrict(c.id); } }   // one more try: a failed read is often a moment, not a state
            }
            catch { h = null; if (chatData[k] == null) unreadableChats.push(String(c.name || c.id)); }   // no cached copy and the store would not answer: this chat's history is not in the backup
            if (!h?.length) continue;
            // A cached copy may be a trimmed snapshot of the stored history; keep the longer one.
            // The cache is kept only when it is newer than the stored copy (its last save was not acknowledged by the store): comparing lengths picked the
            // older, longer history after a rewind, or the old answer after an edit (codex R15-001).
            if (chatData[k] != null && (window as any).chatCacheIsNewer?.(c.id)) continue;
            chatData[k] = JSON.stringify(h);
        }
    }
    const snaps = opts.checkpoints && typeof getChatList === 'function' ? await _collectCheckpoints(getChatList()) : null;
    return {
        fg_project: '1.0',
        id: _projectSlug(name),
        name: name || 'Project',
        savedAt: new Date().toISOString(),
        localFolderName: fsaHandle ? fsaHandle.name : null,
        workspace: wsFiles.map(f => ({ name: f.name, content: f.content, lastModified: f.lastModified, encoding: f.encoding || null })),
        chatData,
        ...(snaps ? { checkpoints: snaps.records } : {}),
        unreadableChats,
        checkpointsOmitted: snaps?.omitted ?? [],
    };
}

/** A backup must say what it does not hold: chats whose stored history could not be read (and that have no cached copy) are not in it, and restoring it would empty them;
 *  chats whose workspace snapshots did not fit keep their messages but lose the Start/End reset. */
function _confirmCompleteBackup(data: any): boolean {
    const unreadable: string[] = data.unreadableChats || [], noSnaps: string[] = data.checkpointsOmitted || [];
    delete data.unreadableChats; delete data.checkpointsOmitted;
    const list = (a: string[]) => `${a.slice(0, 8).join('\n')}${a.length > 8 ? '\n…' : ''}`;
    const parts: string[] = [];
    if (unreadable.length) parts.push(`The saved history of ${unreadable.length} chat${unreadable.length === 1 ? '' : 's'} could not be read, so ${unreadable.length === 1 ? 'it' : 'they'} will NOT be in this backup (restoring it would leave ${unreadable.length === 1 ? 'that chat' : 'those chats'} empty):\n\n${list(unreadable)}`);
    if (noSnaps.length) parts.push(`The workspace snapshots of ${noSnaps.length} chat${noSnaps.length === 1 ? '' : 's'} will NOT be in this backup (too large for it, or unreadable); ${noSnaps.length === 1 ? 'that chat keeps' : 'those chats keep'} the messages:\n\n${list(noSnaps)}`);
    if (!parts.length) return true;
    return confirm(`${parts.join('\n\n')}\n\nSave the backup anyway? Cancel keeps things as they are so you can try again.`);
}

async function _idbPutProject(data) {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        // Resolved when the transaction has committed, not when the request was queued: an abort after that (quota) left the old backup while the
        // caller said "Saved" (codex R17-001).
        const tx = db.transaction(PROJ_STORE, 'readwrite');
        tx.objectStore(PROJ_STORE).put(data);
        tx.oncomplete = () => resolve();
        tx.onabort    = () => reject(tx.error ?? new Error('The project could not be saved (storage full?)'));
        tx.onerror    = () => { /* the abort that follows rejects */ };
    });
}

async function _idbGetAllProjects() {
    await ensureDB();
    return new Promise<any>((resolve, reject) => {
        const req = db.transaction(PROJ_STORE, 'readonly').objectStore(PROJ_STORE).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror   = () => reject(req.error);
    });
}

async function _idbGetProject(id) {
    await ensureDB();
    return new Promise<any>((resolve, reject) => {
        const req = db.transaction(PROJ_STORE, 'readonly').objectStore(PROJ_STORE).get(id);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror   = () => reject(req.error);
    });
}

async function _idbDeleteProject(id) {
    await ensureDB();
    return new Promise<void>((resolve, reject) => {
        const tx = db.transaction(PROJ_STORE, 'readwrite');
        tx.objectStore(PROJ_STORE).delete(id);
        tx.oncomplete = () => resolve();   // committed, not just queued (T1)
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
    });
}

async function _gzipJson(obj) {
    const bytes = new TextEncoder().encode(JSON.stringify(obj));
    if (typeof CompressionStream === 'undefined') return null;
    const cs = new CompressionStream('gzip');
    const writer = cs.writable.getWriter();
    // Start draining the readable side before writing — avoids backpressure deadlock on large payloads
    const outPromise = new Response(cs.readable).arrayBuffer();
    await writer.write(bytes);
    await writer.close();
    return outPromise;
}

const PROJECT_JSON_MAX_BYTES = 256 * 1024 * 1024;
async function _gunzipToJson(buffer) {
    if (typeof DecompressionStream === 'undefined') {
        // Older Safari/iPad: no native streams, decode in JS.
        return JSON.parse(new TextDecoder().decode(gunzipSync(new Uint8Array(buffer))));
    }
    const ds = new DecompressionStream('gzip');
    const writer = ds.writable.getWriter();
    const textPromise = readTextCapped(new Response(ds.readable), PROJECT_JSON_MAX_BYTES, () => new Error('The compressed project file expands to more than 256 MB.'));   // a few KB of gzip can expand to gigabytes
    // Damaged data rejects the writer's promises and the reader's together. Each rejection must be observed or the
    // browser reports an unhandled one; the reader's carries the cause, so it is the one awaited.
    textPromise.catch(() => {});
    writer.write(new Uint8Array(buffer)).catch(() => {});
    writer.close().catch(() => {});
    let text: string;
    try { text = await textPromise; }
    catch (e: any) { if (/expands to more than/.test(e?.message)) throw e; throw new Error('The compressed project file is damaged and cannot be read.'); }
    return JSON.parse(text);
}

const _DOCUMENT_LIBRARY_FILE = { pdfjsLib: 'vendor/pdf.min.js', mammoth: 'vendor/mammoth.browser.min.js', XLSX: 'vendor/xlsx.full.min.js' } as const;
async function _documentLibrary(name: 'pdfjsLib' | 'mammoth' | 'XLSX', selector: string): Promise<any> {
    const value = () => (globalThis as any)[name];
    if (value()) return value();
    let script = document.querySelector(selector) as HTMLScriptElement | null;
    // A reader whose download failed is fetched again: its failed element would stay failed for the life of the page, so
    // "check the connection and attach again" could never work without a reload.
    if (script?.dataset.loadFailed) {
        const fresh = document.createElement('script');
        for (const a of ['src', 'integrity', 'crossorigin']) { const v = script.getAttribute(a); if (v != null) fresh.setAttribute(a, v); }
        fresh.async = true;
        fresh.onerror = () => { fresh.dataset.loadFailed = '1'; };
        script.replaceWith(fresh);
        script = fresh;
    }
    // Not in index.html any more: the three readers (about 2 MB between them) are fetched when a document first needs one, not by every visitor (ZE38 F11).
    if (!script) {
        script = document.createElement('script');
        script.async = true;
        script.src = new URL(_DOCUMENT_LIBRARY_FILE[name], document.baseURI).href;
        script.onerror = () => { script!.dataset.loadFailed = '1'; };
        document.head.appendChild(script);
    }
    await new Promise<void>((resolve, reject) => {
        const clean = () => { clearTimeout(timer); script.removeEventListener('load', loaded); script.removeEventListener('error', failed); };
        const loaded = () => { clean(); if (value()) resolve(); else { script!.dataset.loadFailed = '1'; reject(new Error(`${name} document reader is unavailable`)); } };   // marked failed like a download error, so the next attach fetches it again instead of waiting for a load that already fired (codex M02)
        const failed = () => { clean(); script!.dataset.loadFailed = '1'; reject(new Error(`${name} document reader could not load; check the connection and attach again`)); };
        const timer = setTimeout(() => { clean(); reject(new Error(`${name} document reader did not load within 20 seconds`)); }, 20_000);
        script.addEventListener('load', loaded, { once: true });
        script.addEventListener('error', failed, { once: true });
        if (value()) loaded();
    });
    return value();
}

// Strict document extraction for attachments: failures must be visible, not a
// filename-only placeholder that looks like successful model input.
export async function extractDocumentText(name: string, base64Content: string): Promise<string> {
    const bytes = _base64ToUint8(base64Content);
    const ext = _extOf(name);
    if (ext === '.pdf') {
        const lib = await _documentLibrary('pdfjsLib', 'script[src*="vendor/pdf.min"]');
        if (!lib.GlobalWorkerOptions.workerSrc)
            lib.GlobalWorkerOptions.workerSrc = new URL('vendor/pdf.worker.min.js', document.baseURI).href;
        const task = lib.getDocument({ data: bytes, isEvalSupported: false });
        let pdf: any;
        try {
            pdf = await task.promise;
            const pages: string[] = [];
            let chars = 0;
            for (let i = 1; i <= pdf.numPages; i++) {
                const page = await pdf.getPage(i);
                try {
                    const tc = await page.getTextContent();
                    const text = tc.items.map(it => it.str || '').join(' ');
                    pages.push(text); chars += text.length;
                } finally { page.cleanup?.(); }
                if (chars >= 50_000) { pages.push('[Remaining pages omitted: attachment text limit]'); break; }
            }
            return pages.join('\n\n');
        } finally { if (pdf) await pdf.destroy(); else await task.destroy?.(); }
    }
    if (ext === '.docx') {
        // Read word/document.xml directly (line breaks kept); mammoth is the fallback for what that cannot read.
        try { const text = docxText(bytes); if (text.trim()) return text; } catch { /* not a package we can read */ }
        const lib = await _documentLibrary('mammoth', 'script[src*="mammoth"]');
        return (await lib.extractRawText({ arrayBuffer: bytes.buffer })).value;
    }
    if (['.xlsx', '.xls', '.ods'].includes(ext)) {
        const lib = await _documentLibrary('XLSX', 'script[src*="xlsx"]');
        const wb = lib.read(await fixXlsxCharRefs(bytes), { type: 'array' });
        return wb.SheetNames.map(sn => `Sheet: ${sn}\n${lib.utils.sheet_to_csv(wb.Sheets[sn])}`).join('\n\n');
    }
    if (ext === '.pptx') {
        const text = pptxSlides(bytes).map((t, i) => `Slide ${i + 1}\n${t}`).join('\n\n');
        return text;
    }
    if (ext === '.odt' || ext === '.odp') return odfText(bytes);
    throw new Error(`Text extraction is not supported for ${ext || 'this document type'}`);
}
async function _extractDocText(name, base64Content) {
    try { return await extractDocumentText(name, base64Content); }
    catch (error) { return `[Document extraction failed for ${name}: ${error.message}]`; }
}


// A workspace snapshot from a project file, cut down to the fields a snapshot has and checked: a restore replays it into the workspace, so a name that
// leaves the workspace or content that is not text must not get in, and the Local Folder part (a restore would delete files in it) is never taken from a file.
function _importedCheckpoint(r: any, i: number): any {
    const bad = (why: string) => new Error(`Workspace snapshot ${i + 1} ${why}, so nothing was imported.`);
    if (!r || typeof r !== 'object') throw bad('is not a snapshot');
    if (typeof r.chatId !== 'string' || !r.chatId || typeof r.ckptId !== 'string' || !r.ckptId) throw bad('has no chat or id');
    if (typeof r.ts !== 'number' || !Number.isFinite(r.ts)) throw bad('has no time');
    if (!Array.isArray(r.idbDelta)) throw bad('has no file list');
    const idbDelta = r.idbDelta.map((f: any) => {
        if (!f || typeof f.name !== 'string' || !f.name.trim() || /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(f.name)) throw bad('names a file outside the workspace');
        _refuseGitMetadata(f.name, 'Import');   // a snapshot restore writes these files: no hook or config through it either
        if (f.op !== 'add' && f.op !== 'modify' && f.op !== 'delete') throw bad(`has an unknown change for "${f.name}"`);
        if (f.op === 'delete' ? f.content !== null : typeof f.content !== 'string') throw bad(`has no text for "${f.name}"`);
        if (f.encoding != null && f.encoding !== 'base64') throw bad(`has an unknown encoding for "${f.name}"`);
        return { name: f.name, content: f.content, op: f.op, ...(f.encoding ? { encoding: f.encoding } : {}) };
    });
    // Only used to tell a changed file from an unchanged one at the next snapshot: a missing or damaged map costs one full delta, never a wrong restore.
    const idbHashes = Object.fromEntries(Object.entries(r.idbHashes && typeof r.idbHashes === 'object' ? r.idbHashes : {}).filter(([, h]) => typeof h === 'string'));
    return { id: `${r.chatId}/${r.ckptId}`, chatId: r.chatId, ckptId: r.ckptId, ts: r.ts, idbDelta, localDelta: [], idbHashes, localHashes: {} };
}

// A project file is checked completely before anything is replaced: the restore clears the workspace
// first, so a structure that fails halfway used to leave the user with neither project.
export function validateProjectData(data: any): void {
    if (!data || typeof data !== 'object') throw new Error('The file is not a project.');
    if (data.workspace !== undefined && !Array.isArray(data.workspace))
        throw new Error('The project\'s workspace must be a list of files.');
    for (const [i, f] of (data.workspace || []).entries()) {
        if (!f || typeof f !== 'object') throw new Error(`Workspace entry ${i + 1} is not a file.`);
        if (typeof f.name !== 'string' || !f.name.trim()) throw new Error(`Workspace entry ${i + 1} has no file name.`);
        // A name with a `..` segment cannot be addressed by any file operation (they canonicalise it): the record would sit in the store unreadable (codex R820).
        // Backslashes count as separators too: workspace lookups turn them into slashes (review of a15a727).
        if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(f.name)) throw new Error(`Workspace file "${f.name}" has a path that leaves the workspace.`);
        // Git metadata is off limits to every other write path; an imported project must not plant a hook (.git/hooks/*) or config that the next git command runs.
        _refuseGitMetadata(f.name, 'Import');
        if (typeof f.content !== 'string') throw new Error(`Workspace file "${f.name}" has no text content.`);
        if (f.encoding != null && f.encoding !== 'base64') throw new Error(`Workspace file "${f.name}" has an unknown encoding.`);
    }
    if (data.checkpoints !== undefined && !Array.isArray(data.checkpoints)) throw new Error('The project\'s workspace snapshots must be a list.');
    for (const [i, r] of (data.checkpoints || []).entries()) _importedCheckpoint(r, i);
    if (data.chatData !== undefined && (data.chatData === null || typeof data.chatData !== 'object' || Array.isArray(data.chatData)))
        throw new Error('The project\'s chat data is not valid.');
    // The chat list and every chat's history are parsed here, before anything is replaced: a corrupt one found afterwards left the new workspace in and the old chats
    // gone, or an emptied conversation without a word (codex R97).
    for (const [k, v] of Object.entries(data.chatData || {})) {
        const isList = k === 'fg_chat_list', isHistory = /^fg_chat_.+_oh$/.test(k);
        if (!isList && !isHistory) continue;
        // Skipped, a non-string list read as "no chats": the restore then deleted every chat the person had (codex R538, R539).
        if (typeof v !== 'string') throw new Error(`The project's ${isList ? 'chat list' : `history of chat "${k.slice(8, -3)}"`} is not text, so nothing was imported.`);
        let parsed: unknown;
        try { parsed = JSON.parse(v); } catch { throw new Error(`The project's ${isList ? 'chat list' : `history of chat "${k.slice(8, -3)}"`} is damaged (not valid JSON), so nothing was imported.`); }
        if (!Array.isArray(parsed)) throw new Error(`The project's ${isList ? 'chat list' : `history of chat "${k.slice(8, -3)}"`} is not a list, so nothing was imported.`);
        if (isList && parsed.some((c: any) => !c || typeof c !== 'object' || typeof c.id !== 'string')) throw new Error('The project\'s chat list has an entry without an id, so nothing was imported.');
    }
}

// A running turn belongs to the project being replaced: its tool calls would write into the imported
// workspace and its messages into the imported chat. Stop it and wait for it to wind down first.
async function _stopTurnsBeforeReplace(): Promise<boolean> {
    return (await (window as any).stopTurnAndWait?.()) !== false;
}

// Bumped when a project is cleared or replaced. A write that started before that must not land afterwards: it would
// put the old project's file into the new one (agentWriteFile checks it just before it commits).
let _workspaceGeneration = 0;

// What belongs to the project that is being cleared or replaced: messages queued behind the stopped turn, the text typed
// in the composer (which createNewChat would save again under the old chat), its attachments, and the open editors
// with their unsaved buffers. The user has already confirmed the operation, so none of it asks again.
function _discardProjectUiState(): void {
    const w = window as any;
    w.msgQueue?.clear?.();
    const input = document.getElementById('agent-input');
    if (input) w._setInputText?.(input, '');
    w.clearImageAttachments?.(); w.clearParkedAttachments?.();
    w.closeAllFileTabs?.();
}

async function _restoreProjectData(data) {
    validateProjectData(data);
    if (!(await _stopTurnsBeforeReplace())) throw new Error('Import cancelled: Autopilot is still running.');
    // The new workspace replaces the old one in ONE transaction: the clear and every file commit together, or the old workspace stays exactly as it was
    // (the clear was its own transaction, then one per file: a failure part-way left the new project half in and the old one gone, and an aborted
    // clear was taken for a successful one: codex R30-001, opencode §10). Before anything else is touched, so a failure leaves the page as it was.
    // The workspace snapshots in the same transaction: those of the chats the file lists replace those chats' own. A file from before snapshots were exported has none, and
    // the snapshots here stay as they were.
    const importedChats = new Set<string>((JSON.parse(data.chatData?.fg_chat_list ?? '[]') as any[]).map(c => c.id));
    const checkpoints = (data.checkpoints || []).map(_importedCheckpoint).filter((r: any) => importedChats.has(r.chatId));
    await applyWorkspaceBatch((data.workspace || []).map((f: any) => ({ name: f.name, content: f.content, encoding: f.encoding || null, lastModified: f.lastModified })), [], { clearAll: true, ...(checkpoints.length ? { checkpoints } : {}) });
    // Whether "local/" paths exist follows the project now in place, not the one replaced (opencode §16, §17).
    _hasImportedLocal = (data.workspace || []).some((f: any) => String(f.name).startsWith('local/'));
    _workspaceGeneration++; bumpWorkspaceEpoch();
    _discardProjectUiState();
    // Snapshot all settings (API keys, model config, etc.) before touching anything.
    // Something in the restore chain can trigger saveSettings() with empty form fields;
    // this ensures settings survive the operation regardless.

    // Silently drop the local folder connection without triggering a premature renderFileList.
    // (closeFsaFolder() calls renderFileList() internally before we've written the new files.)
    if (fsaHandle) {
        stopFsaSync();
        fsaHandle = null;
        pendingFsaHandle = null;
        clearFsaHandle().catch(() => {});
        updateFsaBadge();
    }
    // Restore chat data to localStorage
    const replacedChatIds: string[] = typeof getChatList === 'function' ? getChatList().map((c: any) => c.id) : [];
    const importedSaves: Array<Promise<string | null>> = [];
    for (const k of _chatKeys()) localStorage.removeItem(k);
    for (const [k, v] of Object.entries(data.chatData || {})) {
        if (typeof v !== 'string') continue;
        if (!_isProjectChatKey(k) || _isChatHtmlSnapshot(k)) continue;
        // History goes to IndexedDB, which loadChatHistory reads first; the localStorage copy
        // is a cache that may not fit for every chat (saveHistory prunes it to recent chats).
        const oh = /^fg_chat_(.+)_oh$/.exec(k);
        try { localStorage.setItem(k, v as string); } catch {}
        if (oh && typeof sessionSaveHistory === 'function') {
            try { const id = oh[1]; importedSaves.push(sessionSaveHistory(id, JSON.parse(v as string)).then(ok => ok ? null : id, () => id)); } catch {}
        }
    }
    // Every imported history is written to the session store and the answer is checked: one the store refused would leave the old conversation durable under the same
    // chat id and the imported one only in the cache, which the next load read as the older copy (codex R98). Such a chat's cache is marked as the newer copy, and the
    // person is told.
    const storeTakesHistory = typeof sessionHas === 'function' && sessionHas('replaceMessages');
    const notSaved = storeTakesHistory ? (await Promise.all(importedSaves)).filter((x): x is string => !!x) : [];
    for (const id of notSaved) (window as any).markChatCacheUnacknowledged?.(id);
    // The session store still held the replaced project's chats and, after a reload, brought them back next to the restored ones (opencode §10):
    // the chats that are not in the restored project are deleted there, and the list it keeps is the restored one.
    try {
        const kept = new Set((typeof getChatList === 'function' ? getChatList() : []).map((c: any) => c.id));
        for (const id of replacedChatIds) if (!kept.has(id)) sessionDeleteChat?.(id);
        sessionSyncChatList?.(typeof getChatList === 'function' ? getChatList() : []);
    } catch {}
    // A restored chat that has no saved history is empty: its stored history, from before the restore or from later work, must go too
    // (loadChatHistory reads the durable copy first, so it would bring that back).
    if (typeof sessionSaveHistory === 'function') {
        try {
            for (const c of (typeof getChatList === 'function' ? getChatList() : [])) {
                if (!(`fg_chat_${c.id}_oh` in (data.chatData || {}))) await sessionSaveHistory(c.id, []);
            }
        } catch {}
    }
    // Update project name input
    const nameInput = document.getElementById('project-name-input') as HTMLInputElement | null;
    if (nameInput) nameInput.value = data.name || '';
    localStorage.setItem('fg_project_name', data.name || '');
    // Refresh in-memory state
    const activeId = localStorage.getItem('fg_active_chat') || '';
    // Loading until the restored chat's history and messages are in place (no Send, no save of the emptied history meanwhile).
    const endChatLoad = activeId && typeof (window as any).beginChatLoad === 'function' ? (window as any).beginChatLoad(activeId) as () => void : () => {};
    try {
    setActiveChatId(activeId);
    setLastUserMessageText('');
    setLastProvider('');
    // An import with no chat leaves no active chat: the replaced project's conversation must not stay in
    // memory, where the next message would send it to the model.
    if (!activeId) { clearChatHistory(); (window as any).cancelPendingApprovals?.(); (window as any).clearImageAttachments?.(); }
    // The replaced conversation must not survive in memory when the restored chat is empty.
    if (activeId) clearChatHistory();
    // Awaited: the view is rebuilt from this history below, and a still-loading one left a notice-only blank chat (codex 309/310).
    if (typeof loadChatHistory === 'function' && activeId) await loadChatHistory(activeId);
    await renderFileList();
    const msgEl = typeof getMessagesEl === 'function' ? getMessagesEl() : null;
    if (msgEl) msgEl.innerHTML = '';
    if (typeof restoreChatMessages === 'function' && activeId) {
        const ok = await restoreChatMessages(activeId);
        if (!ok && typeof renderHistoryFallback === 'function') renderHistoryFallback();
    }
    } finally { endChatLoad(); }
    if (typeof updateChatNameBar  === 'function') updateChatNameBar();
    if (typeof updateTokenLabel   === 'function') updateTokenLabel();
    // The restored active chat's unsent draft goes into the composer (an empty composer would later be flushed over the
    // stored draft when the user switches chats), and the recent-chats rail lists the restored chats.
    try { (window as any)._restoreDraft?.(activeId); } catch {}
    try { (window as any).updateRailRecentChats?.(); } catch {}
    loadAgentsContext?.();
    loadSkills?.();
    // After the folder was detached and the new files written: the final refresh left roles out (review of 08bc946). Then the restored chat's own role is selected: the
    // registry was new but the main role stayed the replaced chat's until a reload (codex A42).
    try { await loadRoles?.(); if (activeId) restoreRoleForChat?.(activeId); else clearMainAgentRole?.(false); } catch {}
    // The board still showed the replaced workspace's tasks until something else refreshed it.
    try { await (window as any).syncLedgerWithTaskFiles?.(); } catch { try { await (window as any).refreshTasks?.(); } catch {} }
    if (notSaved.length) console.warn(`[import] the session store refused the history of ${notSaved.length} imported chat(s): ${notSaved.join(', ')}; the imported cache is kept as the newer copy and is saved again with the next message`);

}

function _showFolderPrompt(projectName, folderName, projectId) {
    const suppressKey = `fg_project_no_folder_prompt_${projectId}`;
    if (localStorage.getItem(suppressKey) === '1') return;
    const ov = document.createElement('div');
    ov.className = 'fg-modal-overlay';
    ov.innerHTML = `<div class="fg-modal fg-modal-sm">
        <div class="fg-modal-header"><span class="fg-modal-title">Local folder</span></div>
        <div class="fg-modal-body">
          <p>Project <strong>${escapeHtml(projectName)}</strong> was saved with local folder <code>${escapeHtml(folderName)}</code>. Open a local folder now?</p>
          <label class="fg-modal-check-label"><input type="checkbox" id="fg-folder-suppress"> Don't ask again for this project</label>
        </div>
        <div class="fg-modal-btns">
          <button class="fg-modal-btn fg-modal-btn-cancel">Skip</button>
          <button class="fg-modal-btn fg-modal-btn-ok">Open folder…</button>
        </div></div>`;
    document.body.appendChild(ov);
    const close = () => {
        if ((ov.querySelector('#fg-folder-suppress') as HTMLInputElement).checked)
            localStorage.setItem(suppressKey, '1');
        ov.remove();
    };
    (ov.querySelector('.fg-modal-btn-cancel') as HTMLElement).onclick = close;
    (ov.querySelector('.fg-modal-btn-ok') as HTMLElement).onclick = () => {
        close();
        fsaSupported() ? openLocalFolder() : uploadFiles(true, true);
    };
}

async function clearProject() {
    const ov = document.createElement('div');
    ov.className = 'fg-modal-overlay';
    ov.innerHTML = `<div class="fg-modal fg-modal-sm">
        <div class="fg-modal-header"><span class="fg-modal-title">Clear project?</span></div>
        <div class="fg-modal-body">
          <p>This will permanently clear:</p>
          <ul style="margin:0 0 8px;padding-left:18px;line-height:1.8">
            <li>All workspace files</li>
            <li>Local folder connection</li>
            <li>All chat history, drafts and checkpoints</li>
            <li>Project name</li>
          </ul>
          <p style="margin:0;color:var(--muted)">Saved projects and settings are not affected.</p>
        </div>
        <div class="fg-modal-btns">
          <button class="fg-modal-btn fg-modal-btn-cancel">Cancel</button>
          <button class="fg-modal-btn fg-modal-btn-danger">Clear everything</button>
        </div></div>`;
    document.body.appendChild(ov);
    (ov.querySelector('.fg-modal-btn-cancel') as HTMLElement).onclick = () => ov.remove();
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
    (ov.querySelector('.fg-modal-btn-danger') as HTMLElement).onclick = async () => {
        ov.remove();
        // A running turn belongs to the project being cleared: its tool calls would write into the empty project and its
        // messages into the next chat. Import and chat deletion stop it first; so does this.
        if (!(await _stopTurnsBeforeReplace())) return;
        _workspaceGeneration++; bumpWorkspaceEpoch();
        _discardProjectUiState();
            // Clear workspace files
        await ensureDB();
        await new Promise<void>((resolve, reject) => {
            const tx = db.transaction(STORE, 'readwrite');
            tx.objectStore(STORE).clear();
            tx.oncomplete = () => resolve();   // committed, not just queued (T1)
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
        });
        _hasImportedLocal = false;
        // Close local folder
        if (fsaHandle) closeFsaFolder();
        // Clear chat history from SQLite/IDB before wiping localStorage so we still have the IDs.
        const _chatListSnap = typeof getChatList === 'function' ? getChatList() : [];
        if (typeof sessionSyncChatList === 'function') sessionSyncChatList([]);
        // Per chat: localStorage cache and draft, message HTML and checkpoint data in IndexedDB,
        // session-store history.
        for (const c of _chatListSnap) {
            if (typeof clearChatStorage === 'function') clearChatStorage(c.id);
            else if (typeof sessionDeleteChat === 'function') sessionDeleteChat(c.id);
        }
        // All checkpoints belong to this project's chats, including older ones without a chatId.
        if (typeof clearCheckpoints === 'function') clearCheckpoints();
        // Leftovers of chats missing from the list (_chatKeys: fg_chat_list, fg_active_chat, fg_chat_*, fg_draft_*)
        for (const k of _chatKeys()) localStorage.removeItem(k);
        // The GitHub link belongs to the project: an empty workspace still linked would list every file of the repository as deleted.
        try { saveBinding(projectKey(), null); } catch {}
        // Reset project name
        localStorage.removeItem('fg_project_name');
        const nameInput = document.getElementById('project-name-input') as HTMLInputElement | null;
        if (nameInput) nameInput.value = '';
        // Reset in-memory state and UI
        if (typeof createNewChat === 'function') createNewChat();
        await renderFileList();
        window.refreshStorageUsage?.();
    };
}

async function saveProject() {
    const nameInput = document.getElementById('project-name-input') as HTMLInputElement | null;
    const name = (nameInput?.value || '').trim() || localStorage.getItem('fg_project_name') || 'Project';
    if (nameInput && !nameInput.value.trim()) nameInput.value = name;
    localStorage.setItem('fg_project_name', name);
    if (_busyRefusesBackup('save the project')) return;
    try {
        const data = await _collectProjectData(name);
        if (!_confirmCompleteBackup(data)) return;
        // The id is the project's name reduced to letters and digits, so "Release 1.0" and "Release 1-0" share one. Saving the same
        // name again updates its slot; a different name that maps to a taken id gets its own.
        const base = data.id;
        // A name that is already saved keeps its slot, wherever it is: after the slot that took the plain id was deleted, the same name
        // saved again used to land on the freed id and show up twice.
        const sameName = (await _idbGetAllProjects()).find(p => p.name === data.name);
        if (sameName) data.id = sameName.id;
        else for (let n = 2; n < 1000; n++) {
            const other = await _idbGetProject(data.id);
            if (!other || other.name === data.name) break;
            data.id = `${base}-${n}`;
        }
        await _idbPutProject(data);
        const btn = document.querySelector('.project-save-btn');
        if (btn) { const t = btn.textContent; btn.textContent = '✓ Saved'; setTimeout(() => { btn.textContent = t; }, 1500); }
    } catch (e) {
        alert('Save failed: ' + e.message);
    }
}

async function loadProjectUI() {
    const projects = await _idbGetAllProjects();
    if (!projects.length) { alert('No saved projects found.'); return; }

    const ov = document.createElement('div');
    ov.className = 'fg-modal-overlay';
    const rows = projects.map(p =>
        `<div class="fg-proj-row" data-id="${escapeHtml(String(p.id))}">
           <button class="fg-proj-name fg-proj-load" title="Load this project" style="background:none;border:0;padding:0;color:inherit;font:inherit;text-align:left;cursor:pointer">${escapeHtml(p.name)}</button>
           <span class="fg-proj-date">${p.savedAt?.slice(0,16).replace('T',' ') || ''}</span>
           <button class="fg-proj-delete ws-action-btn" data-del="${escapeHtml(String(p.id))}" aria-label="Delete ${escapeHtml(p.name)}" title="Delete this saved project">✕</button>
         </div>`
    ).join('');
    ov.innerHTML = `<div class="fg-modal"><div class="fg-modal-header"><span class="fg-modal-title">Load Project</span><button class="fg-modal-close">✕</button></div>
        <div class="fg-modal-body fg-proj-list">${rows}</div></div>`;
    document.body.appendChild(ov);
    (ov.querySelector('.fg-modal-close') as HTMLElement).onclick = () => ov.remove();
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });

    ov.querySelectorAll('[data-del]').forEach(btn => {
        (btn as HTMLElement).onclick = async e => {
            e.stopPropagation();
            await _idbDeleteProject((btn as HTMLElement).dataset.del);
            const row = btn.closest('.fg-proj-row');
            const next = (row.nextElementSibling ?? row.previousElementSibling) as HTMLElement | null;
            row.remove();
            if (!ov.querySelector('.fg-proj-row')) ov.remove();
            else next?.querySelector<HTMLElement>('.fg-proj-load')?.focus();   // focus left with the removed row, so the dialog's keys went nowhere
        };
    });

    ov.querySelectorAll('.fg-proj-row').forEach(row => {
        (row as HTMLElement).onclick = async e => {
            if ((e.target as HTMLElement).dataset.del) return;
            const id = (row as HTMLElement).dataset.id;
            ov.remove();
            if (!confirm('Load this project? Current workspace and chat history will be replaced.')) return;
            const data = await _idbGetProject(id);
            if (!data) { alert('Project not found.'); return; }
            try { await _restoreProjectData(data); }
            catch (err: any) { alert('Load failed: ' + (err?.message ?? err)); return; }   // an unhandled rejection said nothing
            if (data.localFolderName) _showFolderPrompt(data.name, data.localFolderName, data.id);
        };
    });
}

async function exportProject() {
    const nameInput = document.getElementById('project-name-input') as HTMLInputElement | null;
    const name = (nameInput?.value || '').trim() || localStorage.getItem('fg_project_name') || 'Project';
    if (_busyRefusesBackup('export the project')) return;
    try {
        const data = await _collectProjectData(name, { checkpoints: true });
        if (!_confirmCompleteBackup(data)) return;
        // Each file names the base it started from (projectBaseFits), so a copy of this export imported elsewhere, edited and exported again
        // can be merged back here against the right ancestor.
        for (const f of data.workspace) {
            if (f.encoding || typeof f.content !== 'string') continue;
            f.exported = await sha256Hex(_enc.encode(f.content));
            const t = await _loadBaseText('project', f.name).catch(() => null);
            if (t !== null) f.base = await sha256Hex(_enc.encode(t));
        }
        // What this export holds is the common starting point of a later merge of an edited copy.
        await _saveBaseTexts('project', data.workspace.map((f: any) => ({ path: f.name, content: f.content, encoding: f.encoding }))).catch(() => {});
        const buf  = await _gzipJson(data);
        const slug = _projectSlug(name);
        // No CompressionStream (older Safari): export plain JSON; import accepts it.
        const blob = buf ? new Blob([buf], { type: 'application/gzip' }) : new Blob([JSON.stringify(data)], { type: 'application/json' });
        const url  = URL.createObjectURL(blob);
        const a    = document.createElement('a');
        a.href = url;
        a.download = buf ? `${slug}.fg_project.gz` : `${slug}.fg_project.json`;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        setTimeout(() => URL.revokeObjectURL(url), 2000);
    } catch (e) {
        console.error('[export] export failed:', e);
        alert('Export failed: ' + e.message);
    }
}

const PROJECT_IMPORT_MAX_BYTES = 512 * 1024 * 1024;

/** `mode` 'replace' swaps the workspace and chats for the file's; 'merge' brings the file's workspace files into the current one, previewed, leaving chats alone. */
async function importProject(inputEl, mode: 'replace' | 'merge' = 'replace') {
    const file = inputEl.files?.[0];
    inputEl.value = '';
    if (!file) return;
    // The file is read whole and parsed as JSON: a few GB would stop the tab (cloud pull has its own cap, _CLOUD_PULL_MAX; ZE07).
    if (file.size > PROJECT_IMPORT_MAX_BYTES) { alert(`That file is ${(file.size / 1048576).toFixed(0)} MB; a project file over ${PROJECT_IMPORT_MAX_BYTES >> 20} MB is not imported.`); return; }
    try {
        let data: Record<string, any>;
        if (file.name.endsWith('.gz')) {
            data = await _gunzipToJson(await file.arrayBuffer());
        } else {
            data = JSON.parse(await file.text());
        }
        if (!(data?.fg_project || data?.fwproject)) throw new Error('Not a valid FreeGent project file.');
        if (mode === 'merge') { validateProjectData(data); await _mergeProjectFiles(data); return; }
        if (!confirm(`Import project "${data.name}"? Current workspace and chat history will be replaced.`)) return;
        await _restoreProjectData(data);
        await _saveBaseTexts('project', (data.workspace || []).map((f: any) => ({ path: f.name, content: f.content, encoding: f.encoding }))).catch(() => {});
        if (data.localFolderName) _showFolderPrompt(data.name, data.localFolderName, data.id || _projectSlug(data.name));
    } catch (e) {
        alert('Import failed: ' + e.message);
    }
}

try { if (typeof document !== 'undefined') { if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', refreshCloudSyncButton); else refreshCloudSyncButton(); } } catch {}

// ── Window bridge ─────────────────────────────────────────────────────────────
// fsaHandle is mutable module state — expose a live accessor, not a snapshot.
Object.defineProperty(window, 'fsaHandle', { get: () => fsaHandle, configurable: true });
Object.assign(window, { documentLibrary: _documentLibrary });
Object.assign(window, { readWorkspaceRecord, writeFsaFile, deleteFsaFile, hasLocalFolder, hasFsaFolder,
    // IDB storage (called directly in tools.js, config.js, and tests)
    getChatSnapshotInfo,
    initDB, ensureDB, listWorkspaceFiles, readWorkspaceFile, writeWorkspaceFile, deleteWorkspaceFile, applyWorkspaceBatch,
    // Document helpers exposed for tools.js and other classic scripts
    _isBinaryExt, _isDocExt, _extOf, _uint8ToBase64, _base64ToUint8, extractDocumentText,
    // Agent file ops (called via window.X in tools.js)
    agentListFiles, agentListFilesInDir, agentHiddenDirs, agentDirExists, agentListFilesNoStat, agentReadFile, agentReadFileBytes, agentWriteFile, agentDeleteFile, agentFileMtime,
    setWorkspaceAdapter, workspaceUsesAbsolutePaths, workspaceRootDir, workspaceName, _refuseGitMetadata,
    readFileAsDataUrl,
    getWorkspaceFilesDict: async () => {
        const recs = await listWorkspaceFiles();
        const d = Object.create(null);
        for (const r of recs) d[r.name] = r.content;
        return d;
    },
    buildPyRunnerHtml: _buildPyRunnerHtml,
    // File list UI
    renderFileList, updateSelectionUI, downloadSelected, deleteSelected,
    copyFileBetween, openLocalSyncDialog, openCloudSyncDialog, refreshCloudSyncButton, undoLastSync, exportLocalChanges, downloadFile, confirmDeleteFile, uploadFiles,
    fsaSupported, updateFsaBadge,
    // FSA folder management
    openLocalFolder, closeFsaFolder, reconnectLocalFolder, tryRestoreLocalFolder,
    pollFsaChanges,
    // Checkpoint API
    saveCheckpointSnapshot, restoreCheckpointWorkspace, getCheckpointDiff,
    deleteCheckpointData, cleanupDanglingCheckpoints,
    // Project save/load/export/import
    saveProject, loadProjectUI, exportProject, importProject, clearProject,
});
