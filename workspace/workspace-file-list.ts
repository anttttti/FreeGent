// workspace-file-list.ts — the Workspace panel's file lists: the two trees, rows, tooltips, sort, selection bar and drop zones. Split from workspace.ts;
// it reads the panel's state and actions from there (the modules import each other: every use is inside a function).
import { CKPT_MAX, foldCheckpointDeltas, replayCkpts, ckptDelta, replayCkptState } from '../checkpoint-delta.js';
import { buildFileTreeFrom } from '../file-tree.js';
import { restoreRoleForChat, clearMainAgentRole } from '../workers.js';
import { sessionLoadHistoryStrict, sessionSaveHistory, sessionHas, sessionDeleteChat, sessionSyncChatList } from '../session-store.js';
import { normalizeWorkspacePath } from '../path-norm.js';
import { buildPyRunnerHtml as _buildPyRunnerHtml } from '../py-runner-html.js';
import { BROWSER_FOLDER_SKIP_DIRS, SKIP_DIRS } from '../skip-dirs.js';
import { escapeHtml } from '../html-escape.js';
import { extOf, isBinaryExt, isDocExt, mimeOfName, previewKindOfName } from '../mime.js';
import { pptxSlides, odfText, docxText, fixXlsxCharRefs } from '../office-text.js';
import { decodeTextBytes } from '../text-decode.js';
import { bytesToBase64, base64ToBytes } from '../shiro/utils/bytes.js';
import { gunzipSync } from '../inflate.js';
import { taskTitleKey, isTaskPath, isTaskFile } from '../task-status.js';
import { clearChatHistory } from '../chat-history.js';
import { tryMerge } from '../diff-utils.js';
import { saveBinding, projectKey } from '../git/git-project.js';
import { CloudSyncClient, sha256Hex, cloudSlug, pool, type CloudFile, type CloudManifest } from '../cloud-sync.js';
import { DEFAULT_CF_WORKER, getDevKey } from '../proxy.js';
import { getPrivacyLevel } from '../privacy.js';
import { KEYS } from '../storage-keys.js';
import { hashContent, planSync, keepBothName, nextBase, changedSinceImport, type SyncAction, type SyncItem } from '../local-sync.js';
import { bumpWorkspaceEpoch, workspaceEpoch } from '../exec-limits.js';
import { readTextCapped } from '../read-capped.js';
import { isCredentialPath } from '../secret-egress.js';

import { selectedFiles, collapsedDirs, dragState, pendingFsaHandle, _wa, setupRubberBand, setupDropZone, setupTrashZone, makeDraggable, downloadWorkspaceFolder, clearImportedLocalFiles, openLocalSyncDialog, exportLocalChanges, copyFileBetween, updateSelectionUI, confirmDeleteFile, downloadFile, downloadSelected, deleteSelected, uploadFiles, openLocalFolder, closeFsaFolder, reconnectLocalFolder, fsaSupported } from '../workspace.js';
let _idbClickAnchorName: string | null = null;
let _localClickAnchorName: string | null = null;

function _fmtFileSize(bytes: any) {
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

function _attachFileTooltip(row: any, info: any) {
    // Hover tooltips are a fine-pointer (mouse/trackpad) interaction. On touch a
    // tap synthesizes mouseenter but never mouseleave, so the tooltip would open
    // and stay stuck on screen (even across browser-tab switches). Same pointer
    // gate as makeDraggable().
    if (!window.matchMedia('(pointer: fine)').matches) return;
    _installTooltipDismissal();

    let tip: HTMLElement | null = null;
    const show = (e: any) => {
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
    row.addEventListener('mousemove', (e: any) => { if (tip?.style.display !== 'none') _posFileTooltip(tip, e); });
    row.addEventListener('mouseleave', _hideFileTooltip);
}

function _posFileTooltip(tip: any, e: any) {
    const pad = 14;
    let x = e.clientX + pad, y = e.clientY + pad;
    const w = tip.offsetWidth || 220, h = tip.offsetHeight || 60;
    if (x + w > window.innerWidth - 8)  x = e.clientX - w - pad;
    if (y + h > window.innerHeight - 8) y = e.clientY - h - pad;
    tip.style.left = x + 'px';
    tip.style.top  = y + 'px';
}

// Recursively collect every file name from a tree node (local or IDB).
function _collectNodeFiles(node: any): string[] {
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
            catch (err: any) { console.error('[workspace] dir copy:', name, err); }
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
            dragState.files = _collectNodeFiles(subtree);
            e.dataTransfer!.effectAllowed = 'copy';
            e.dataTransfer!.setData('text/x-freegent-files', JSON.stringify(dragState.files));
            setTimeout(() => dirRow.classList.add('ws-dragging'), 0);
        });
        dirRow.addEventListener('dragend', () => {
            dirRow.classList.remove('ws-dragging');
            dragState.files = [];
        });
    }
}

function buildFileTree(localFiles: any) { return buildFileTreeFrom(localFiles, 'local/'); }

// One renderer for the Local and the browser-storage tree; `o` holds what differs (copy label, shift-click anchor, row actions, tooltip fields).
function _renderTreeRows(parentEl: any, node: any, depth: any, pathPrefix: any, fileOrder: any, o: any) {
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
    anchor: { get: () => _localClickAnchorName, set: (n: any) => { _localClickAnchorName = n; } },
    actions: (f: any) => {
        const actions = document.createElement('div');
        actions.className = 'workspace-file-actions';
        actions.appendChild(_openButton(f.name));
        const del = document.createElement('button');
        del.className = 'ws-btn ws-btn-del'; del.title = 'Delete'; del.textContent = '×';
        del.onclick = e => { e.stopPropagation(); confirmDeleteFile(f.name); };
        actions.appendChild(del);
        return actions;
    },
    tip: (f: any) => ({ name: f.name }),
};
const _idbTree = {
    copyLabel: 'Copy to local',
    anchor: { get: () => _idbClickAnchorName, set: (n: any) => { _idbClickAnchorName = n; } },
    actions: (f: any) => buildFileActions(f.name),
    tip: (f: any) => ({ name: f.name, size: f.size, lastModified: f.lastModified }),
};
function renderTree(parentEl: any, node: any, depth: any, pathPrefix: any, fileOrder: any[] = []) { _renderTreeRows(parentEl, node, depth, pathPrefix, fileOrder, _localTree); }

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
            catch (err: any) { alert(`Could not open: ${err.message}`); }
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
            } catch (err: any) { alert(`Run failed: ${err.message}`); }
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
function _wsAgg(node: any): { size: number; lastModified: number } {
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
function _wsOrder(node: any, pathPrefix: string): _WsEntry[] {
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

function buildIdbFileTree(idbFiles: any) { return buildFileTreeFrom(idbFiles); }

function renderIdbTree(parentEl: any, node: any, depth: any, pathPrefix: any, fileOrder: any) { _renderTreeRows(parentEl, node, depth, pathPrefix, fileOrder, _idbTree); }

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
    const idbFiles   = allFiles.filter((f: any) => !f.isLocal);
    const localFiles = allFiles.filter((f: any) => f.isLocal);

    const allNames = new Set(allFiles.map((f: any) => f.name));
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
            const localFileOrder: any[] = [];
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
