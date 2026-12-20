// tabs.js — FreeGent: tab management, file tabs, notify local file changed
// Depends on: config.js, settings-ui.js, skills.js, tasks.js, editor.js
import { populateSettingsForm, switchSettingsTab } from './settings-ui.js';
import { pollFsaChanges, downloadFile, _base64ToUint8 } from './workspace.js';
import { _updateChatEmpty, renderMarkdown, processImgSlots, processFileLinks } from './chat-render.js';
import { setFrameDoc } from './frame-host.js';
import { escapeHtml } from './html-escape.js';
import { injectIntoHead, headCloseStart } from './html-inject.js';
import { workspaceEpoch } from './exec-limits.js';
import { judgeExpectation, summarizeExpectations, type Expectation, type ExpectResult } from './page-expect.js';
import { buildSheetTable, SHEET_TABLE_CSS } from './sheet-table.js';
import { previewKindOfName, mimeOfName } from './mime.js';
import { pptxSlides, odfText, fixXlsxCharRefs } from './office-text.js';
import { sandboxCspMeta } from './privacy.js';
import { checkFetchAllowed } from './fetch-allow.js';
import { combineSignals } from './abort.js';
import { readBytesCapped } from './read-capped.js';
import { NET_MAX_BYTES, mentionsServerKey } from './exec-sandbox-host.js';
import { wantsCheckWindow, ensureCheckWindow, releaseCheckWindow, loadInCheckWindow, checkWindowAlive, type CheckWindowSession } from './check-window.js';
import { redactForLog } from './dev-log.js';
import { beginPageCheck, endPageCheck, notePageCheck, crashedBefore, describePageCheckCrash, recordIsolatedPageCrash } from './page-check-guard.js';

const fileTabs = new Map(); // filename -> { tab, panel, editor, savedContent }
// The editor holds a file's text with "\n" line breaks, whatever the file has. Whether it is "changed" is judged on the text, not on
// the line-break style: an untouched CRLF file used to count as edited (Close warned, an agent update was not adopted, and Save
// rewrote the file with LF; codex 413/414). Saving gives back the style the file had.
const _lf = (t: string): string => t.replace(/\r\n?/g, '\n');
const _sameText = (a: string, b: string): boolean => a === b || _lf(a) === _lf(b);
// A zero-edit Save gives back the file's own bytes (CR-only and mixed endings included, codex 455/456). An edited file keeps
// its dominant style: CRLF, or CR-only when it has no LF at all.
const _withEolOf = (text: string, original: string): string => {
    if (/\r/.test(text)) return text;
    if (_lf(original) === text) return original;
    const crlf = (original.match(/\r\n/g) || []).length, cr = (original.match(/\r(?!\n)/g) || []).length, lf = (original.match(/\n/g) || []).length - crlf;
    return crlf >= lf && crlf >= cr && crlf > 0 ? text.replace(/\n/g, '\r\n') : cr > lf && cr > crlf ? text.replace(/\n/g, '\r') : text;
};

// Escape for use inside a double-quoted attribute selector. File names may contain " and \, and even line breaks, which
// a selector string must not hold raw (the name "line\nbreak.txt" made querySelector throw while opening its tab).
function _attrEsc(v: unknown): string {
    return String(v).replace(/["\\]/g, '\\$&').replace(/[\n\r\f]/g, c => '\\' + c.charCodeAt(0).toString(16) + ' ').replace(/\0/g, '\uFFFD');
}

// The tab shown before the current one: closing a file tab returns there (the Project view, not always the Chat).
let _curTab = 'chat', _prevTab = 'chat';
function activateTab(key: any) {
    if (key !== _curTab) { _prevTab = _curTab; _curTab = key; }
    // Rail nav button active state
    document.querySelectorAll('.left-rail .rail-nav-btn').forEach(b => b.classList.remove('active'));
    const railBtn = document.querySelector(`.left-rail .rail-nav-btn[data-tab="${_attrEsc(key)}"]`);
    if (railBtn) railBtn.classList.add('active');
    // File tabs (in #tab-bar)
    document.querySelectorAll('#tab-bar .tab').forEach(t => t.classList.remove('active'));
    // Tab panels
    document.querySelectorAll('#tab-content .tab-panel').forEach(p => p.classList.remove('active'));
    const panelEl = document.querySelector(`#tab-content [data-panel="${_attrEsc(key)}"]`);
    if (panelEl) panelEl.classList.add('active');
    const ft = fileTabs.get(key);
    if (ft) { ft.tab.classList.add('active'); ft.panel.classList.add('active'); }
    // Hide the sidebar entirely when a preview tab (artifact iframe, image, PDF, …) is active.
    document.body.classList.toggle('preview-mode', !!(ft?.isPreview));
    // On a phone the expanded rail is an overlay: choosing a destination leaves it, otherwise it stayed over the new panel
    // (opencode report 51).
    if (window.innerWidth <= 700) document.getElementById('left-rail')?.classList.remove('expanded');
    if (key === 'settings') { populateSettingsForm(); switchSettingsTab('credentials'); renderProfilesTab(); }   // Credentials is the first tab
    if (key === 'tasks')    { refreshTasks(); initRunner?.(); }
    if (key === 'chats')    renderChatsDropdown?.();
    if (key === 'skills')   loadSkills();
    // The workspace lives in storage shared by every tab: what another tab added or deleted since this list was drawn shows when the
    // tab is opened (codex 364: it stayed empty or kept a deleted row until a reload).
    if (key === 'workspace') { pollFsaChanges?.(); (window as any).renderFileList?.(); }
    if (key === 'chat')     _updateChatEmpty?.();
}

/** A tab is a div: without these it takes no focus and answers neither Enter nor Space. A key pressed on its close button stays the button's (pm examination 86). */
function _tabKeyboard(tab: HTMLElement, activate: () => void): void {
    tab.tabIndex = 0;
    tab.setAttribute('role', 'button');
    tab.onkeydown = e => { if (e.target === tab && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); activate(); } };
}

function openFileTab(name: any) {
    if (fileTabs.has(name)) { activateTab(name); return; }

    document.querySelectorAll('.workspace-file-row').forEach(r => {
        const n = r.querySelector('.workspace-file-name') as HTMLElement | null;
        r.classList.toggle('tab-open', (n?.dataset.fullname ?? n?.textContent) === name);
    });

    const tab = document.createElement('div');
    tab.className = 'tab';
    tab.onclick = () => activateTab(name);
    _tabKeyboard(tab, () => activateTab(name));
    const label = document.createElement('span');
    label.textContent = name;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close';
    closeBtn.textContent = '×';
    closeBtn.title = 'Close';
    closeBtn.onclick = e => { e.stopPropagation(); closeFileTab(name); };
    tab.append(label, closeBtn);
    document.getElementById('tab-bar')!.appendChild(tab);

    const panel = document.createElement('div');
    panel.className = 'tab-panel file-panel';

    const hdr = document.createElement('div');
    hdr.className = 'file-panel-header';

    const nameEl = document.createElement('span');
    nameEl.className = 'file-panel-name';
    nameEl.textContent = name;

    const saveBtn = document.createElement('button');
    saveBtn.className = 'ws-action-btn file-save-btn';
    saveBtn.textContent = '↑ Save';
    saveBtn.title = 'Save (Ctrl+S)';

    const dlBtn = document.createElement('button');
    dlBtn.className = 'ws-action-btn';
    dlBtn.textContent = '↓ Download';
    dlBtn.onclick = () => downloadFile(name);

    // Shared reference: wired up in the .md loading block below.
    let _mdToggleBtn: HTMLButtonElement | null = null;

    const previewKind = previewKindOfName(name);
    if (previewKind) {
        hdr.append(nameEl, dlBtn); // no save button for binary files
    } else if (/\.(html?|svg)$/i.test(name)) {
        const previewBtn = document.createElement('button');
        previewBtn.className = 'ws-action-btn';
        previewBtn.textContent = '▶ Preview';
        previewBtn.title = 'Open in sandbox';
        previewBtn.onclick = () => openArtifactTab(name, ft.editor ? ft.editor.state.doc.toString() : ft.savedContent);
        hdr.append(nameEl, saveBtn, dlBtn, previewBtn);
    } else if (/\.md$/i.test(name)) {
        _mdToggleBtn = document.createElement('button');
        _mdToggleBtn.className = 'ws-action-btn';
        _mdToggleBtn.textContent = '✎ Edit';
        _mdToggleBtn.title = 'Toggle between rendered preview and editor';
        hdr.append(nameEl, saveBtn, dlBtn, _mdToggleBtn);
    } else {
        hdr.append(nameEl, saveBtn, dlBtn);
    }

    const body = document.createElement('div');
    body.className = 'file-panel-body';
    const editorWrap = document.createElement('div');
    editorWrap.className = 'file-editor-wrap';
    editorWrap.textContent = 'Loading…';
    body.appendChild(editorWrap);

    panel.append(hdr, body);
    document.getElementById('tab-content')!.appendChild(panel);

    // Binary/visual file types have no code editor — they display as a preview.
    const isPreview = !!previewKind;
    const ft: any = { tab, panel, editor: null, savedContent: '', isPreview, epoch: workspaceEpoch() };
    fileTabs.set(name, ft);
    activateTab(name);

    // A Save is one compare-and-write on the stored file, under a per-file lock shared by every tab (two editors that
    // started from the same bytes used to both pass the comparison and the second silently replaced the first, codex 365),
    // and it belongs to the project and the tab it started in: a Save still waiting on its read when the project was
    // cleared or replaced, or the tab closed, writes nothing (406-408).
    const _syncDirty = () => {
        const dirty = !!ft.editor && !_sameText(ft.editor.state.doc.toString(), ft.savedContent);
        saveBtn.textContent = dirty ? '↑ Save ●' : '↑ Save';
        saveBtn.classList.toggle('file-unsaved', dirty);
    };
    async function doSave(content: any) {
        const locks = (navigator as any).locks;
        const exclusive = <T,>(fn: () => Promise<T>): Promise<T> => locks?.request ? locks.request(`fg-file:${name}`, fn) : fn();
        try {
            const outcome = await exclusive(async () => {
                // Saving a buffer must not silently undo a newer write (the agent's, or another tab's): when the
                // stored file no longer matches what this tab opened, the user decides.
                // A file that is gone is written again; a read that failed for another reason (a storage error) says nothing about what is stored, so nothing is written over it (codex A08).
                let current: string | null = null, unreadable: unknown = null;
                try { current = await agentReadFile(name); } catch (e) { if (!/^File not found:/i.test(String((e as any)?.message ?? e))) unreadable = e; }   // the prefix, not any 'not found' (a file named 'not found.txt' that cannot be read is not a deleted file)
                if (fileTabs.get(name) !== ft || workspaceEpoch() !== ft.epoch) return 'stale';
                if (unreadable) throw unreadable;
                if (typeof current === 'string' && !_sameText(current, ft.savedContent) && !_sameText(current, content)) {
                    if (!confirm(`"${name}" was changed since you opened it (by the agent or another tab).\n\nOK overwrites it with the version in this editor; Cancel keeps the newer file and leaves your edits in the editor.`)) {
                        saveBtn.textContent = '⚠ File changed';
                        saveBtn.title = 'The file changed since this tab opened it. Copy your edits if you need them, then reopen the file.';
                        return 'declined';
                    }
                    if (fileTabs.get(name) !== ft || workspaceEpoch() !== ft.epoch) return 'stale';
                }
                await agentWriteFile(name, _withEolOf(content, ft.savedContent), null, { epoch: ft.epoch });
                return 'saved';
            });
            if (outcome !== 'saved') return;
            ft.savedContent = _withEolOf(content, ft.savedContent);
            // Typing went on while the Save was pending: the newer text is still unsaved and must say so.
            const dirty = !!ft.editor && !_sameText(ft.editor.state.doc.toString(), content);
            saveBtn.classList.toggle('file-unsaved', dirty);
            saveBtn.textContent = dirty ? '↑ Save ●' : '✓ Saved';
            setTimeout(() => { if (saveBtn.textContent === '✓ Saved') _syncDirty(); }, 1500);
        } catch (e) {
            saveBtn.textContent = '✗ Error';
            setTimeout(() => { if (saveBtn.textContent === '✗ Error') _syncDirty(); }, 2000);
        }
    }

    saveBtn.onclick = () => {
        if (ft.editor) doSave(ft.editor.state.doc.toString());
    };

    if (/\.pdf$/i.test(name)) {
        editorWrap.textContent = 'Loading…';
        readWorkspaceFile?.(name).then((rec: any) => {
            if (!rec?.content) {
                editorWrap.textContent = 'PDF preview unavailable — file is empty.';
                return;
            }
            // Detect whether content is actually a PDF binary.
            // Base64-encoded PDFs decode to bytes starting with %PDF-
            // Plain-text "PDFs" written by the AI won't have this signature.
            let isRealPdf: boolean = false;
            let pdfBytes: Uint8Array | null = null;
            if (rec.encoding === 'base64') {
                pdfBytes = _base64ToUint8?.(rec.content);
                if (pdfBytes) isRealPdf = pdfBytes[0] === 0x25 && pdfBytes[1] === 0x50; // %P
            } else {
                isRealPdf = rec.content.trimStart().startsWith('%PDF-');
            }

            if (!isRealPdf) {
                // Show as plain text — the AI wrote text content to a .pdf file
                editorWrap.textContent = '';
                editorWrap.style.cssText = 'flex:1;overflow:auto;padding:14px 16px;';
                const pre = document.createElement('pre');
                pre.style.cssText = 'margin:0;font-family:inherit;font-size:13px;white-space:pre-wrap;word-break:break-word;';
                pre.textContent = rec.encoding === 'base64'
                    ? '[Binary file — not a valid PDF]'
                    : rec.content;
                editorWrap.appendChild(pre);
                return;
            }

            if (!ft.tab.isConnected) return;   // closed while loading: nothing would revoke a URL made now (codex R345)
            const blob = pdfBytes
                ? new Blob([pdfBytes as BlobPart], { type: 'application/pdf' })
                : new Blob([rec.content], { type: 'application/pdf' });
            const url = URL.createObjectURL(blob);
            ft._blobUrl = url;
            editorWrap.textContent = '';
            editorWrap.style.cssText = 'flex:1;display:flex;padding:0;overflow:hidden;height:100%;';
            const iframe = document.createElement('iframe');
            iframe.title = 'PDF preview';
            iframe.style.cssText = 'flex:1;border:none;width:100%;height:100%;';
            iframe.src = url;
            editorWrap.appendChild(iframe);
        }).catch((e: any) => { editorWrap.textContent = 'Error loading PDF: ' + e.message; });
        return;
    }

    if (/\.(xlsx|xls|ods)$/i.test(name)) {
        editorWrap.textContent = 'Loading…';
        readWorkspaceFile?.(name).then(async (rec: any) => {
            // The reader is a script that may still be downloading (or have failed earlier): wait for it, retrying a failed one.
            const XL = (globalThis as any).XLSX ?? await (window as any).documentLibrary?.('XLSX', 'script[src*="xlsx"]').catch(() => null);
            if (!rec?.content || !XL) {
                editorWrap.textContent = 'Spreadsheet preview unavailable.';
                return;
            }
            const bytes = rec.encoding === 'base64'
                ? _base64ToUint8?.(rec.content)
                : new TextEncoder().encode(rec.content);
            if (!bytes) { editorWrap.textContent = 'Could not decode spreadsheet.'; return; }
            // The row cap below only limits what is drawn: parsing builds every cell first, and a workbook that unzips to gigabytes froze the tab (ZE33 SH1).
            if (bytes.length > 25 * 1024 * 1024) { editorWrap.textContent = `This spreadsheet is ${(bytes.length / 1048576).toFixed(0)} MB, too large to preview here. Download it to open it elsewhere.`; return; }
            const wb = XL.read(await fixXlsxCharRefs(bytes), { type: 'array' });
            editorWrap.textContent = '';
            editorWrap.style.cssText = 'flex:1;overflow:auto;padding:12px;';
            wb.SheetNames.forEach((sheetName: any) => {
                const label = document.createElement('div');
                label.style.cssText = 'font-weight:600;font-size:12px;color:var(--muted);margin:8px 0 4px;';
                label.textContent = sheetName;
                editorWrap.appendChild(label);
                // Built from cell values with DOM calls: sheet_to_html leaves cell text unescaped in an attribute.
                const rows = XL.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false, defval: '' });
                const wrap = document.createElement('div');
                wrap.style.cssText = 'overflow-x:auto;margin-bottom:12px;';
                const style = document.createElement('style');
                style.textContent = SHEET_TABLE_CSS;
                wrap.appendChild(style);
                wrap.appendChild(buildSheetTable(document, rows));
                editorWrap.appendChild(wrap);
            });
        }).catch((e: any) => { editorWrap.textContent = 'Error loading spreadsheet: ' + e.message; });
        return;
    }

    if (previewKind === 'legacy-office') {
        editorWrap.textContent = '';
        editorWrap.style.cssText = 'flex:1;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px;padding:16px;text-align:center;';
        editorWrap.textContent = 'This legacy Office format cannot be previewed in the browser — download the file to open it, or ask the agent to convert it to .docx / .pptx / PDF.';
        return;
    }

    if (previewKind === 'pptx' || previewKind === 'odf' || previewKind === 'docx') {
        editorWrap.textContent = 'Loading…';
        readWorkspaceFile?.(name).then(async (rec: any) => {
            if (!rec?.content) { editorWrap.textContent = 'Preview unavailable — file is empty.'; return; }
            const bytes = rec.encoding === 'base64' ? _base64ToUint8?.(rec.content) : new TextEncoder().encode(rec.content);
            if (!bytes) { editorWrap.textContent = 'Could not decode the file.'; return; }
            editorWrap.textContent = '';
            editorWrap.style.cssText = 'flex:1;overflow:auto;padding:16px 20px;box-sizing:border-box;';
            if (previewKind === 'docx') {
                // mammoth's HTML goes into a script-less sandboxed frame, never into the page itself.
                const mammoth = (globalThis as any).mammoth ?? await (window as any).documentLibrary?.('mammoth', 'script[src*="mammoth"]').catch(() => null);   // fetched on first use (workspace.ts)
                if (!mammoth) { editorWrap.textContent = 'Document reader could not load; check the connection and reopen the file.'; return; }
                const html = (await mammoth.convertToHtml({ arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) })).value;
                editorWrap.style.cssText = 'flex:1;display:flex;padding:0;overflow:hidden;height:100%;';
                const frame = document.createElement('iframe');
                frame.title = 'Document preview';
                frame.setAttribute('sandbox', '');
                frame.style.cssText = 'flex:1;border:none;width:100%;height:100%;background:#fff;';
                frame.srcdoc = '<!DOCTYPE html><meta charset="utf-8">' + sandboxCspMeta() + '<style>body{font:15px/1.55 system-ui,sans-serif;max-width:46em;margin:0 auto;padding:20px;color:#222}img{max-width:100%}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:4px 8px}</style>' + html;
                editorWrap.appendChild(frame);
                return;
            }
            if (previewKind === 'pptx') {
                const slides = pptxSlides(bytes);
                if (!slides.length) { editorWrap.textContent = 'No slides found in this presentation.'; return; }
                slides.forEach((text, i) => {
                    const card = document.createElement('div');
                    card.style.cssText = 'border:1px solid var(--border,#444);border-radius:6px;padding:12px 16px;margin:0 0 12px;max-width:820px;';
                    const h = document.createElement('div');
                    h.style.cssText = 'font-size:11px;color:var(--muted);margin-bottom:6px;';
                    h.textContent = `Slide ${i + 1}`;
                    const body = document.createElement('div');
                    body.style.cssText = 'white-space:pre-wrap;font-size:14px;';
                    body.textContent = text || '(no text)';
                    card.append(h, body);
                    editorWrap.appendChild(card);
                });
                const note = document.createElement('div');
                note.style.cssText = 'font-size:12px;color:var(--muted);';
                note.textContent = 'Text outline only — download the file for layout, images and notes.';
                editorWrap.appendChild(note);
                return;
            }
            const pre = document.createElement('pre');
            pre.style.cssText = 'margin:0;font-family:inherit;font-size:14px;white-space:pre-wrap;word-break:break-word;';
            pre.textContent = odfText(bytes) || '(no text)';
            editorWrap.appendChild(pre);
        }).catch((e: any) => { editorWrap.textContent = 'Error loading document: ' + e.message; });
        return;
    }

    if (previewKind === 'audio' || previewKind === 'video') {
        editorWrap.textContent = 'Loading…';
        readWorkspaceFile?.(name).then((rec: any) => {
            if (!rec?.content) { editorWrap.textContent = 'Preview unavailable — file is empty.'; return; }
            const bytes = rec.encoding === 'base64' ? _base64ToUint8?.(rec.content) : new TextEncoder().encode(rec.content);
            if (!bytes) { editorWrap.textContent = 'Could not decode the file.'; return; }
            if (!ft.tab.isConnected) return;   // closed while loading (codex R345)
            const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: mimeOfName(name) }));
            ft._blobUrl = url;
            editorWrap.textContent = '';
            editorWrap.style.cssText = 'flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;padding:16px;box-sizing:border-box;overflow:auto;';
            const el = document.createElement(previewKind) as HTMLMediaElement;
            el.controls = true; el.preload = 'metadata'; el.src = url;
            el.style.cssText = previewKind === 'video' ? 'max-width:100%;max-height:100%;border-radius:4px;background:#000;' : 'width:min(100%,520px);';
            const fail = document.createElement('div');
            fail.style.cssText = 'display:none;color:var(--muted);font-size:13px;text-align:center;';
            fail.textContent = `Your browser cannot play this ${previewKind} format — download the file to open it.`;
            el.onerror = () => { el.style.display = 'none'; fail.style.display = ''; };
            editorWrap.append(el, fail);
        }).catch((e: any) => { editorWrap.textContent = `Error loading ${previewKind}: ` + e.message; });
        return;
    }

    if (previewKind === 'image') {
        editorWrap.textContent = 'Loading…';
        (readFileAsDataUrl?.(name) ?? agentReadFile(name)).then((dataUrl: any) => {
            editorWrap.textContent = '';
            editorWrap.style.cssText = 'display:flex;align-items:flex-start;justify-content:center;padding:16px;box-sizing:border-box;overflow:auto;';
            const img = document.createElement('img');
            img.src = dataUrl;
            img.alt = name.split('/').pop();
            img.style.cssText = 'max-width:100%;height:auto;border-radius:4px;box-shadow:0 2px 12px rgba(0,0,0,0.3);';
            img.onerror = () => {
                editorWrap.textContent = 'Your browser cannot display this image format — download the file to open it.';
                editorWrap.style.cssText = 'flex:1;display:flex;align-items:center;justify-content:center;color:var(--muted);font-size:13px;padding:16px;text-align:center;';
            };
            editorWrap.appendChild(img);
        }).catch((e: any) => {
            editorWrap.textContent = 'Error loading image: ' + e.message;
        });
        return;
    }

    if (/\.md$/i.test(name)) {
        editorWrap.textContent = 'Loading…';
        agentReadFile(name).then(async (content: any) => {
            ft.savedContent = content;
            editorWrap.textContent = '';
            editorWrap.style.cssText = 'flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden;';

            // Rendered preview div — shown by default
            const previewDiv = document.createElement('div');
            previewDiv.className = 'agent-response-text md-file-preview';
            previewDiv.style.cssText = 'flex:1;overflow:auto;padding:16px 20px;box-sizing:border-box;';
            const _refreshPreview = (src: string) => {
                previewDiv.innerHTML = renderMarkdown?.(src) ?? escapeHtml(src);
                processImgSlots?.(previewDiv);
                processFileLinks?.(previewDiv);
            };
            _refreshPreview(content);
            editorWrap.appendChild(previewDiv);
            saveBtn.style.display = 'none';

            // Editor wrap — created lazily, hidden initially
            const editWrap = document.createElement('div');
            editWrap.style.cssText = 'flex:1;min-height:0;display:none;flex-direction:column;overflow:hidden;';
            editorWrap.appendChild(editWrap);

            let _mdShowPreview = true;
            if (_mdToggleBtn) {
                _mdToggleBtn.onclick = async () => {
                    if (_mdShowPreview) {
                        // Switch to edit mode
                        _mdShowPreview = false;
                        _mdToggleBtn!.textContent = '👁 Preview';
                        previewDiv.style.display = 'none';
                        editWrap.style.display = 'flex';
                        saveBtn.style.display = '';
                        if (!ft.editor) {
                            // One editor however often the button is pressed while it loads (the editor library
                            // comes from the network): a second press used to start a second editor in the same panel.
                            ft._editorLoading ||= createEditor(editWrap, name, ft.savedContent, {
                                onSave: doSave,
                                onChange(newContent: string) {
                                    const dirty = !_sameText(newContent, ft.savedContent);
                                    saveBtn.textContent = dirty ? '↑ Save ●' : '↑ Save';
                                    saveBtn.classList.toggle('file-unsaved', dirty);
                                },
                            });
                            const made = await ft._editorLoading;
                            ft._editorLoading = null;
                            // Closed while it loaded: the close handler saw no editor, so the one that arrives is destroyed here, as on the ordinary open path (codex A10).
                            if (fileTabs.get(name) !== ft) { if (made && made !== ft.editor) { try { made.destroy?.(); } catch {} } return; }
                            if (!ft.editor) ft.editor = made;
                            if (!ft.editor) saveBtn.style.display = 'none';
                        }
                    } else {
                        // Switch to preview mode
                        _mdShowPreview = true;
                        _mdToggleBtn!.textContent = '✎ Edit';
                        editWrap.style.display = 'none';
                        previewDiv.style.display = '';
                        _refreshPreview(ft.editor?.state.doc.toString() ?? ft.savedContent);
                        saveBtn.style.display = 'none';
                    }
                };
            }
        }).catch((e: any) => {
            editorWrap.innerHTML = '';
            const pre = document.createElement('pre');
            pre.className = 'file-panel-pre';
            pre.textContent = 'Error: ' + e.message;
            editorWrap.appendChild(pre);
            saveBtn.style.display = 'none';
        });
        return;
    }

    agentReadFile(name).then(async (content: any) => {
        ft.savedContent = content;
        editorWrap.textContent = '';

        // Plain <pre> fallback for very large files
        if (content.length > 800_000) {
            const pre = document.createElement('pre');
            pre.className = 'file-panel-pre';
            pre.textContent = content;
            editorWrap.appendChild(pre);
            saveBtn.style.display = 'none';
            return;
        }

        ft.editor = await createEditor(editorWrap, name, content, {
            onSave: doSave,
            onChange(newContent: any) {
                const dirty = !_sameText(newContent, ft.savedContent);
                saveBtn.textContent = dirty ? '↑ Save ●' : '↑ Save';
                saveBtn.classList.toggle('file-unsaved', dirty);
            },
        });

        // The tab was closed while the editor (and its language pack) loaded: the view would live on in a detached panel, and the close handler never saw it (review of 2287122).
        if (fileTabs.get(name) !== ft) { try { ft.editor?.destroy?.(); } catch {} ft.editor = null; return; }
        // The file changed on disk meanwhile and there was no editor to tell: it opens with what is there now.
        if (ft.editor && typeof ft._latestOnDisk === 'string' && ft._latestOnDisk !== content) {
            setEditorContent(ft.editor, ft._latestOnDisk);
            ft.savedContent = ft._latestOnDisk;
        }
        ft._latestOnDisk = undefined;

        if (!ft.editor) {
            // createEditor fell back to <pre> — hide save button
            saveBtn.style.display = 'none';
        }
    }).catch((e: any) => {
        editorWrap.innerHTML = '';
        const pre = document.createElement('pre');
        pre.className = 'file-panel-pre';
        pre.textContent = 'Error: ' + e.message;
        editorWrap.appendChild(pre);
        saveBtn.style.display = 'none';
    });
}

// Coming back to this tab after working in another one: the shared workspace may have changed in between.
if (typeof window !== 'undefined') window.addEventListener('focus', () => {
    if (document.querySelector('#tab-content > .tab-panel.active[data-panel="workspace"]')) (window as any).renderFileList?.();
});

// Reloading or closing the page throws every editor buffer away just as Close does, and Close asks first (codex 382/383).
if (typeof window !== 'undefined') window.addEventListener('beforeunload', e => {
    for (const ft of fileTabs.values()) {
        if (ft.editor && !_sameText(ft.editor.state.doc.toString(), ft.savedContent)) { e.preventDefault(); (e as any).returnValue = ''; return; }
    }
});

function closeFileTab(name: any) {
    const ft = fileTabs.get(name);
    if (!ft) return;
    // Closing throws the editor buffer away: a buffer that differs from the saved file needs the user's say.
    if (ft.editor && !_sameText(ft.editor.state.doc.toString(), ft.savedContent)
        && !confirm(`"${name}" has unsaved changes.\n\nOK closes the tab and discards them; Cancel keeps the tab open so you can save.`)) {
        activateTab(name);
        return;
    }
    const wasActive = ft.tab.classList.contains('active');
    ft.editor?.destroy();
    if (ft._blobUrl) URL.revokeObjectURL(ft._blobUrl);
    ft.tab.remove();
    ft.panel.remove();
    fileTabs.delete(name);
    document.querySelectorAll('.workspace-file-row').forEach(r => {
        const n = r.querySelector('.workspace-file-name') as HTMLElement | null;
        if ((n?.dataset.fullname ?? n?.textContent) === name) r.classList.remove('tab-open');
    });
    if (wasActive) {
        const back = _prevTab !== name && (fileTabs.has(_prevTab) || document.querySelector(`#tab-content [data-panel="${_attrEsc(_prevTab)}"]`)) ? _prevTab : 'chat';   // a file tab's panel has no data-panel
        activateTab(back);
    }
}

// localStorage/sessionStorage polyfill injected into every sandboxed artifact iframe.
// Sandboxed iframes (no allow-same-origin) throw SecurityError on Storage access; the
// polyfill silently replaces the broken property with an in-memory Map-backed store so
// games and apps that use localStorage don't crash.
const _STORAGE_POLYFILL = `<script>(function(){function mk(){var d={};return{getItem:function(k){return k in d?d[k]:null},setItem:function(k,v){d[String(k)]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d={}},key:function(n){var k=Object.keys(d)[n];return k===undefined?null:k},get length(){return Object.keys(d).length}}};['localStorage','sessionStorage'].forEach(function(n){try{window[n].getItem('_')}catch(e){try{Object.defineProperty(window,n,{value:mk(),configurable:true})}catch(_){}}})})();<\/script>`;

function _wrapArtifact(content: any) {
    // Bare SVG document → wrap in HTML so the iframe renders it with full animation support.
    // Without this, srcdoc parses it as HTML quirks mode which breaks SMIL and some CSS anims.
    if (/^\s*(<\?xml[^>]*\?>\s*)?<svg[\s>]/i.test(content)) {
        return `<!DOCTYPE html><html><head>${_STORAGE_POLYFILL}<style>html,body{margin:0;background:#fff;display:flex;justify-content:center;align-items:flex-start;}svg{max-width:100%;height:auto;}</style></head><body>${content}</body></html>`;
    }
    // Inject the storage polyfill into HTML: right after <head> if present, else after the doctype.
    return injectIntoHead(content, _STORAGE_POLYFILL);
}

// The workspace file a page's reference points to, resolved as a browser would: relative to the
// referring file's folder, or from the workspace root for "/x" (or "/workspace/x"). Query and
// fragment are dropped. Preview pages are srcdoc documents with no base URL of their own, so
// without this "app.js" in app/index.html was looked up as the root's app.js.
export function resolvePageRef(ref: string, fromPath: string): string {
    const clean = ref.split(/[?#]/)[0].replace(/^\/workspace(?=\/|$)/, '');
    const dir = clean.startsWith('/') || !fromPath.includes('/') ? '' : fromPath.slice(0, fromPath.lastIndexOf('/') + 1);
    const parts: string[] = [];
    for (const seg of (dir + clean).split('/')) {
        if (!seg || seg === '.') continue;
        if (seg === '..') parts.pop(); else parts.push(seg);
    }
    return parts.join('/');
}

// A reference to a workspace file, not a URL scheme, protocol-relative URL or in-page anchor.
const _isLocalRef = (r: string) => !!r && !/^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(r.trim());

// A workspace file as a data: URL (binary files are stored as base64; SVG may be stored as text).
async function _dataUrlFor(name: string, deps?: Set<string>): Promise<string | null> {
    deps?.add(name);
    try { if (typeof readFileAsDataUrl === 'function') { const d = await readFileAsDataUrl(name); if (d) return d; } } catch {}
    try {
        const t = await agentReadFile(name);
        if (typeof t === 'string' && /\.svg$/i.test(name)) return 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(t);
    } catch {}
    return null;
}

// url(...) references to workspace files in CSS become data: URLs, resolved from fromPath (the
// stylesheet's own file, or the page for inline <style>).
async function _inlineCssUrls(css: string, fromPath: string, deps?: Set<string>): Promise<string> {
    return _replaceAsync(css, /url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, async (m: any, q: any, val: any) => {
        if (!_isLocalRef(val)) return m;
        const d = await _dataUrlFor(resolvePageRef(val, fromPath), deps);
        return d ? `url(${q || '"'}${d}${q || '"'})` : m;
    });
}

// Re-exports (`export { a } from './x.js'`, `export * from './x.js'`) pull a file in like an import does. The inliner used to follow only `import`, and
// stripped `export { a }` but left `from './x.js'` behind: "SyntaxError: Unexpected string" on a page that works in a browser, and a task blocked by the
// page check (kanbanflow set 2, brownfield: the very refactor the task asked for).
const _IMPORT_RE = /^\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]\s*;?/gm;
const _REEXPORT_RE = /^\s*export\s+(\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+['"]([^'"]+)['"]\s*;?/gm;
const _isLocalRef2 = (dep: string) => !dep.startsWith('http') && !dep.startsWith('//') && (dep.startsWith('./') || dep.startsWith('../') || dep.startsWith('/'));
/** The local files a module source imports or re-exports, in order. */
function _localModuleDeps(src: string): string[] {
    const out: string[] = [];
    for (const re of [_IMPORT_RE, _REEXPORT_RE]) { re.lastIndex = 0; let m: RegExpExecArray | null; while ((m = re.exec(src)) !== null) { const dep = m[re === _IMPORT_RE ? 1 : 2]; if (_isLocalRef2(dep) && !out.includes(dep)) out.push(dep); } }
    return out;
}
/** The source with import/export syntax removed (everything is concatenated into one scope); `export { a as b } from` keeps its alias as `var b = a;`. */
// `export { default as x } from` is not aliased: once `export default` is stripped there is no name to alias, and `var x = default;` was a syntax error (review of 0e6582a).
function _stripModuleSyntax(src: string): string {
    return src
        .replace(_REEXPORT_RE, (_m, what: string) => (what.startsWith('{') ? what.slice(1, -1).split(',') : []).map(x => /^\s*([\w$]+)\s+as\s+([\w$]+)\s*$/.exec(x)).filter((a): a is RegExpExecArray => !!a && a[1] !== a[2] && a[1] !== 'default' && a[2] !== 'default').map(a => `var ${a[2]} = ${a[1]};`).join(' '))
        .replace(/^\s*import\s+(?:[^'"]*?\s+from\s+)?['"][^'"]+['"]\s*;?/gm, '')
        .replace(/^\s*export\s+default\s+/gm, '')
        .replace(/^\s*export\s+\{[^}]*\}\s*;?/gm, '')
        .replace(/^(\s*)export\s+((?:async\s+)?(?:function|class|const|let|var)\s)/gm, '$1$2');
}

// Recursively inline a JS module: strip import/export statements, inline imported files first.
// visited guards against circular imports.
async function _inlineJsModule(path: any, readFile: any, visited = new Set()): Promise<string> {
    if (visited.has(path)) return '';
    visited.add(path);
    let src = '';
    try { src = await readFile(path) ?? ''; } catch { return ''; }

    // Local files this one imports or re-exports; bare specifiers ('vue', 'react', 'pyodide', …) are npm-style and cannot be inlined from the workspace.
    const imports = _localModuleDeps(src).map(dep => resolvePageRef(dep, path));

    // Recursively inline dependencies first
    const depSrcs: string[] = await Promise.all(imports.map(d => _inlineJsModule(d, readFile, visited)));

    const stripped = _stripModuleSyntax(src);

    return [...depSrcs, stripped].join('\n');
}

// Inline external CSS and JS file references so the HTML is self-contained for srcdoc.
// Handles: <link rel="stylesheet" href="...">, <script src="..." [type="module"]>,
//          inline <script> blocks containing static ES import statements.
// `deps`, when given, collects every workspace path the page reads (found or not), so a later write can tell whether it matters to the page.
const _WINDOW_OWNED = /^(?:location|name|status|top|parent|self|window|document|history|opener|closed|frames|length|event|origin|navigator|screen|performance|console|localStorage|sessionStorage)$/;
/** The value of an HTML attribute in a tag: quoted either way, or unquoted, with optional spaces around `=` (codex R467, R471, R472). */
const _attrOf = (tag: string, name: string): string | null => {
    const m = new RegExp(`(?:^|[^\\w-])${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s"'>]+))`, 'i').exec(tag);
    return m ? (m[1] ?? m[2] ?? m[3]) : null;
};
async function _inlineWorkspaceRefs(html: any, pagePath = '', deps?: Set<string>) {
    const readFileRaw = typeof agentReadFile === 'function' ? agentReadFile : null;
    if (!readFileRaw) return html;
    const readFile = deps ? (p: string) => { deps.add(p); return readFileRaw(p); } : readFileRaw;
    const ref = (r: string) => resolvePageRef(r, pagePath);

    // Inline <link rel="stylesheet" href="...">
    html = await _replaceAsync(html,
        /<link\b[^>]*>/gi,
        async (match: any) => {
            // Any attribute order, and the media query stays on the sheet (a print sheet must not style the screen preview) (codex R467, R468).
            if (!/\bstylesheet\b/i.test(_attrOf(match, 'rel') ?? '') || /\balternate\b/i.test(_attrOf(match, 'rel') ?? '')) return match;   // an alternate stylesheet is not applied by default (review of 7bd4d5d)
            const href = _attrOf(match, 'href');
            if (!href || href.startsWith('http') || href.startsWith('//')) return match;
            try {
                const css = await readFile(ref(href));
                if (css == null) return match;
                const media = _attrOf(match, 'media');
                return `<style${media ? ` media="${media.replace(/"/g, '&quot;')}"` : ''}>\n${await _inlineCssUrls(css, ref(href), deps)}\n</style>`;
            } catch { return match; }
        });

    // Remaining url(...) in the page's own <style> blocks resolve from the page.
    html = await _replaceAsync(html, /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
        async (m: any, open: any, css: any, close: any) => `${open}${await _inlineCssUrls(css, pagePath, deps)}${close}`);

    // Workspace images, media and icons in the page's tags become data: URLs: a srcdoc page has no
    // base URL, so a relative src/href in it would not load.
    // A large src that a script also loads by path is tagged data-fg-asset: the fetch shim then reads it from the
    // element instead of the page carrying a second copy of the same bytes.
    const markupAssets = new Set<string>();
    html = await _replaceAsync(html, /<(img|audio|video|source|track|input|embed|link)\b[^>]*>/gi, async (tag: any, name: any) => {
        if (name.toLowerCase() === 'link' && !/\brel=["'][^"']*\b(?:icon|apple-touch-icon|preload)\b/i.test(tag)) return tag;
        let shared = '';
        const out = await _replaceAsync(tag, /\b(src|href|poster)\s*=\s*(?:(["'])([^"']*)\2|([^\s"'>]+))/gi, async (m: any, attr: any, q0: any, qv: any, bare: any) => {
            const q = q0 || '"', val = q0 ? qv : bare;   // unquoted values and spaces around = are valid HTML (codex R471, R472)
            if (!_isLocalRef(val)) return m;
            const d = await _dataUrlFor(ref(val), deps);
            if (d && attr.toLowerCase() === 'src' && !shared && d.length > 4096 && /^(img|audio|video|source|embed)$/i.test(name)) { shared = ref(val); markupAssets.add(shared); }
            return d ? `${attr}=${q}${d}${q}` : m;
        });
        return shared ? out.replace(/^<\w+/, (m: any) => `${m} data-fg-asset="${shared.replace(/"/g, '&quot;')}"`) : out;
    });

    // Inline <script src="..." [type="module"]>
    // Note: check `match` (full tag) for type="module" — `attrs` only captures before src=,
    // so <script src="..." type="module"> would miss the attribute if checked via attrs.
    html = await _replaceAsync(html,
        /<script\b[^>]*\bsrc\s*=[^>]*><\/script>/gi,
        async (match: any) => {
            const src = _attrOf(match, 'src');
            if (!src || src.startsWith('http') || src.startsWith('//')) return match;
            try {
                const isModule = /^module$/i.test(_attrOf(match, 'type') ?? '');   // quoted or not, with spaces around `=` (review of 7bd4d5d)
                const js = isModule
                    ? await _inlineJsModule(ref(src), readFile)
                    : await readFile(ref(src));
                if (js == null) return match;
                return `<script>\n${js}\n</script>`;
            } catch { return match; }
        });

    // Inline static ES import statements inside inline <script> blocks.
    // Agent-generated HTML often writes <script>import {x} from './x.js'</script> without
    // type="module", which causes "Unexpected token 'import'" in a classic script context.
    // We handle it the same way as <script src="..." type="module">: recursively inline the
    // imported workspace files and strip import/export keywords, yielding a classic script.
    // External imports (http//) are left as-is so the browser can handle them natively.
    const _STATIC_IMPORT_RE = /^\s*import\s+(?:(?:\*\s+as\s+\w+|(?:\w+|{[^}]*})(?:\s*,\s*(?:\*\s+as\s+\w+|\w+|{[^}]*}))*)\s+from\s+)?['"][^'"]+['"]\s*;?/m;
    html = await _replaceAsync(html,
        /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
        async (match: any, attrs: any, content: any) => {
            // Skip external-src scripts (already handled above) and scripts without static imports.
            if (/\bsrc=/i.test(attrs)) return match;
            if (!_STATIC_IMPORT_RE.test(content)) return match;
            try {
                const localDeps: string[] = _localModuleDeps(content).map(dep => ref(dep));
                if (!localDeps.length) {
                    // All imports are external (http/CDN) — the browser handles them natively,
                    // but only in a module script.  If the tag lacks type="module", add it so
                    // the browser doesn't throw "Unexpected token 'import'" on the import syntax.
                    if (/\btype=["']module["']/i.test(attrs)) return match;
                    const modAttrs = (attrs.trim() ? attrs.trim() + ' ' : '') + 'type="module"';
                    return `<script ${modAttrs}>${content}</script>`;
                }
                const depSrcs = await Promise.all(localDeps.map(d => _inlineJsModule(d, readFile)));
                // Strip static import/export declarations from the inline script body.
                const stripped = _stripModuleSyntax(content);
                const cleanAttrs = attrs.replace(/\s*\btype=["']module["']/gi, '').trim();
                return `<script${cleanAttrs ? ' ' + cleanAttrs : ''}>\n${[...depSrcs, stripped].join('\n')}\n</script>`;
            } catch { return match; }
        });

    // Promote top-level const/let declarations to window.X so inline event handlers
    // (onclick="fetchData()") can reach them.  This applies to BOTH classic and
    // type="module" scripts: in a classic script, const/let are script-scoped (not
    // window properties); in a module script they are module-scoped.  Either way,
    // event attribute handlers (onclick="fetchData()") look up the name on window
    // and never find it unless we promote it.
    // Only column-0 simple-identifier declarations are promoted; destructuring
    // (const {a}=, const [a]=) and indented/nested declarations are left alone.
    html = html.replace(
        /<script\b([^>]*)>([\s\S]*?)<\/script>/gi,
        (match: any, attrs: any, content: any) => {
            if (/\bsrc=/i.test(attrs)) return match; // external src — skip
            // Not a name the window already owns: `const location = {…}` became `window.location = {…}` and navigated the preview, `const name` is coerced to a
            // string (codex R465).
            const out = content.replace(
                /^(const|let)\s+([a-zA-Z_$][\w$]*)\s*=/gm,
                (m: any, _kw: any, id: any) => _WINDOW_OWNED.test(id) ? m : `window.${id} =`
            );
            return out === content ? match : `<script${attrs}>${out}</script>`;
        }
    );

    // Scan for quoted asset paths (audio, images, fonts) referenced in the inlined scripts.
    // For any that exist in the workspace, build a fetch() interceptor so runtime fetches resolve.
    // Data files too: a page that does fetch('data.json') got a CORS error from origin 'null' in the preview and in check_page, and
    // the agent replaced the file with mock data pasted into the script (Autopilot exploration 2026-10-27, AE-08).
    const assetRe = /["']([^"']+\.(?:wav|mp3|ogg|flac|aac|png|jpg|jpeg|gif|webp|svg|ico|woff2?|ttf|eot|json|geojson|csv|tsv|txt|xml))["']/gi;
    const assetPaths = new Set<string>();
    let am: RegExpExecArray | null;
    while ((am = assetRe.exec(html)) !== null) {
        const p = am[1];
        if (!p.startsWith('http') && !p.startsWith('//') && !p.startsWith('data:')) assetPaths.add(p);
    }
    const assetMap: Record<string, any> = {};
    const readDataUrl = typeof readFileAsDataUrl === 'function' ? readFileAsDataUrl : null;
    if (readDataUrl) {
        await Promise.all([...assetPaths].map(async p => {
            deps?.add(ref(p));
            if (markupAssets.has(ref(p))) { assetMap[p] = '@' + ref(p); return; }   // already in the page as an element's src
            try { const d = await readDataUrl(ref(p)); if (d) assetMap[p] = d; }
            catch { try { const d = await _textDataUrl(ref(p)); if (d) assetMap[p] = d; } catch {} }
        }));
    }

    // Build shims to inject before </head>:
    // 1. Passive event listener fix — Chrome blocks preventDefault() in default-passive touch listeners.
    // 2. Fetch interceptor — serves workspace asset files by data URL; falls back to silent WAV for
    //    missing audio so the game doesn't 404 and the AudioManager degrades cleanly.
    // 3. CORS proxy — relays cross-origin GET requests to this page (_relayPreviewFetch), which
    //    fetches them through the FG proxy, so agent-written HTML apps can fetch external APIs
    //    without CORS errors and without hardcoding 3rd-party proxies.
    const mapJson = JSON.stringify(Object.fromEntries(Object.keys(assetMap).sort().map(k => [k, assetMap[k]]))).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');   // a file name with </script> must not end the shim's script block (R129a-1); reads finish in any order; the page text, and so its crash fingerprint, must not depend on it (review of 51c9010)
    const _proxyUrl = typeof getEffectiveProxy === 'function' ? getEffectiveProxy() : '';
    const shimTag = `<script>
(function(){
/* 1. localStorage shim — srcdoc sandboxes lack allow-same-origin so localStorage throws;
      provide an in-memory drop-in so artifacts that use it degrade gracefully */
try { window.localStorage; } catch(e) {
  const _ls={};
  Object.defineProperty(window,'localStorage',{get:function(){return{
    getItem:function(k){return Object.prototype.hasOwnProperty.call(_ls,k)?_ls[k]:null;},
    setItem:function(k,v){_ls[k]=String(v);},
    removeItem:function(k){delete _ls[k];},
    clear:function(){Object.keys(_ls).forEach(function(k){delete _ls[k];});},
    get length(){return Object.keys(_ls).length;},
    key:function(i){return Object.keys(_ls)[i]??null;}
  };},configurable:true});
}
/* 2. passive touch fix */
/* Chrome only makes touchstart/touchmove passive by default on window, document, html and body; any other
   target (a canvas, a library's element) is already non-passive, so leave those listeners alone. */
const _ael=EventTarget.prototype.addEventListener;
EventTarget.prototype.addEventListener=function(t,f,p){
  if((t==='touchstart'||t==='touchmove')&&
     (this===window||this===document||this===document.documentElement||this===document.body)){
    if(p==null||typeof p==='boolean')p={passive:false,capture:p===true};
    else if(typeof p==='object'&&!('passive' in p))p=Object.assign({},p,{passive:false});
  }
  return _ael.call(this,t,f,p);
};
/* 3. fetch interceptor: workspace assets + silent-audio fallback + CORS proxy */
const _M=${mapJson};
const _PX=${JSON.stringify(_proxyUrl)};
const _silentWav=(function(){
  const b=new Uint8Array(46),v=new DataView(b.buffer); /* 44-byte header + 2-byte sample */
  [82,73,70,70].forEach(function(x,i){b[i]=x;});
  v.setUint32(4,38,true); /* RIFF chunk size = 36 + 2 data bytes */
  [87,65,86,69].forEach(function(x,i){b[i+8]=x;});
  [102,109,116,32].forEach(function(x,i){b[i+12]=x;});
  v.setUint32(16,16,true);v.setUint16(20,1,true);v.setUint16(22,1,true);
  v.setUint32(24,44100,true);v.setUint32(28,88200,true);
  v.setUint16(32,2,true);v.setUint16(34,16,true);
  [100,97,116,97].forEach(function(x,i){b[i+36]=x;});
  v.setUint32(40,2,true); /* data chunk size = 2 bytes (one 16-bit zero sample) */
  /* b[44] and b[45] are already 0 — the silent sample */
  let s='';for(let i=0;i<b.length;i++)s+=String.fromCharCode(b[i]);
  return 'data:audio/wav;base64,'+btoa(s);
})();
const _blobs={};
/* assets the page already carries as an element's src (tagged data-fg-asset): read from there, snapshotted as the
   elements are parsed so a script removing one later does not lose them */
const _D=Object.create(null);   /* a path such as constructor must not find an inherited function (codex R740) */
function _snap(){document.querySelectorAll('[data-fg-asset]').forEach(function(el){const k=el.getAttribute('data-fg-asset'),v=el.getAttribute('src');if(k&&v&&!_D[k])_D[k]=v;});}
try{new MutationObserver(_snap).observe(document,{childList:true,subtree:true});}catch(e){}   /* catches an element a script removes while the page is still parsing */
_ael.call(document,'DOMContentLoaded',_snap);
function _domAsset(k){return new Promise(function(res){const go=function(){_snap();res(_D[k]||null);};if(document.readyState==='loading')_ael.call(document,'DOMContentLoaded',go);else go();});}
function _dataUrlResponse(dataUrl){
  /* decode each asset once; later fetches reuse the Blob */
  let bl=_blobs[dataUrl];
  if(!bl){
    const k=dataUrl.indexOf(','),head=dataUrl.slice(0,k),mt=head.split(':')[1].split(';')[0];
    if(!/;base64$/i.test(head)){bl=_blobs[dataUrl]=new Blob([decodeURIComponent(dataUrl.slice(k+1))],{type:mt});}   /* a text SVG is percent-encoded, not base64 (codex R458) */
    else{
      const b=atob(dataUrl.slice(k+1)),a=new Uint8Array(b.length);
      for(let i=0;i<b.length;i++)a[i]=b.charCodeAt(i);
      bl=_blobs[dataUrl]=new Blob([a],{type:mt});
    }
  }
  return Promise.resolve(new Response(bl));
}
const _audioExts=/\\.(wav|mp3|ogg|flac|aac|m4a)$/i;
const _SAFE_H=new Set(['accept','accept-language','cache-control','referer','x-requested-with']);
/* The sandbox gives this frame Origin "null", which the proxy rejects, so cross-origin GETs are
   relayed to the parent page, which fetches them through the proxy with its own origin. */
const _pend={};let _seq=0;
const _NULL_BODY=new Set([101,204,205,304]);
window.addEventListener('message',function(e){
  const d=e.data;
  if(e.source!==parent||!d||d.type!=='fg-fetch-result'||!_pend[d.id])return;
  const p=_pend[d.id];delete _pend[d.id];
  if(d.error)p.rej(new TypeError('Failed to fetch '+p.url+': '+d.error));
  else p.res(new Response(_NULL_BODY.has(d.status)?null:d.body,{status:d.status,statusText:d.statusText,headers:d.headers}));
});
function _relay(u,headers,sig){
  return new Promise(function(res,rej){
    const abort=function(){rej(new DOMException('The operation was aborted.','AbortError'));};
    if(sig&&sig.aborted){abort();return;}
    const id=++_seq;
    _pend[id]={res:res,rej:rej,url:u};
    if(sig)sig.addEventListener('abort',function(){if(_pend[id]){delete _pend[id];abort();}});
    parent.postMessage({type:'fg-fetch',id:id,url:u,headers:headers},'*');
  });
}
const _F=window.fetch;
window.fetch=function(u,opts){
  if(u instanceof URL)u=u.href;
  if(typeof u==='string'){
    /* workspace assets + silent audio */
    if(!u.startsWith('http')&&!u.startsWith('//')&&!u.startsWith('data:')){
      if(Object.prototype.hasOwnProperty.call(_M,u)){   /* not constructor, toString, __proto__ (codex R455) */
        if(_M[u][0]!=='@') return _dataUrlResponse(_M[u]);
        const _self=this;
        return _domAsset(_M[u].slice(1)).then(function(d){return d?_dataUrlResponse(d):_F.call(_self,u,opts);});
      }
      if(_audioExts.test(u)) return _dataUrlResponse(_silentWav);
    }
    /* CORS proxy: relay cross-origin GET requests to the parent page */
    if(_PX&&(u.startsWith('https://')||u.startsWith('http://'))){
      const _m=((opts&&opts.method)||'GET').toUpperCase();
      if(_m==='GET'){
        const _hd={};
        try{
          const _h=opts&&opts.headers?(opts.headers instanceof Headers?Object.fromEntries(opts.headers.entries()):opts.headers):{};
          for(const[k,v]of Object.entries(_h||{}))if(_SAFE_H.has(k.toLowerCase()))_hd[k]=String(v);
        }catch{}
        return _relay(u,_hd,opts&&opts.signal);
      }
    }
  }
  return _F.call(this,u,opts);
};
})();
</script>
`;
    // Tag names are case-insensitive: </HEAD> used to take the fallback that put the shim before the doctype (codex R412).
    { const hc = headCloseStart(html); html = hc >= 0 ? html.slice(0, hc) + shimTag + html.slice(hc) : injectIntoHead(html, shimTag); }   // the real </head>, not one in a comment or script string (S8)
    // Local privacy level: the page's own fetch/XHR may reach only this machine (the CSP must precede the scripts).
    const _csp = sandboxCspMeta();
    if (_csp) html = injectIntoHead(html, _csp);

    return html;
}

// Async string replace helper — callback receives (match, ...groups) and returns a Promise.
async function _replaceAsync(str: any, re: any, asyncFn: any) {
    const matches: any[] = [];
    str.replace(re, (match: any, ...args: any[]) => { matches.push({ match, args }); return match; });
    const results = await Promise.all(matches.map(({ match, args }) => asyncFn(match, ...args)));
    let i = 0;
    return str.replace(re, () => results[i++]);
}

// Preview iframes are sandboxed without allow-same-origin, so their requests carry Origin "null",
// which the CF proxy rejects. Their fetch shim posts cross-origin GETs here instead; this page
// fetches them through the proxy with its own origin and posts the response back.
const _RELAY_SAFE_HEADERS = new Set(['accept', 'accept-language', 'cache-control', 'referer', 'x-requested-with']);

function _isPreviewWindow(win: MessageEventSource | null): boolean {
    if (!win) return false;
    for (const f of document.querySelectorAll('iframe.artifact-iframe'))
        if ((f as HTMLIFrameElement).contentWindow === win) return true;
    return false;
}

async function _relayPreviewFetch(e: MessageEvent) {
    const d = e.data;
    if (!d || d.type !== 'fg-fetch' || typeof d.id !== 'number' || typeof d.url !== 'string') return;
    if (!_isPreviewWindow(e.source)) return;
    const src = e.source as Window;
    await _relayFetch(d, (msg, transfer) => src.postMessage(msg, '*', transfer ?? []));
}

// The same request, from a page checked in the separate window (it arrives over that tab's own channel); the answer goes back the same way.
async function _relayFetch(d: any, reply: (msg: any, transfer?: Transferable[]) => void) {
    try {
        const proxy = typeof getEffectiveProxy === 'function' ? getEffectiveProxy() : '';
        if (!proxy) throw new Error('no CORS proxy configured');
        const _parsedRelayUrl = new URL(d.url);
        const { protocol } = _parsedRelayUrl;
        if (protocol !== 'https:' && protocol !== 'http:') throw new Error('only http(s) URLs can be fetched');
        // Address policy lives in the proxy (dev-api.ts publicGet / the CF Worker's _publicUrlOk):
        // relayed GETs reach public addresses only, checked when the connection is made.
        if (_parsedRelayUrl.host === window.location.host) throw new Error('the FreeGent server itself cannot be relayed');
        const denied = checkFetchAllowed(d.url);
        if (denied) throw new Error(denied);
        if (mentionsServerKey(d.url, d.headers)) throw new Error('a server-key placeholder cannot be used from a page');   // the dev server would substitute the key into the request
        let url = `${proxy}?url=${encodeURIComponent(d.url)}`;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(d.headers || {}))
            if (_RELAY_SAFE_HEADERS.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
        if (Object.keys(headers).length) url += `&h=${btoa(JSON.stringify(headers).replace(/[^\x00-\x7f]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0')))}`;   // btoa throws past U+00FF; the server's JSON.parse reads the escapes back (R104-F3)
        const resp = await fetch(url, { signal: combineSignals(activeAbortController?.signal, 30_000) });
        const read = await readBytesCapped(resp, NET_MAX_BYTES, () => new Error(`response is larger than ${NET_MAX_BYTES >> 20} MB`));
        const body = (read.buffer.byteLength === read.byteLength ? read.buffer : read.slice().buffer) as ArrayBuffer;
        // The proxy's own failures (blocked URL, upstream unreachable) must not look like the
        // upstream's response, or apps parse the proxy's {"error": …} JSON as data.
        if (resp.headers.get('X-FG-Proxy-Error')) {
            let msg = '';
            try { msg = JSON.parse(new TextDecoder().decode(body)).error; } catch {}
            throw new Error(`proxy: ${msg || `HTTP ${resp.status}`}`);
        }
        reply({ type: 'fg-fetch-result', id: d.id, status: resp.status, statusText: resp.statusText, headers: [...resp.headers], body }, [body]);
    } catch (err) {
        reply({ type: 'fg-fetch-result', id: d.id, error: String((err as Error)?.message || err) });
    }
}
window.addEventListener('message', _relayPreviewFetch);

// ── check_page: run a workspace page headlessly and report what happens ──────
// The page is built exactly like a ▶ Preview (workspace CSS/JS inlined, same sandbox) and loaded
// into a hidden iframe. A capture script injected first reports console output, uncaught errors
// and failed resources to this page, and answers commands (click, key, eval) posted to it.
// Agents otherwise debug "the button does nothing" by reading code: in the Cowork game chat of
// 2026-09-27 a syntax error (`const ring-count`) broke the whole script, and a later "nothing
// moves" turn spent 100 steps guessing. The sandbox has no allow-same-origin and no allow-modals
// (alert/confirm are ignored rather than blocking the run).
export const _CHECK_CAPTURE = `<script>(function(){
var P=parent,T0=Date.now();
function s(v){try{if(typeof v==='string')return v;if(v instanceof Error)return v.name+': '+v.message;if(v===undefined)return 'undefined';if(typeof v==='function')return 'function';return JSON.stringify(v)}catch(e){return String(v)}}
function send(l,t){try{P.postMessage({type:'fg-check-log',level:l,text:String(t).slice(0,4000),t:Date.now()-T0},'*')}catch(e){}}
try{window.alert=function(m){send('log','alert('+s(m)+') was called; dialogs are not shown while a page is checked')};window.confirm=function(m){send('log','confirm('+s(m)+') answered true');return true};window.prompt=function(m,d){send('log','prompt('+s(m)+') answered with the default');return d==null?'':String(d)}}catch(e){}
['log','info','warn','error','debug'].forEach(function(k){var o=console[k];console[k]=function(){send(k,[].map.call(arguments,s).join(' '));try{o&&o.apply(console,arguments)}catch(e){}}});
addEventListener('error',function(e){var t=e.target;if(t&&t!==window&&(t.src||t.href)){send('error','Failed to load resource: '+(t.src||t.href)+(t.integrity?' — it has integrity="'+t.integrity+'": a wrong hash blocks the file, so check it or remove the attribute':''));return}
 var m=e.error&&e.error.name?e.error.name+': '+e.error.message:e.message;
 send('error','Uncaught '+m+(e.lineno?' (line '+e.lineno+':'+e.colno+' of the inlined page)':'')+(!e.error&&/^Script error\.?$/.test(m)?' — the browser hides the details of errors from a script loaded from another origin (a CDN <script src>, an importmap or import() URL), so the real message is unavailable here. Do not guess with more probe pages: check that the URL exists and serves a browser-ready file, that a <script src> from a CDN has crossorigin="anonymous", and that every import specifier resolves; or load the file with fetch()/import() inside try/catch and console.log the caught error, which shows the real message.':''))},true);
addEventListener('unhandledrejection',function(e){send('error','Unhandled promise rejection: '+s(e.reason))});
var FR=0;(function f(){FR++;requestAnimationFrame(f)})();
function code(k){if(/^Arrow/.test(k))return k;if(k===' ')return 'Space';if(/^[a-z]$/i.test(k))return 'Key'+k.toUpperCase();if(/^[0-9]$/.test(k))return 'Digit'+k;return k}
function run(d){
 if(d.cmd==='click'){var el=document.querySelector(d.selector);if(!el)return{error:'no element matches '+d.selector};
  var r=el.getBoundingClientRect(),cs=getComputedStyle(el),o={bubbles:true,cancelable:true,clientX:r.left+r.width/2,clientY:r.top+r.height/2,view:window};
  if(!(cs.display!=='none'&&cs.visibility!=='hidden'&&r.width>0&&r.height>0))return{error:d.selector+' is not visible (display:none, visibility:hidden or no size), so a person could not click it: the click was not sent'};
  ['pointerdown','mousedown','pointerup','mouseup'].forEach(function(t){try{el.dispatchEvent(new (t.charAt(0)==='p'&&window.PointerEvent?PointerEvent:MouseEvent)(t,o))}catch(e){}});
  el.click();return{ok:true,visible:cs.display!=='none'&&cs.visibility!=='hidden'&&r.width>0&&r.height>0,disabled:!!el.disabled}}
 if(d.cmd==='type'){var el=document.querySelector(d.selector);if(!el)return{error:'no element matches '+d.selector};
  var ed=el.isContentEditable,proto=el instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:el instanceof HTMLSelectElement?HTMLSelectElement.prototype:HTMLInputElement.prototype;
  if(!ed&&!('value' in el))return{error:d.selector+' is not a text field (no value to type into)'};
  var desc=Object.getOwnPropertyDescriptor(proto,'value'),set=function(v){if(ed)el.textContent=v;else if(desc&&desc.set)desc.set.call(el,v);else el.value=v};
  try{el.focus()}catch(e){}var cur=d.clear===false?(ed?el.textContent:el.value)||'':'';if(d.clear!==false)set('');
  String(d.text).split('').forEach(function(ch){var o={key:ch,code:code(ch),bubbles:true,cancelable:true};el.dispatchEvent(new KeyboardEvent('keydown',o));el.dispatchEvent(new KeyboardEvent('keypress',o));cur+=ch;set(cur);
   try{el.dispatchEvent(new InputEvent('input',{bubbles:true,data:ch,inputType:'insertText'}))}catch(e){el.dispatchEvent(new Event('input',{bubbles:true}))}el.dispatchEvent(new KeyboardEvent('keyup',o))});
  el.dispatchEvent(new Event('change',{bubbles:true}));return{ok:true,value:String(ed?el.textContent:el.value).slice(0,200)}}
 if(d.cmd==='key'){var tg=document.activeElement||document.body;var ko={key:d.key,code:code(d.key),bubbles:true,cancelable:true};var go=tg.dispatchEvent(new KeyboardEvent(d.kind,ko));if(d.kind==='keydown'&&(d.key==='Enter'||d.key.length===1))go=tg.dispatchEvent(new KeyboardEvent('keypress',ko))&&go;
  // A scripted key event has no default action: Enter in a form field did not submit the form, so a page that works for a person failed its check (kanbanflow 2026-11-17). Do what the browser does: press the form's submit button, or submit a form that has one field and no button.
  if(go&&d.kind==='keydown'&&d.key==='Enter'&&tg.tagName==='INPUT'&&tg.form&&!/^(button|submit|reset|checkbox|radio|file|image)$/.test(tg.type)){var sb=tg.form.querySelector('button:not([type]),button[type=submit],input[type=submit],input[type=image]');if(sb){if(!sb.disabled)sb.click()}else if(tg.form.querySelectorAll('input:not([type=hidden]):not([type=checkbox]):not([type=radio]):not([type=button]):not([type=reset]):not([type=file])').length===1)tg.form.requestSubmit()}
  return{ok:true}}
 if(d.cmd==='eval'){return{value:s((0,eval)(d.expr)).slice(0,4000)}}
 if(d.cmd==='stats'){return{frames:FR,ms:Date.now()-T0}}
 return{error:'unknown command'}}
addEventListener('message',function(e){var d=e.data;if(e.source!==P||!d||d.type!=='fg-check-cmd')return;var r;try{r=run(d)}catch(x){r={error:String(x&&x.message||x)}}
 P.postMessage({type:'fg-check-reply',id:d.id,result:r},'*')});
try{P.postMessage({type:'fg-check-alive'},'*')}catch(e){}
var RDY=0;function ready(w){if(RDY)return;RDY=1;try{P.postMessage({type:'fg-check-ready',via:w},'*')}catch(e){}}
addEventListener('DOMContentLoaded',function(){ready('dom')});addEventListener('load',function(){ready('load')});
})();<\/script>`;

const _sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const _clampMs = (v: any, dflt: number, max: number) => Math.max(0, Math.min(Number.isFinite(Number(v)) ? Number(v) : dflt, max));

// check_page calls in a row where the page never ran (reset by any call where it did).
let _checkPageNeverRan = 0;

// A text data file (stored as text, which readFileAsDataUrl does not serve) as a data: URL for the page's fetch shim. Bounded:
// the whole file is carried inside the page.
const _DATA_FILE_MIME: Record<string, string> = { json: 'application/json', geojson: 'application/geo+json', csv: 'text/csv', tsv: 'text/tab-separated-values', txt: 'text/plain', xml: 'application/xml' };
const _DATA_FILE_MAX = 5_000_000;
async function _textDataUrl(path: string): Promise<string | null> {
    const mime = _DATA_FILE_MIME[(path.match(/\.([^.]+)$/)?.[1] ?? '').toLowerCase()];
    if (!mime) return null;
    const text = await agentReadFile(path);
    if (typeof text !== 'string' || text.length > _DATA_FILE_MAX) return null;
    const bytes = new TextEncoder().encode(text);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return `data:${mime};charset=utf-8;base64,${btoa(bin)}`;
}

// WebKit hides the message of every error thrown by a page's inline scripts in a sandboxed srcdoc frame ("Script error.", no error
// object), and of code run through eval or new Function there too; a script the frame loads from a blob: URL it made itself
// reports in full (tested on Playwright WebKit 2026-10-28). check_page then told the agent only "Script error." for a page whose
// main.js called a function it no longer imported, on the engine most users' logs come from. For check_page on WebKit, each
// inline classic script is written back by document.write as a script loaded from such a URL: still run in order during parsing,
// and its errors keep their message and the script's own line numbers.
const _MUTES_INLINE_ERRORS = typeof navigator !== 'undefined' && /AppleWebKit/.test(navigator.userAgent) && !/Chrome\/|Chromium\/|Edg\//.test(navigator.userAgent);
export function _unmuteInlineScripts(html: string): string {
    return html.replace(/<script\b((?:"[^"]*"|'[^']*'|[^>"'])*)>([\s\S]*?)<\/script>/gi, (m, attrs, code) => {   // attributes skip quoted values: a ">" inside one does not end the tag
        if (/\bsrc\s*=/i.test(attrs) || !code.trim()) return m;
        const type = /\btype\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1]?.toLowerCase();
        if (type && !/^(?:text|application)\/(?:java|ecma)script$/.test(type)) return m;   // modules, JSON, templates
        const lit = JSON.stringify(code).replace(/<\/(script)/gi, '<\\/$1').replace(/<!--/g, '<\\!--');
        return `<script>document.write('<scr'+'ipt src="'+URL.createObjectURL(new Blob([${lit}],{type:'text/javascript'}))+'"></scr'+'ipt>')</script>`;
    });
}

// Evaluated in the checked page after its wait: 'blank' when nothing is visible, i.e. no text, no media/SVG/form control and every
// canvas (if any) is still transparent. A page whose start-up code never ran (a module that only exports) is clean for the
// error capture but blank (Autopilot exploration 2026-10-28, AE-18: 21 tasks done on a game that drew nothing).
const _BLANK_PAGE_EXPR = `(function(){var b=document.body;if(!b)return 'blank';if((b.innerText||'').trim())return 'content';` +
    `if(b.querySelector('img,svg,video,iframe,input,textarea,select,button,object,embed'))return 'content';` +
    `var cs=b.querySelectorAll('canvas');for(var i=0;i<cs.length;i++){var c=cs[i];if(!c.width||!c.height)continue;` +
    `try{var g=c.getContext('2d');if(!g)return 'content';var d=g.getImageData(0,0,Math.min(c.width,1024),Math.min(c.height,1024)).data;` +
    `for(var j=3;j<d.length;j+=4)if(d[j])return 'content'}catch(e){return 'content'}}return 'blank'})()`;

// What a crash record is keyed by: the page as it runs (its workspace scripts, styles and images inlined), and the check's own steps.
// The entry HTML alone kept refusing a page whose crashing app.js had been fixed (codex CR-02), and refused a different set of actions.
export async function pageCheckContent(path: string, html: string, { actions = [] as any[], probes = [] as string[], expect = [] as any[] } = {}) {
    const content = _wrapArtifact(await _inlineWorkspaceRefs(html, path));
    return { content, fingerprint: `${content}\u0000${JSON.stringify({ actions, probes, expect })}` };
}

let _windowTurn: Promise<void> = Promise.resolve();   // the check currently using the separate window (it resolves when that check is done)
async function runPageCheck(path: string, { actions = [] as any[], probes = [] as string[], waitMs = 1500, expect = [] as Expectation[], askToOpenWindow = true, quiet = false } = {}) {
    const html = await agentReadFile(path);
    if (typeof html !== 'string' || !html.trim()) return { error: `check_page: "${path}" is empty or could not be read` };
    let { content, fingerprint } = await pageCheckContent(path, html, { actions, probes, expect });
    const crash = crashedBefore(path, fingerprint);
    if (crash) return { error: `check_page: ${describePageCheckCrash(crash)}`, crashed: true };
    if (_MUTES_INLINE_ERRORS) content = _unmuteInlineScripts(content);
    // The capture script must run before every other script, so it goes first in <head>.
    content = injectIntoHead(content, _CHECK_CAPTURE);

    // A page whose check took the tab down before is checked in a separate window when there is one (check-window.ts); otherwise in the tab, as always.
    // The check window is one iframe and one window to open and close: a second check opening it at the same time opened another window, one check's release closed the window
    // under the other, and a page loading into it replaced the other's. So each waits for the one before it, from before the window is opened (worker turns can overlap; explorations D028, Y004).
    const wantWindow = wantsCheckWindow(path);
    const turn = wantWindow ? _windowTurn : null;
    let finishTurn: () => void = () => {};
    const myTurn = new Promise<void>(r => { finishTurn = r; });
    // Releasing waits for the check before this one: a check that gives up early (Stop, an error) must not let the next one in beside a check still using the window.
    const releaseWindow = () => { void (turn ?? Promise.resolve()).then(finishTurn); };
    if (wantWindow) _windowTurn = myTurn;
    let useWindow = false;
    try {
        if (turn) {   // the wait ends on Stop too (the abort listener of the check itself is attached further down)
            const sig0 = activeAbortController?.signal;
            const stopped = new Promise<boolean>(r => { if (sig0?.aborted) r(true); else sig0?.addEventListener('abort', () => r(true), { once: true }); });
            if (await Promise.race([turn.then(() => false), stopped])) { releaseWindow(); return { error: 'check_page stopped' }; }
        }
        useWindow = wantWindow && await ensureCheckWindow(askToOpenWindow);
    } catch (e) { releaseWindow(); throw e; }   // any other way out used to leave every later check for the window waiting for this one
    // An automatic check (the Done gate) that needs the isolated window and could not open it does not fall back to the app tab: a page that took a check down before could freeze this tab (review of b1674f7).
    if (wantWindow && !useWindow && !askToOpenWindow) { releaseWindow(); return { error: `check_page: "${path}" took a check down before and needs the separate check window, which could not be opened without asking, so it was not loaded in the app tab. Run check_page on it from the chat to open the window.` }; }
    if (wantWindow && !useWindow) releaseWindow();   // checked in the tab after all: the next check may take its turn
    let cw: CheckWindowSession | null = null;
    let windowDied = false;
    const startedAt = Date.now();
    const iframe = document.createElement('iframe');
    // artifact-iframe: lets the page's cross-origin GETs use the preview fetch relay.
    iframe.className = 'artifact-iframe fg-check-iframe';
    iframe.title = 'Page check';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms');
    iframe.setAttribute('aria-hidden', 'true');
    iframe.tabIndex = -1;
    // Rendered visibly, as a small live preview in the corner: browsers throttle
    // requestAnimationFrame in frames they consider hidden — a near-transparent frame behind the
    // app ran a game at ~3% speed (0.48 s of game time in ~15 s; fg-chat 2026-09-27-08-44-35), so
    // movement checks were meaningless. The page keeps a full 1024×640 layout, scaled down.
    const _W = 1024, _H = 640, _SCALE = 0.28;
    const wrap = document.createElement('div');
    wrap.className = 'fg-check-preview';
    wrap.setAttribute('aria-hidden', 'true');
    wrap.style.cssText = `position:fixed;right:12px;top:12px;width:${Math.round(_W * _SCALE)}px;height:${Math.round(_H * _SCALE) + 18}px;`
        + 'z-index:2147483000;pointer-events:none;border-radius:6px;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.35);'
        + 'background:#111;font:11px/18px system-ui,sans-serif;color:#ddd';
    const label = document.createElement('div');
    label.style.cssText = 'height:18px;padding:0 6px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis';
    label.textContent = `check_page · ${path}`;
    if (quiet) wrap.style.opacity = '0';   // the baseline load when a task starts: nothing flashes on a card move. Not display:none: a frame that is not rendered gets no requestAnimationFrame (see above), and a start-up error thrown in one would never be seen
    iframe.style.cssText = `display:block;width:${_W}px;height:${_H}px;border:0;background:#fff;transform:scale(${_SCALE});transform-origin:0 0`;
    wrap.append(label, iframe);

    const logs: Array<{ level: string; text: string; t: number }> = [];
    const pending = new Map<number, (r: any) => void>();
    let seq = 0, alive = false, readyResolve: (v: boolean) => void = () => {};
    const ready = new Promise<boolean>(r => { readyResolve = r; });
    const onData = (d: any) => {
        if (!d || typeof d !== 'object') return;
        if (d.type === 'fg-check-log') {
            // The crash recorder keeps its own last lines whatever the report's cap: a chatty page that crashes late must leave its final error, not its start-up (review of c639263).
            notePageCheck(pc, { line: `${d.level}: ${d.text}` });
            if (logs.length < 500 || (d.level === 'error' && logs.length < 700)) logs.push({ level: d.level, text: d.text, t: d.t });   // errors keep a reserve after a noisy start (codex R421)
        }
        else if (d.type === 'fg-check-alive') alive = true;
        else if (d.type === 'fg-check-ready') readyResolve(true);
        else if (d.type === 'fg-check-reply') { const p = pending.get(d.id); if (p) { pending.delete(d.id); p(d.result); } }
        else if (d.type === 'fg-fetch' && cw && typeof d.id === 'number' && typeof d.url === 'string') void _relayFetch(d, msg => cw?.send(msg));
    };
    const onMsg = (e: MessageEvent) => { if (e.source === iframe.contentWindow) onData(e.data); };
    const cmd = (c: any): Promise<any> => new Promise(res => {
        if (aborted || windowDied) return res({ error: 'stopped' });
        const id = ++seq;
        pending.set(id, res);
        if (cw) cw.send({ type: 'fg-check-cmd', id, ...c }); else iframe.contentWindow?.postMessage({ type: 'fg-check-cmd', id, ...c }, '*');
        setTimeout(() => {
            if (!pending.has(id)) return;
            pending.delete(id);
            // The separate window stopped answering and stopped beating: the page took it down (the tab did not go with it).
            if (cw && !checkWindowAlive()) { windowDied = true; res({ error: 'stopped' }); wake(); return; }
            res({ error: 'no reply — the page script is not running or is stuck' });
        }, 3000);
    });

    // Stop: the AI turn's abort signal closes the preview at once and ends the check.
    let aborted = false;
    let wake: () => void = () => {};
    const abortedP = new Promise<void>(r => { wake = r; });
    const sleep = (ms: number) => Promise.race([_sleep(ms), abortedP]);
    const stopCheck = () => {
        aborted = true;
        wrap.remove();
        for (const res of pending.values()) res({ error: 'stopped' });
        pending.clear();
        readyResolve(false);
        wake();
    };
    const signal: AbortSignal | undefined = activeAbortController?.signal;
    if (signal?.aborted) { releaseWindow(); return { error: 'check_page stopped' }; }
    signal?.addEventListener('abort', stopCheck);

    const steps: any[] = [];
    const stepNotes: string[] = [];
    const expectResults: ExpectResult[] = [];
    let loaded = false, blank = false, fps: number | null = null;
    window.addEventListener('message', onMsg);
    // A page that crashes the tab takes the unsaved turn with it: save the chat first, and leave a marker the next start-up reads.
    try { (globalThis as any).saveHistory?.(); } catch {}
    const pc = useWindow ? null : beginPageCheck(path, fingerprint, typeof activeChatId !== 'undefined' ? activeChatId : null);   // in a window the tab is not at risk, and is not blamed
    try {
        if (useWindow) { if (!aborted) cw = loadInCheckWindow(path, content, onData); }
        else { setFrameDoc(iframe, content); document.body.appendChild(wrap); }
        loaded = await Promise.race([ready, sleep(8000).then(() => false)]);
        // Slow device: scripts that start are given longer before the page is called not-loaded.
        if (!loaded && alive) loaded = await Promise.race([ready, sleep(12000).then(() => false)]);
        notePageCheck(pc, { stage: loaded ? 'after the page had loaded' : 'while the page was still loading' });
        await sleep(300);
        const probeAll = async (when: string) => {
            if (!probes.length) return;
            const values: Record<string, string> = {};
            for (const expr of probes) { notePageCheck(pc, { stage: `evaluating the probe ${expr.slice(0, 100)}` }); const r = await cmd({ cmd: 'eval', expr }); values[expr] = r.error ? `error: ${r.error}` : r.value; }
            steps.push({ probes: when, values });
        };
        await probeAll('after load');
        for (const a0 of actions.slice(0, 20)) {
            if (aborted) break;
            if (!a0 || typeof a0 !== 'object') continue;
            // The model often nests the selector: {"type": {"selector": "#bill", "text": "100"}}, {"click": {"selector": "#go"}}. 22 of 145 chats (kanbanflow 2026-11-08).
            const a: any = { ...a0 };
            // The key is not always "selector": {"click": {"CSS selector": "#send"}} copies the words of the tool description (kanbanflow 2026-11-17: 21 such calls in one task, none ran).
            for (const k of ['click', 'type']) if (a[k] && typeof a[k] === 'object') {
                const o = a[k], sel = typeof o.selector === 'string' ? o.selector : Object.entries(o).find(([n, v]) => n !== 'text' && typeof v === 'string')?.[1];
                if (typeof sel !== 'string') continue;
                a[k] = sel; if (k === 'type') { if (a.text == null) a.text = o.text; if (a.clear == null) a.clear = o.clear; }
            }
            notePageCheck(pc, { stage: `during the action ${JSON.stringify(a).slice(0, 120)}` });
            // One verb per step: {"click": s, "type": "text", "text": "100"} used to run only the click and drop the typing without a word
            // (kanbanflow 2026-11-08, WebKit: ~100 messages of a verify task spent finding out why the field stayed empty).
            const verbs = ['click', 'type', 'key', 'wait_ms'].filter(k => a[k] != null);
            if (verbs.length > 1 || (a.text != null && a.type == null)) {
                const msg = `A step does one thing and was skipped: ${JSON.stringify(a).slice(0, 100)}. Send click and type as separate steps; "text" goes with "type", whose value is the CSS selector of the field, e.g. {"type": "#bill", "text": "100"}.`;
                steps.push({ error: msg }); stepNotes.push(msg);
                continue;
            }
            if (typeof a.click === 'string') {
                steps.push({ click: a.click, ...(await cmd({ cmd: 'click', selector: a.click })) });
            } else if (typeof a.type === 'string') {
                // Typing into a field (AE-14, 2026-10-28: a search box could not be tested, and the run paused on a question the user could not answer).
                const r = await cmd({ cmd: 'type', selector: a.type, text: String(a.text ?? '').slice(0, 500), clear: a.clear !== false });
                steps.push({ type: a.type, text: String(a.text ?? '').slice(0, 80), ...r });
            } else if (typeof a.key === 'string') {
                const hold = _clampMs(a.hold_ms, 0, 5000);
                const down = await cmd({ cmd: 'key', kind: 'keydown', key: a.key });
                if (hold) await sleep(hold);
                await cmd({ cmd: 'key', kind: 'keyup', key: a.key });
                steps.push({ key: a.key, held_ms: hold, ...(down.error ? { error: down.error } : {}) });
            } else if (a.wait_ms != null) {
                const w = _clampMs(a.wait_ms, 0, 5000);
                await sleep(w);
                steps.push({ waited_ms: w });
            } else {
                // Never dropped without a word: the page then looks as if the click did nothing.
                const msg = `A step was not understood and was skipped: ${JSON.stringify(a0).slice(0, 100)}. Use {"click": "<CSS selector>"}, {"type": "<CSS selector>", "text": "abc"}, {"key": "Enter"} or {"wait_ms": 500}.`;
                steps.push({ error: msg }); stepNotes.push(msg);
            }
            await sleep(100);   // let handlers and a frame or two run
        }
        notePageCheck(pc, { stage: actions.length ? 'while waiting after the actions' : 'while waiting after the page loaded' });
        await sleep(_clampMs(waitMs, 1500, 10000));
        await probeAll('at end');
        // Expectations are judged on the state after the actions and the wait, from fresh evaluations.
        for (const ex of expect) {
            notePageCheck(pc, { stage: `evaluating the expectation ${String(ex.expr).slice(0, 100)}` });
            const r = await cmd({ cmd: 'eval', expr: ex.expr });
            expectResults.push(judgeExpectation(ex, r.value, r.error));
        }
        const st = await cmd({ cmd: 'stats' });
        if (typeof st?.frames === 'number' && st.ms > 0) fps = Math.round(st.frames / (st.ms / 1000));
        if (loaded) blank = (await cmd({ cmd: 'eval', expr: _BLANK_PAGE_EXPR })).value === 'blank';
    } finally {
        window.removeEventListener('message', onMsg);
        signal?.removeEventListener('abort', stopCheck);
        wrap.remove();
        if (!windowDied) cw?.close();
        if (useWindow && _windowTurn === myTurn) releaseCheckWindow();   // a check waiting for its turn uses the window as it is: the last one closes it
        releaseWindow();
        endPageCheck(pc);
    }
    if (windowDied) {
        recordIsolatedPageCrash(path, fingerprint, { chatId: typeof activeChatId !== 'undefined' ? activeChatId : null, t: startedAt, beat: Date.now() - 3000,
            stage: 'while the page was being checked in the separate window', lines: logs.slice(-8).map(l => `${l.level}: ${l.text}`.slice(0, 4000)) });   // cut after redaction, in recordIsolatedPageCrash (review of fd2680e)
        const last = logs.slice(-3).map(l => redactForLog(`${l.level}: ${l.text}`.slice(0, 4000)).slice(0, 160)).join(' | ');   // the answer goes into the task file: redacted too
        return { error: `check_page: "${path}" took the check window down: it stopped responding while being checked. The browser tab and the chats were not affected. ${last ? `The page's last console output: ${last}. ` : 'The page wrote nothing to the console. '}`
            + 'Look for an endless loop or recursion, or arrays, strings or DOM that keep growing, and fix it before checking this page again: the unchanged page is not loaded again. The window has to be opened again for the next check.', crashed: true };
    }
    if (aborted) return { error: 'check_page stopped' };

    // Collapse repeats (an error thrown every frame shows once, with a count).
    const collapse = (items: typeof logs, max: number) => {
        const out: Array<{ text: string; count: number; first_ms: number }> = [];
        const byText = new Map<string, { text: string; count: number; first_ms: number }>();
        for (const l of items) {
            const e = byText.get(l.text);
            if (e) { e.count++; continue; }
            const n = { text: l.text, count: 1, first_ms: l.t };
            byText.set(l.text, n); out.push(n);
        }
        return out.slice(0, max);
    };
    const errors = collapse(logs.filter(l => l.level === 'error'), 20);
    const warnings = collapse(logs.filter(l => l.level === 'warn'), 10);
    const consoleOut = collapse(logs.filter(l => l.level !== 'error' && l.level !== 'warn'), 30);
    const notes: string[] = [...stepNotes];
    if (!loaded) notes.push(alive
        ? 'The check script started in the page, but the page did not finish parsing its scripts within 20 s. Heavy synchronous start-up work (building sprite atlases, decoding large inlined images, long loops) on a slow device is the usual cause: defer it (requestAnimationFrame / setTimeout chunks) or shrink it, and compare with the errors above.'
        : 'Nothing in the page ran, not even the check script, within 8 s: the browser blocked or never rendered the frame (page too large to build, fatal parse failure of the document).');
    if (fps !== null && fps < 20) notes.push(`Animation frames ran at only ~${fps} fps (browser throttling), so game time advanced far slower than real time — treat movement and timing results as unreliable.`);
    // Old engines (iPadOS ≤ 15 Safari) reject newer syntax in the page's own scripts and lack newer
    // library methods; the AI otherwise reads those errors as bugs in the app or a broken tool.
    let _modernSyntax = true;
    try { new Function('var a={};return a?.b??1'); } catch { _modernSyntax = false; }
    if (!_modernSyntax) {
        notes.push('This browser is an older engine: a SyntaxError from ?., ??, class fields or a lookbehind regex, or a missing method (Array.prototype.at/flat/findLast, replaceAll, structuredClone), is the browser\'s limit, not necessarily a bug. Write ES2017 JavaScript without newer methods so the page works here too.');
    }
    if (!loaded && !logs.length) notes.push('The check script never reported from the page, so the browser blocked or could not run it (very old engine, or a fatal syntax error before any code ran). Simplify the page and retry; do not conclude the HTML itself is wrong.');
    if (document.hidden) notes.push('The FreeGent tab was in the background, so the browser paused animation frames — movement and timers may look frozen; re-run with the tab visible.');
    // The page never ran: nothing was checked, and "Loaded partially; no errors" read as a mostly
    // good result (uploaded chat logs, 2026-10-08: 34 such calls in 9 chats on an older iPad browser;
    // one chat made 11, another concluded the checker could not see the file at all).
    const _neverRan = !loaded && !logs.length && !alive;
    _checkPageNeverRan = _neverRan ? _checkPageNeverRan + 1 : 0;
    if (_neverRan && _checkPageNeverRan >= 2)
        notes.push(`This is the ${_checkPageNeverRan}${_checkPageNeverRan === 2 ? 'nd' : _checkPageNeverRan === 3 ? 'rd' : 'th'} check_page call in a row where the page did not run. Calling it again will not change that. Check the code another way instead: read it, and syntax-check each script with execute_code (JavaScript: new Function(source)). Say in your final answer that the page could not be run in this browser.`);
    // A script stuck in an endless synchronous loop looks like this too, and leaves the check frame's process busy: the next pages then "do not run" as well (reproduced: a page with
    // `while(true){}`, then a fine one, both "did not run" until the app was reloaded). Said once, so a model looks at its own loops before it blames the browser (codex H034).
    if (_neverRan && _checkPageNeverRan === 1)
        notes.push('A script that never returns (for example `while (true) {}` without an exit) also ends here, and can leave the check frame busy so that later checks of good pages fail the same way until the app is reloaded. Look for such a loop in the page\'s scripts before concluding the browser is at fault.');
    const baseSummary = _neverRan
        ? 'The page did not run, so nothing was checked (no script in it reported back).'
        : !errors.length
        ? (loaded ? 'Loaded fine; no errors.' : 'The page started but never finished loading, so nothing was verified (no errors were reported).')
        : `${errors.reduce((n, e) => n + e.count, 0)} error(s): ${errors[0].text}`;
    // "Loaded fine" says the page ran, not that it did what was asked: with expectations the verdict is theirs.
    const summary = expectResults.length ? `${baseSummary} ${summarizeExpectations(expectResults)}` : baseSummary;
    return {
        path, loaded, summary, ...(blank ? { blank } : {}), ...(fps !== null ? { fps } : {}),
        errors, ...(warnings.length ? { warnings } : {}), console: consoleOut,
        ...(expectResults.length ? { expectations: expectResults, expectations_met: expectResults.every(r => r.ok) } : {}),
        ...(steps.length ? { steps } : {}), ...(notes.length ? { notes } : {}),
    };
}

// title is the page's workspace path when it is a workspace file; its references resolve from there.
// Each rebuild of an open preview takes a number; only the newest may write its result, whatever order the asynchronous reads finish in (codex R346).
let _artifactSeq = 0;
async function openArtifactTab(title: any, html: any, { isPreview = true, generated = false } = {}) {   // generated: a snippet from the chat, whatever file its title names
    const deps = new Set<string>();
    const key = `artifact:${title}`;
    const open = fileTabs.get(key);
    const rev = open ? (open._rev = ++_artifactSeq) : 0;
    const inlined = await _inlineWorkspaceRefs(html, title, deps);
    const content = _wrapArtifact(inlined);
    const existing = fileTabs.get(key);
    if (existing) {
        if (existing._rev === rev || !open) {
            const iframe = existing.panel.querySelector('.artifact-iframe');
            if (iframe) setFrameDoc(iframe, content);
            existing.deps = deps;
        }
        activateTab(key);
        return;
    }

    const tab = document.createElement('div');
    tab.className = 'tab';
    tab.onclick = () => activateTab(key);
    _tabKeyboard(tab, () => activateTab(key));
    const label = document.createElement('span');
    label.textContent = `▶ ${title.split('/').pop()}`;
    const closeBtn = document.createElement('button');
    closeBtn.className = 'tab-close'; closeBtn.textContent = '×'; closeBtn.title = 'Close';
    closeBtn.onclick = e => { e.stopPropagation(); closeFileTab(key); };
    tab.append(label, closeBtn);
    document.getElementById('tab-bar')!.appendChild(tab);

    const panel = document.createElement('div');
    panel.className = 'tab-panel artifact-panel';
    const iframe = document.createElement('iframe');
    iframe.className = 'artifact-iframe';
    iframe.title = 'Preview';
    iframe.setAttribute('sandbox', 'allow-scripts allow-forms allow-modals');
    setFrameDoc(iframe, content);
    panel.appendChild(iframe);
    document.getElementById('tab-content')!.appendChild(panel);

    fileTabs.set(key, { tab, panel, editor: null, savedContent: html, isPreview, deps });
    activateTab(key);
}
window.openArtifactTab = openArtifactTab;

// A preview tab is a srcdoc snapshot built when it was opened, so edits made afterwards (by the AI
// or the shell) never showed in it: the user kept seeing the old build and concluded nothing was
// fixed. Workspace writes call this; open ▶ page tabs are rebuilt from the current files, debounced
// so a burst of edits reloads once.
let _artifactRefreshTimer: any = 0;
let _artifactChanged = new Set<string>();   // files written since the last rebuild; '' = unknown, rebuild every page
// A page's dependency and a changed file name the same file with or without the `local/` root (the bare-path read fallback, a Local Folder write notified by its folder-relative name): both spellings match (reviews of 08bc946, 7bd4d5d).
const _namesAlike = (a: string, b: string): boolean => a === b || a.replace(/^local\//, '') === b.replace(/^local\//, '');
const _hasDep = (deps: Set<string> | undefined, n: string): boolean => !!deps && (deps.has(n) || deps.has('local/' + n) || deps.has(n.replace(/^local\//, '')));
function scheduleArtifactRefresh(changedName = '') {
    if (!fileTabs.size) return;
    // Notes and task files do not change a page, unless an open page links one of them (a script under memory/ or a stylesheet) (codex R437).
    if ((/\.md$/i.test(changedName) || /^(fg-tasks|tasks|memory|skills|rules|roles)\//.test(changedName.replace(/^local\//, '')))
        && ![...fileTabs.values()].some(ft => ft.isPreview && _hasDep(ft.deps, changedName))) return;
    _artifactChanged.add(changedName);
    clearTimeout(_artifactRefreshTimer);
    _artifactRefreshTimer = setTimeout(async () => {
        const changed = _artifactChanged; _artifactChanged = new Set();
        for (const [key, ft] of [...fileTabs]) {
            if (!key.startsWith('artifact:') || !ft.isPreview) continue;
            const title = key.slice('artifact:'.length);
            if (!/\.(?:html?|svg)$/i.test(title)) continue;   // an SVG opened as a page is rebuilt like an HTML file
            // A write to a file the page neither is nor reads would only restart the running page for nothing.
            if (ft.deps && !changed.has('') && ![...changed].some(n => _namesAlike(n, title) || _hasDep(ft.deps, n))) continue;
            const iframe = ft.panel.querySelector('.artifact-iframe') as HTMLIFrameElement | null;
            if (!iframe) continue;
            const rev = ft._rev = ++_artifactSeq;
            try {
                const html = await agentReadFile(title);
                if (typeof html !== 'string' || !html.trim() || ft._rev !== rev) continue;
                const deps = new Set<string>();
                const doc = _wrapArtifact(await _inlineWorkspaceRefs(html, title, deps));
                if (ft._rev !== rev || !ft.tab.isConnected) continue;   // a newer rebuild started, or the tab was closed
                ft.savedContent = html;
                setFrameDoc(iframe, doc);
                ft.deps = deps;
            } catch {}
        }
    }, 800);
}

// The agent (or any tool) wrote a workspace file. A clean editor shows the new text; an editor with unsaved
// edits keeps them and says the file changed underneath (Save then asks before overwriting).
function notifyAgentFileWritten(path: string, content: string) {
    const ft = fileTabs.get(path);
    if (!ft?.editor) return;
    if (_sameText(ft.editor.state.doc.toString(), ft.savedContent)) { notifyLocalFileChanged(path, content); return; }
    const saveBtn = ft.panel.querySelector('.file-save-btn');
    if (saveBtn) { saveBtn.textContent = '⚠ File changed'; saveBtn.title = 'The agent changed this file while you were editing it. Save asks before overwriting.'; }
}

/** Close every open file and preview tab at once, discarding unsaved editor buffers. For Clear project and project
 *  import, after the user confirmed: the files those tabs show are gone. */
function closeAllFileTabs() {
    for (const [key, ft] of [...fileTabs]) {
        try { ft.editor?.destroy(); } catch {}
        if (ft._blobUrl) URL.revokeObjectURL(ft._blobUrl);
        ft.tab.remove();
        ft.panel.remove();
        fileTabs.delete(key);
    }
    document.querySelectorAll('.workspace-file-row.tab-open').forEach(r => r.classList.remove('tab-open'));
    document.body.classList.remove('preview-mode');
    if (document.querySelector('#tab-content > .tab-panel.active') === null) activateTab('chat');
}

// The key of the tab on screen: a built-in panel's data-panel, or the name of an open file tab.
function _activeTabKey(): string | null {
    for (const [key, ft] of fileTabs) if (ft.panel?.classList.contains('active')) return key;
    return document.querySelector('#tab-content > .tab-panel.active')?.getAttribute('data-panel') ?? null;
}

// A workspace file was written by anything (upload, shell, agent, another tab) while it is open in a tab: the tab
// shows the new version. An editor with unsaved edits keeps them and says the file changed underneath.
const _tabRefreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
const _tabRefreshGen = new Map<string, number>();   // per tab: the newest refresh read started; an older read that finishes later is dropped
function refreshOpenFileTab(name: string) {
    if (!fileTabs.has(name)) return;
    clearTimeout(_tabRefreshTimers.get(name));
    _tabRefreshTimers.set(name, setTimeout(async () => {
        _tabRefreshTimers.delete(name);
        const ft = fileTabs.get(name);
        if (!ft) return;
        const gen = (_tabRefreshGen.get(name) || 0) + 1; _tabRefreshGen.set(name, gen);
        const isMd = /\.md$/i.test(name);
        if (ft.editor) {
            const content = await agentReadFile(name).catch(() => null);
            if (typeof content !== 'string' || !fileTabs.has(name) || _tabRefreshGen.get(name) !== gen) return;
            const doc = ft.editor.state.doc.toString();
            const saveBtn = ft.panel.querySelector('.file-save-btn');
            if (_sameText(doc, content)) { ft.savedContent = content; return; }   // the editor's own Save
            if (!_sameText(doc, ft.savedContent)) {                                  // unsaved edits stay
                if (saveBtn) { saveBtn.textContent = '⚠ File changed'; saveBtn.title = 'This file changed while you were editing it. Save asks before overwriting.'; }
                return;
            }
            if (!isMd) {
                setEditorContent(ft.editor, content);
                ft.savedContent = content;
                if (saveBtn) { saveBtn.textContent = '↑ Save'; saveBtn.classList.remove('file-unsaved'); }
                return;
            }
        }
        // Previews (image, document, rendered Markdown, …) and a clean Markdown tab are built from the file when the tab
        // opens: build it again, and keep the tab the reader was looking at.
        const shown = _activeTabKey();
        closeFileTab(name);
        openFileTab(name);
        if (shown && shown !== name) activateTab(shown);
    }, 150));
}

function notifyLocalFileChanged(fullPath: any, content: any) {
    scheduleArtifactRefresh(fullPath);   // a preview of a Local Folder page is keyed by its local/ path, so the notice keeps it (codex R406)
    const ft = fileTabs.get(fullPath);
    if (!ft) return;
    if (!ft.editor && !ft.isPreview && typeof content === 'string') ft._latestOnDisk = content;   // an editor still loading picks it up when it mounts
    if (ft.editor) {
        // One policy for every source (agent, another tab, the connected folder): unsaved text stays, and the tab says the file changed underneath.
        if (!_sameText(ft.editor.state.doc.toString(), ft.savedContent)) {
            const warn = ft.panel.querySelector('.file-save-btn');
            if (warn) { warn.textContent = '⚠ File changed'; warn.title = 'This file changed while you were editing it. Save asks before overwriting.'; }
            return;
        }
        setEditorContent(ft.editor, content);
        ft.savedContent = content;
        const saveBtn = ft.panel.querySelector('.file-save-btn');
        if (saveBtn) { saveBtn.textContent = '↑ Save'; saveBtn.classList.remove('file-unsaved'); }
    } else {
        const pre = ft.panel.querySelector('.file-panel-pre');
        if (pre) pre.textContent = content;
    }
}

function toggleRailExpanded() {
    const rail = document.getElementById('left-rail');
    if (!rail) return;
    // Desktop: wide/narrow rail. Mobile: minimized icon strip <-> expanded overlay.
    rail.classList.toggle('expanded');
    const btn = document.getElementById('rail-expand-btn') as HTMLButtonElement | null;
    if (btn) btn.title = rail.classList.contains('expanded') ? 'Shrink sidebar' : 'Expand sidebar';
}

function toggleChatToolbar() {
    const toolbar = document.querySelector('.chat-toolbar') as HTMLElement | null;
    const btn = document.getElementById('toolbar-toggle-btn');
    const collapsed = toolbar?.classList.toggle('collapsed');
    try { localStorage.setItem('fg_toolbar_collapsed', collapsed ? '1' : '0'); } catch {}   // the reader's choice, kept
    if (btn) {
        btn.textContent = collapsed ? '▶' : '▼';
        btn.title = collapsed ? 'Show toolbar' : 'Hide toolbar';
    }
}

// On a phone the three-row toolbar (name, model, three selects, token count) takes a fifth of the screen:
// start folded unless the reader has opened it, and keep their choice. Desktop is unchanged.
function toolbarFoldedByDefault(): boolean {
    let saved: string | null = null;
    try { saved = localStorage.getItem('fg_toolbar_collapsed'); } catch {}
    return saved === '1' || (saved === null && !!window.matchMedia?.('(max-width: 700px)').matches);
}
function _phoneToolbarFolded(): boolean {
    let saved: string | null = null;
    try { saved = localStorage.getItem('fg_toolbar_collapsed'); } catch {}
    return saved !== '0' && !!window.matchMedia?.('(max-width: 700px)').matches;
}
function applyToolbarDefault() {
    const toolbar = document.querySelector('.chat-toolbar') as HTMLElement | null;
    const btn = document.getElementById('toolbar-toggle-btn');
    if (!toolbar || !toolbarFoldedByDefault()) return;
    toolbar.classList.add('collapsed');
    if (btn) { btn.textContent = '▶'; btn.title = 'Show toolbar'; }
}

function expandChatToolbar() {
    // New Chat from the rail used to open the toolbar again every time, even on a phone where it starts folded.
    if (_phoneToolbarFolded()) return;
    const toolbar = document.querySelector('.chat-toolbar') as HTMLElement | null;
    const btn = document.getElementById('toolbar-toggle-btn');
    toolbar?.classList.remove('collapsed');
    if (btn) { btn.textContent = '▼'; btn.title = 'Hide toolbar'; }
}

// Window bridge for classic scripts and inline handlers (ESM migration).
Object.assign(window, { applyToolbarDefault, activateTab, openFileTab, closeFileTab, openArtifactTab, runPageCheck, scheduleArtifactRefresh, refreshOpenFileTab, closeAllFileTabs, notifyLocalFileChanged, notifyAgentFileWritten, toggleRailExpanded, toggleChatToolbar, expandChatToolbar });
