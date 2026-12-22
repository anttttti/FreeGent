// agent-core.js — FreeGent: checkpoints, input state, main send/abort/clear, textarea resize
// Depends on: config.js, chat-render.js, chat-state.js, llm-loops.js, chat-attachments.js
import { saveCheckpointSnapshot, getCheckpointDiff, writeFsaFile, deleteFsaFile } from './workspace.js';
import { pruneConvoLogFrom } from './convo-log.js';
import { getChatList, reloadChatIfChangedElsewhere, autoNameChat, saveChatList, updateChatNameBar, updateRailRecentChats, chatChangedElsewhere } from './chat-state.js';
import { getPendingAttachments, restoreFileAttachment, addWorkspaceAttachment, clearImageAttachments, addImageAttachment, _fileIcon, readAttachmentsInto, addFileAttachment, _fmtSz, _audioFmt, _LANG_MAP, warnAttachmentSendBusy } from './chat-attachments.js';
import { sessionDeleteCheckpointAttachments, sessionHas, sessionSaveCheckpointAttachments, sessionLoadCheckpointAttachments, sessionPruneRawFrom } from './session-store.js';
import { modelFriendlyName } from './models/model-router.js';
import { repairOAIHistory } from './history.js';
import { getChatHistory, chatHistoryLength, setChatHistory, appendChatMessage, dropTrailingUserMessage, takeDroppedUserMessage } from './chat-history.js';
import { beginPreparation, endPreparation, cancelPreparation, currentPreparation, preparing, type Preparation } from './turn-owner.js';
import { type AgentSession, defaultSession, workflowMode, activeChatId, mainAgentRole, softStopPending, _lastTurnDoneToken, _lastTurnBlockedToken, aiJob, aiBusy } from './state.js';
import { claimJob, jobRefusal } from './job.js';
import { syncGuidanceMemory, _skillUnavailable } from './skill-guidance.js';
import { type Lease } from './lease.js';
import { GOAL_PATH, startGoal, resumeGoal, stopGoal, steerGoal, loadGoal, clearGoal, goalRunning, describeGoal, parseGoalCommand, type GoalHost, type GoalRecord } from './goal.js';
import { workspaceEpoch } from './exec-limits.js';
import { type TurnResult, type FinishSignal } from './types.js';
import { _BLOCKED_DECLARATION_RE } from './turn-protocol.js';
import { type RenderAdapter, NULL_RENDER_ADAPTER } from './render-adapter.js';
import { KEYS, chatKey, ckptKey } from './storage-keys.js';
import * as MsgQueue from './msg-queue.js';
import { parseLoopCommand, startLoop, stopLoop, nextLoopPrompt, activeLoop, onLoopChange, describeLimits } from './loop.js';
import { registry } from './session-registry.js';
import { setMainAgentRole, clearMainAgentRole } from './workers.js';
import { sandboxBusy } from './exec-sandbox-host.js';
import { runtime } from './runtime.js';
import { _stripTerminal } from './turn-protocol.js';
import { getActiveMainModelList, getMainModelList, specHasKey, specBlockedByPrivacy, getProvider, getContextThreshold, pythonRunBusy, getActiveModel, updateTokenLabel, getMediaCapableSpec, getGeminiModel, skillsRegistry, autoloadPyodideIfEnabled } from './config.js';
import { getPrivacyLevel } from './privacy.js';
import { canOfferGuestQuota, offerGuestQuota } from './guest-quota.js';
import { acquireChatLease, releaseChatLease, chatLeaseHolderAlive } from './chat-lease.js';
import { resetAgentFiles } from './detectors.js';

let _agentFilesChat: string | null = null;   // the chat whose agent-written module names detectors.ts holds
// The names of the modules the agent wrote belong to this chat's project: another chat starts without them (R62-1: the set was never cleared and grew over the session).
function _forgetOtherChatFiles(): void { if (_agentFilesChat !== activeChatId) { _agentFilesChat = activeChatId; resetAgentFiles(); } }
import { getMessagesEl, appendMessage, renderMarkdown, userBubbleHtml } from './chat-render.js';
import { generateAndShowSuggestion } from './prompt-suggest.js';
import { repairLedgerIfBroken, runPostTurnAgents } from './post-turn.js';
import { escapeHtml } from './html-escape.js';

// Max binary-attachment size to include in a checkpoint snapshot (bytes).
// Larger binary files are excluded to keep checkpoint storage bounded.
const _ATTACH_BINARY_MAX = 500_000;

// ── Input history for ↑/↓ recall ─────────────────────────────────────────
// Captures every rawText the user actually sends (never cleared by compaction).
// init.js reads this via window._userInputHistory instead of filtering the chat history,
// so recalled entries are always real user turns, not compact summaries.
const _userInputHistory: string[] = [];

// Max stored checkpoints — older entries are pruned when the list exceeds this.
const _CKPT_LIST_MAX = 50;

// Lazy singleton — Turndown loaded from CDN; falls back to innerText if not yet available.
function _htmlToMarkdown(elOrHtml: HTMLElement | string): string {
    // The CDN script may not have loaded (offline, blocked): `TurndownService` is then not even a defined name.
    if (typeof TurndownService !== 'undefined' && TurndownService) {
        const td = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });
        const html = typeof elOrHtml === 'string' ? elOrHtml : elOrHtml.innerHTML;
        return td.turndown(html);
    }
    // Fallback: plain text
    if (typeof elOrHtml === 'string') {
        const tmp = document.createElement('div');
        tmp.innerHTML = elOrHtml.replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li|h[1-6]|tr|pre|blockquote)>/gi, '\n');
        return (tmp.textContent || '').replace(/\n{3,}/g, '\n\n').trim();
    }
    return elOrHtml.innerText || '';
}

// Read text from the contenteditable agent-input, converting any pasted/typed HTML to markdown.
function _readInputText(el: HTMLElement | null): string {
    if (!el) return '';
    // No rich formatting — return innerText directly (handles Chrome's Enter-div wrapping correctly).
    if (!/<(b|strong|i|em|s|del|code|pre|a|h[1-6]|blockquote|ul|ol|li)\b/i.test(el.innerHTML)) {
        return (el.innerText || '').trim();
    }
    return _htmlToMarkdown(el).trim();
}

// Set plain text on the contenteditable input without injecting HTML.
function _setInputText(el: HTMLElement, text: string): void {
    if (!el) return;
    el.innerText = text || '';
}



// ── Checkpoints ────────────────────────────────────────────────────────────

function saveCheckpoint(userText: string): string {
    // Ids are global (one key per id, whatever the chat): two tabs in the same millisecond got the same one and the second overwrote the first (codex R544).
    const id   = `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;   // parseInt(id) is still the timestamp (_pruneLogsFrom)
    const base = {
        chatId:      activeChatId,
        openaiLen:   chatHistoryLength(),
        provider:    getProvider(),
        model:       getActiveModel(),
        roleName:    (typeof mainAgentRole !== 'undefined') ? (mainAgentRole?.name ?? null) : null,
        userText,
    };
    // Capture attachments. A binary file >500 KB is not copied into the checkpoint: one with a workspace path is
    // re-attached from the workspace on rerun, one without is reported as omitted.
    const { images: _snapImages, files: _snapFiles } = getPendingAttachments();
    const images = _snapImages.map((img: any) => ({ mimeType: img.mimeType, base64: img.base64, ...(img.name ? { name: img.name } : {}), ...(img.workspacePath ? { workspacePath: img.workspacePath } : {}) }));
    const files  = _snapFiles
        .map((f: any) => f.contentType === 'text' || f.size < _ATTACH_BINARY_MAX
            ? { name: f.name, mimeType: f.mimeType, contentType: f.contentType, content: f.content, size: f.size, ...(f.workspacePath ? { workspacePath: f.workspacePath } : {}) }
            : { name: f.name, mimeType: f.mimeType, contentType: f.contentType, content: '', size: f.size, bytesNotKept: true, ...(f.workspacePath ? { workspacePath: f.workspacePath } : {}) });

    const _commit = (data: any) => {
        localStorage.setItem(ckptKey(id), JSON.stringify(data));
        // Re-read the list immediately before writing (minimises concurrent-tab overwrite window).
        // Skip if already present (idempotent under concurrent saves of the same checkpoint).
        const list: string[] = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]');
        if (!list.includes(id)) list.push(id);
        if (list.length > _CKPT_LIST_MAX) {
            const dropped = list.splice(0, list.length - _CKPT_LIST_MAX);
            dropped.forEach(old => localStorage.removeItem(ckptKey(old)));
            if (typeof sessionDeleteCheckpointAttachments === 'function') sessionDeleteCheckpointAttachments(dropped);
        }
        localStorage.setItem(KEYS.CKPT_LIST, JSON.stringify(list));
    };
    // Attachments (base64 images, file contents) go to the session store (IndexedDB) when it
    // has one — 50 checkpoints of screenshots filled localStorage. Without it, localStorage.
    const _inStore = (images.length || files.length)
        && typeof sessionHas === 'function' && sessionHas('saveCheckpointAttachments');
    try {
        if (_inStore) {
            _commit({ ...base, attachments: true });
            // If the store write fails, keep them inline after all (best-effort).
            sessionSaveCheckpointAttachments(id, { images, files }).then((ok: boolean) => {
                if (!ok) try { localStorage.setItem(ckptKey(id), JSON.stringify({ ...base, images, files })); } catch (e: any) { console.warn('[checkpoint] the attachments of a checkpoint could not be kept:', e?.message ?? e); }
            });
        } else {
            _commit({ ...base, images, files });
        }
    } catch (e: any) {
        console.warn('[checkpoint] saved without its attachments (storage full?):', e?.message ?? e);
        try { _commit(base); } catch (e: any) { console.warn('[checkpoint] the checkpoint could not be saved:', e?.message ?? e); }  // fallback: save without attachments if quota exceeded
    }
    return id;
}

// A checkpoint's attachments: inline (older checkpoints, or no session store) or in the store.
// Put a checkpoint's files back into the pending attachments. A large binary was saved without its bytes: it is re-attached
// from its workspace copy, and named in a notice when that copy is gone.
async function _restoreCheckpointFiles(files: any[]): Promise<void> {
    const lost: string[] = [];
    for (const f of files) {
        if (!f.bytesNotKept) { restoreFileAttachment(f); continue; }
        try {
            if (!f.workspacePath) throw new Error('no workspace copy');
            await addWorkspaceAttachment(f.workspacePath, f.mimeType);
        } catch { lost.push(f.name); }
    }
    if (lost.length) appendMessage?.('model', `<em style="color:var(--muted)">Not re-attached (too large for the checkpoint and not in the workspace any more): ${lost.map(esc).join(', ')}. Attach again to include it.</em>`);
}

// Return keyboard focus to the composer when a turn ends, unless the reader is working in an open picker or dialog: moving focus
// behind it sent their next keystrokes (and Enter) to the composer, which submitted its draft.
function _focusComposer(el?: HTMLElement | null): void {
    const a = document.activeElement as HTMLElement | null;
    if (a && a.closest?.('.ws-pick-overlay, .fg-modal-overlay, #msg-search-modal, #input-model-picker')) return;
    (el ?? document.getElementById('agent-input'))?.focus();
}

// `unavailable`: the checkpoint says it had attachments and they could not be loaded (a read error, or the record is gone). An empty list is then not "no attachments".
async function _checkpointAttachments(ckptId: string, ckpt: any): Promise<{ images: any[]; files: any[]; unavailable?: boolean }> {
    if (ckpt?.attachments && typeof sessionLoadCheckpointAttachments === 'function') {
        const stored = await sessionLoadCheckpointAttachments(ckptId);
        if (stored) return stored;
        if (!(ckpt?.images?.length || ckpt?.files?.length)) return { images: [], files: [], unavailable: true };
    }
    return { images: ckpt?.images ?? [], files: ckpt?.files ?? [] };
}

// One-time move of attachments that earlier versions stored inline in localStorage
// checkpoints into the session store. Called at startup once the store is injected.
async function migrateCheckpointAttachments(): Promise<void> {
    if (typeof sessionHas !== 'function' || !sessionHas('saveCheckpointAttachments')) return;
    let list: string[] = [];
    try { list = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]'); } catch {}
    for (const id of list) {
        try {
            const d = JSON.parse(localStorage.getItem(ckptKey(id)) || 'null');
            if (!d || !(d.images?.length || d.files?.length)) continue;
            const { images = [], files = [], ...rest } = d;
            if (!await sessionSaveCheckpointAttachments(id, { images, files })) return;
            localStorage.setItem(ckptKey(id), JSON.stringify({ ...rest, attachments: true }));
        } catch (e) { console.warn('[checkpoint] attachment migration failed:', id, e); }
    }
}

async function _saveCheckpointSnapshot(ckptId: string): Promise<void> {
    if (!activeChatId || typeof saveCheckpointSnapshot !== 'function') return;
    try { await saveCheckpointSnapshot(activeChatId, ckptId); }
    catch (e) { console.warn('[checkpoint] snapshot failed:', e); }
}

// The turn's changed files, last edited first, as a one-line list at the left of the action row:
// + added (green), ~ changed (yellow), - deleted (red). CSS truncates it to the row's width.
// Static spans, so the list survives the chat being saved and reloaded.
async function _prependChangedFiles(row: HTMLElement, diff: { idbDelta: any[]; localDelta: any[] }): Promise<void> {
    const items = [
        ...diff.idbDelta.map(f => ({ name: f.name as string, op: f.op as string })),
        ...diff.localDelta.map(f => ({ name: 'local/' + f.name, op: f.op as string })),
    ];
    if (!items.length) return;
    const mtime = new Map<string, number>();
    try { for (const f of await agentListFiles()) mtime.set(f.name, f.lastModified || 0); } catch {}
    // Deleted files have no timestamp any more: they go last.
    items.sort((a, b) => (mtime.get(b.name) ?? -1) - (mtime.get(a.name) ?? -1) || a.name.localeCompare(b.name));
    const list = document.createElement('div');
    list.className = 'agent-turn-files';
    const mark: Record<string, [string, string]> = { add: ['+', 'df-add'], delete: ['-', 'df-del'], modify: ['~', 'df-mod'] };
    for (const it of items) {
        const [sym, cls] = mark[it.op] ?? mark.modify;
        const span = document.createElement('span');
        span.className = cls;
        span.dataset.op = it.op;
        span.dataset.name = it.name;
        if (it.op !== 'delete') span.title = it.op === 'modify' ? 'Click to view the diff' : 'Click to open the file';
        span.textContent = sym + it.name;
        list.appendChild(span);
    }
    list.title = items.map(it => `${(mark[it.op] ?? mark.modify)[0]} ${it.name}`).join('\n');
    row.prepend(list);
    fitChangedFiles(list);
}

// Shows as many of the list's files as fit its width, newest first. When some are left out, the list
// ends with "..." so it is clear that not all changes are shown (the tooltip has them all). Run again
// whenever the width changes; init.ts watches every list with a ResizeObserver.
function fitChangedFiles(list: HTMLElement): void {
    list.querySelector('.df-more')?.remove();
    const items = [...list.children] as HTMLElement[];
    for (const it of items) {
        it.hidden = false;
        if (it.dataset.full) it.textContent = it.dataset.full;
    }
    if (!items.length || list.scrollWidth <= list.clientWidth) return;
    const more = document.createElement('span');
    more.className = 'df-more';
    more.textContent = '...';
    list.appendChild(more);
    let shown = items.length;
    while (shown > 1 && list.scrollWidth > list.clientWidth) items[--shown].hidden = true;
    // Even the first name is too long: cut it down, keeping its marker.
    const first = items[0];
    if (list.scrollWidth > list.clientWidth) {
        const full = first.dataset.full = first.dataset.full ?? first.textContent ?? '';
        let n = full.length;
        while (n > 2 && list.scrollWidth > list.clientWidth) first.textContent = full.slice(0, --n) + '...';
    }
}

// Takes a post-turn snapshot and, if files changed, appends a Diff button to the AI message.
async function _appendDiffButton(msgDiv: HTMLElement, chatId: string): Promise<void> {
    if (!chatId || typeof saveCheckpointSnapshot !== 'function' || typeof getCheckpointDiff !== 'function') return;
    const postCkptId = `post_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    try {
        await saveCheckpointSnapshot(chatId, postCkptId);
        const diff = await getCheckpointDiff(chatId, postCkptId);
        if (!diff || (!diff.idbDelta.length && !diff.localDelta.length)) return;
        const bubble = msgDiv.querySelector('.agent-msg-bubble');
        if (!bubble) return;
        // Append diff button to the action row that finalize() already created.
        // Set checkpointId on it now so delegation can find it after page reload.
        const row = (bubble.querySelector('.agent-turn-diff-row') as HTMLElement)
            ?? (() => {
                const r = document.createElement('div');
                r.className = 'agent-turn-diff-row';
                bubble.appendChild(r);
                return r;
            })();
        row.dataset.checkpointId = postCkptId; // persists in saved HTML so delegation survives reload
        const btn = document.createElement('button');
        btn.className = 'agent-ckpt-btn agent-turn-diff-btn';
        btn.dataset.action = 'diff';
        btn.textContent = '⊟ Diff';
        btn.title = 'Show file changes made this turn (workspace + local filesystem)';
        btn.onclick = () => showCheckpointDiff(postCkptId, chatId);
        row.appendChild(btn);
        await _prependChangedFiles(row, diff);
    } catch {}
}

// Drop session-log/raw-capture entries recorded at/after sinceMs so a
// Rewind/Rerun/Retry doesn't leave the old failed attempt's log trail sitting alongside
// the replacement — otherwise conversationLog/raw-captures only ever grow. Shared by
// applyCheckpoint (Rewind, Rerun) and retryLastTurn (the retry button).
function _pruneLogsFrom(sinceMs: number): void {
    if (!activeChatId || !Number.isFinite(sinceMs)) return;
    pruneConvoLogFrom?.(activeChatId, sinceMs);
    sessionPruneRawFrom?.(activeChatId, sinceMs);
}

// Puts the workspace back to a checkpoint's snapshot; local-folder files are restored only after the user agrees.
// Returns 'ok', 'missing' (no snapshot of this point exists: nothing was restored) or 'failed' (the restore threw; the storage change is transactional, so the workspace is as it was).
async function _restoreCheckpointWorkspaceUI(ckptId: string): Promise<'ok' | 'missing' | 'failed'> {
    if (activeChatId && typeof restoreCheckpointWorkspace === 'function') {
        try {
            const res = await restoreCheckpointWorkspace(activeChatId, ckptId);
            const { found } = res;
            await _restoreLocalFiles(res, note => appendMessage?.('model', `<em style="color:var(--muted)">${escapeHtml(note)}</em>`));
            renderFileList?.();
            return found === false ? 'missing' : 'ok';
        } catch (e) { console.warn('[checkpoint] workspace restore failed:', e); return 'failed'; }
    }
    return 'ok';
}

async function applyCheckpoint(ckptId: string): Promise<boolean> {
    // An outdated tab cannot save what a restore or a re-run would change: it restored the workspace and cut the history before agentSend refused (review of e6d15e1).
    if ((window as any).__fgTabOutdated) { appendMessage?.('model', '<em style="color:var(--muted)">FreeGent was updated in another tab, so this tab can no longer save. Reload it to restore a checkpoint or re-run.</em>'); return false; }
    const raw = localStorage.getItem(ckptKey(ckptId));
    if (!raw) {
        // Checkpoint metadata was cleared (e.g. browser storage cleared, or >50 turns).
        // Show an in-chat notice rather than alert() which browsers may suppress silently.
        console.warn('[checkpoint] not found in localStorage:', ckptId);
        appendMessage?.('model', '<em style="color:var(--muted)">Checkpoint data no longer available — history context was cleared. You can still read the conversation above.</em>');
        return false;
    }
    let rec: any;
    try { rec = JSON.parse(raw); } catch { rec = null; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec) || !Number.isInteger(rec.openaiLen) || rec.openaiLen < 0) {   // a damaged record: the same notice as a missing one, not a throw out of the button
        console.warn('[checkpoint] unreadable:', ckptId);
        appendMessage?.('model', '<em style="color:var(--muted)">Checkpoint data is damaged and cannot be restored. You can still read the conversation above.</em>');
        return false;
    }
    const { openaiLen, roleName, chatId: ckptChat } = rec;
    // A checkpoint belongs to the chat it was taken in: applied to another one it would cut that chat's history and restore the wrong workspace.
    if (ckptChat && activeChatId && ckptChat !== activeChatId) {
        console.warn('[checkpoint] belongs to another chat:', ckptId);
        appendMessage?.('model', '<em style="color:var(--muted)">This checkpoint belongs to another chat, so nothing was changed.</em>');
        return false;
    }
    // The workspace goes back first: when it cannot, the conversation stays as it is (history cut and a rerun sent against the newer files is a mismatch nobody asked for).
    const restored = await _restoreCheckpointWorkspaceUI(ckptId);
    // The workspace restore awaits; chat switching stays on meanwhile. Rewinding the history now would cut the chat the user has since opened (codex R543).
    if (ckptChat && activeChatId && ckptChat !== activeChatId) {
        appendMessage?.('model', '<em style="color:var(--muted)">You switched chats while the workspace was being restored, so the conversation was not rewound.</em>');
        return false;
    }
    if (restored === 'failed') {
        appendMessage?.('model', '<em style="color:var(--muted)">The workspace could not be restored to this point, so the conversation was not rewound either. Nothing was changed.</em>');
        return false;
    }
    if (restored === 'missing' && !confirm('There is no workspace snapshot for this point, so the files cannot be put back.\n\nOK rewinds the conversation only (the workspace stays as it is); Cancel changes nothing.')) return false;
    setChatHistory(getChatHistory().slice(0, openaiLen));
    setLastUserMessageText('');
    // Checkpoint id is a Date.now() timestamp — see saveCheckpoint.
    _pruneLogsFrom(parseInt(ckptId, 10));
    // Restore the role active at checkpoint time so rerun starts from the right role.
    // roleName is null for pre-Agent-role checkpoints → fall back to Agent default.
    if (roleName) setMainAgentRole(roleName);
    else if (typeof clearMainAgentRole === 'function') clearMainAgentRole(); // restores Agent
    return true;
}

// Chats tab: set the workspace to the state of one of a chat's snapshots (its start or end).
// Unlike rewindToCheckpoint this leaves the chat's messages alone and works for any chat.
async function restoreChatWorkspace(chatId: string, ckptId: string): Promise<boolean> {
    if (aiBusy()) { alert('An AI task is running — stop it before restoring the workspace.'); return false; }
    if (typeof restoreCheckpointWorkspace !== 'function') return false;
    try {
        await _restoreLocalFiles(await restoreCheckpointWorkspace(chatId, ckptId), note => alert(note));
        renderFileList?.();
        return true;
    } catch (e) {
        alert('Workspace restore failed: ' + ((e as any)?.message || e));
        return false;
    }
}

// The local-folder part of a checkpoint restore (restoreCheckpointWorkspace returns it), after the user agrees. Only offered when a folder is
// actually synced via FSA: without an active handle writeFsaFile throws at once, and "Restore all" appeared to do nothing.
async function _restoreLocalFiles(res: { localFiles: Array<{ name: string; content: string | null; encoding?: string | null }>; localFolder?: string | null; localFolderMismatch?: boolean },
                                  notify: (note: string) => void): Promise<void> {
    const canWrite = typeof writeFsaFile === 'function' && typeof hasFsaFolder === 'function' && hasFsaFolder();
    if (!canWrite) return;
    if (res.localFolderMismatch) {
        notify(`The local files of this snapshot belong to the folder “${res.localFolder}”, not the one open now, so the open folder was left as it is. Only the workspace was restored.`);
        return;
    }
    const files = res.localFiles;
    if (!files.length) return;
    const deletes = files.filter(f => f.content === null).length;
    if (!(await _confirmLocalRestore(files.length - deletes, deletes, res.localFolder ?? null))) return;
    // Parallel writes: don't let one stalled FSA handle block the rest.
    // A file the folder would not take (it has become a directory, permission) is reported, not counted as restored (Sol 6.2 review of fbc2c53).
    const failed: string[] = [];
    await Promise.all(files.map(async f => {
        try {
            if (f.content === null) await deleteFsaFile(f.name);
            else await writeFsaFile(f.name, f.content, f.encoding ?? null);
        } catch (e: any) {
            // A delete of a file that is already gone is the state the restore wanted.
            if (f.content === null && /not[ _-]?found|could not be found|no such/i.test(String(e?.name ?? '') + ' ' + String(e?.message ?? ''))) return;
            failed.push(f.name);
        }
    }));
    if (failed.length) notify(`${failed.length} file${failed.length === 1 ? '' : 's'} in the local folder could not be restored: ${failed.slice(0, 5).join(', ')}${failed.length > 5 ? ', …' : ''}.`);
}

function _confirmLocalRestore(writes: number, deletes = 0, folder: string | null = null): Promise<boolean> {
    // "Don't show this again" was given for overwrites; a restore that deletes files still asks.
    if (!deletes && localStorage.getItem(KEYS.CKPT_LOCAL_WARN_OK) === '1') return Promise.resolve(true);
    return new Promise(resolve => {
        const ov = document.createElement('div');
        ov.className = 'fg-modal-overlay';
        ov.innerHTML = `<div class="fg-modal fg-modal-sm">
            <div class="fg-modal-header"><span class="fg-modal-title">Restore local files?</span></div>
            <div class="fg-modal-body"><p>To match this checkpoint, ${writes} file(s) will be overwritten${deletes ? ` and ${deletes} file(s) made since will be deleted` : ''} in the local folder${folder ? ` “${escapeHtml(folder)}”` : ''} on your filesystem.</p>
            <label class="fg-modal-check-label"><input type="checkbox" id="fg-local-cb"> Don't show this again</label></div>
            <div class="fg-modal-btns">
                <button class="fg-modal-btn fg-modal-btn-cancel">Skip local files</button>
                <button class="fg-modal-btn fg-modal-btn-ok">Restore all</button>
            </div></div>`;
        document.body.appendChild(ov);
        (ov.querySelector('.fg-modal-btn-cancel') as HTMLElement).onclick = () => { ov.remove(); resolve(false); };
        (ov.querySelector('.fg-modal-btn-ok') as HTMLElement).onclick = () => {
            if ((ov.querySelector('#fg-local-cb') as HTMLInputElement).checked) localStorage.setItem(KEYS.CKPT_LOCAL_WARN_OK, '1');
            ov.remove(); resolve(true);
        };
    });
}

function _showSideBySideDiff(filename: string, oldContent: string, newContent: string): void {
    const oldLines = splitLines(oldContent);
    const newLines = splitLines(newContent);
    const regions  = diffRegions(oldLines, newLines);
    let rows = '';
    for (const r of regions) {
        if (r.type === 'eq') {
            for (let k = 0; k < r.baseEnd - r.baseStart; k++) {
                const i = r.baseStart + k, j = r.sideStart + k;
                rows += `<tr><td class="fg-sdiff-ln">${i+1}</td><td class="fg-sdiff-cell">${escapeHtml(oldLines[i])}</td>`
                      + `<td class="fg-sdiff-ln">${j+1}</td><td class="fg-sdiff-cell">${escapeHtml(newLines[j])}</td></tr>`;
            }
        } else if (r.type === 'del') {
            for (let i = r.baseStart; i < r.baseEnd; i++)
                rows += `<tr class="fg-sdiff-del"><td class="fg-sdiff-ln">${i+1}</td><td class="fg-sdiff-cell">${escapeHtml(oldLines[i])}</td>`
                      + `<td class="fg-sdiff-ln"></td><td class="fg-sdiff-cell"></td></tr>`;
        } else if (r.type === 'ins') {
            for (let j = r.sideStart; j < r.sideEnd; j++)
                rows += `<tr class="fg-sdiff-ins"><td class="fg-sdiff-ln"></td><td class="fg-sdiff-cell"></td>`
                      + `<td class="fg-sdiff-ln">${j+1}</td><td class="fg-sdiff-cell">${escapeHtml(newLines[j])}</td></tr>`;
        } else {
            const dLen = r.baseEnd - r.baseStart, iLen = r.sideEnd - r.sideStart;
            for (let k = 0; k < Math.max(dLen, iLen); k++) {
                const hasOld = k < dLen, hasNew = k < iLen;
                const i = r.baseStart + k, j = r.sideStart + k;
                rows += `<tr><td class="fg-sdiff-ln">${hasOld ? i+1 : ''}</td>`
                      + `<td class="fg-sdiff-cell${hasOld ? ' fg-sdiff-del-cell' : ''}">${hasOld ? escapeHtml(oldLines[i]) : ''}</td>`
                      + `<td class="fg-sdiff-ln">${hasNew ? j+1 : ''}</td>`
                      + `<td class="fg-sdiff-cell${hasNew ? ' fg-sdiff-ins-cell' : ''}">${hasNew ? escapeHtml(newLines[j]) : ''}</td></tr>`;
            }
        }
    }
    const ov2 = document.createElement('div');
    ov2.className = 'fg-modal-overlay';
    ov2.style.zIndex = '9100';
    ov2.innerHTML = `<div class="fg-modal fg-sdiff-modal"><div class="fg-modal-header"><span class="fg-modal-title">${escapeHtml(filename)}</span><button class="fg-modal-close">✕</button></div><div class="fg-modal-body fg-sdiff-body"><table class="fg-sdiff-table"><thead><tr><th class="fg-sdiff-ln"></th><th class="fg-sdiff-hdr">Before</th><th class="fg-sdiff-ln"></th><th class="fg-sdiff-hdr">After</th></tr></thead><tbody>${rows}</tbody></table></div></div>`;
    (ov2.querySelector('.fg-modal-close') as HTMLElement).onclick = () => ov2.remove();
    ov2.addEventListener('click', e => { if (e.target === ov2) ov2.remove(); });
    document.body.appendChild(ov2);
}

// What a click on one changed file does, in the Diff window and in the turn's file list: a modified
// file opens the side-by-side diff, an added file opens in a tab, a deleted file has nothing to show.
// Returns true when a file tab was opened.
function _openChangedFile(f: { name: string; op: string; content?: string | null; oldContent?: string }): boolean {
    if (f.op === 'modify') { _showSideBySideDiff(f.name, f.oldContent ?? '', f.content ?? ''); return false; }
    if (f.op === 'add') {
        // The exact name, "local/…" included, as the file list opens it: stripped, a Local Folder file opened the Workspace file of the same name when there was one (codex N24).
        if (typeof openFileTab === 'function') openFileTab(f.name);
        return true;
    }
    return false;
}

// The turn's file list: one changed file, by its name as shown in the list.
async function showCheckpointFileDiff(ckptId: string, name: string, forChatId: string | null = null): Promise<void> {
    const chatId = forChatId ?? activeChatId;
    if (!chatId || typeof getCheckpointDiff !== 'function') return;
    const diff = await getCheckpointDiff(chatId, ckptId);
    if (!diff) return;
    const all = [...diff.idbDelta, ...diff.localDelta.map((f: any) => ({ ...f, name: 'local/' + f.name }))];
    const f = all.find((x: any) => x.name === name);
    if (f) _openChangedFile(f);
}

async function showCheckpointDiff(ckptId: string, forChatId: string | null = null): Promise<void> {
    const chatId = forChatId ?? activeChatId;
    if (!chatId || typeof getCheckpointDiff !== 'function') return;
    const diff = await getCheckpointDiff(chatId, ckptId);
    const _sz  = (n: any) => n >= 1048576 ? `${(n/1048576).toFixed(1)}MB` : n >= 1024 ? `${(n/1024).toFixed(1)}KB` : `${n}B`;

    let bodyHtml: any, all: any[] = [];
    if (!diff || (!diff.idbDelta.length && !diff.localDelta.length)) {
        bodyHtml = '<div class="fg-diff-empty">No workspace changes at this checkpoint.</div>';
    } else {
        all = [
            ...diff.idbDelta,
            ...diff.localDelta.map((f: any) => ({ ...f, name: 'local/' + f.name })),
        ];
        const byOp = (op: any) => all.filter(f => f.op === op);
        const section = (label: any, cls: any, files: any) => {
            if (!files.length) return '';
            return `<div class="fg-diff-section"><div class="fg-diff-label ${cls}">${label} (${files.length})</div>`
                + files.map((f: any) => {
                    const idx = all.indexOf(f);
                    const clickable = (f.op === 'modify' || f.op === 'add') ? ' fg-diff-file-clickable' : '';
                    const hint = f.op === 'modify' ? ' title="Double-click to view diff"' : f.op === 'add' ? ' title="Double-click to open file"' : '';
                    return `<div class="fg-diff-file${clickable}" data-idx="${idx}"${hint}>${escapeHtml(f.name)}`
                        + (f.content != null ? ` <span class="fg-diff-size">${_sz(f.content.length)}</span>` : '')
                        + `</div>`;
                }).join('')
                + `</div>`;
        };
        bodyHtml = section('Added', 'fg-diff-add', byOp('add'))
                 + section('Modified', 'fg-diff-mod', byOp('modify'))
                 + section('Deleted', 'fg-diff-del', byOp('delete'));
    }

    const ov = document.createElement('div');
    ov.className = 'fg-modal-overlay';
    ov.innerHTML = `<div class="fg-modal"><div class="fg-modal-header"><span class="fg-modal-title">Workspace diff</span><button class="fg-modal-close">✕</button></div><div class="fg-modal-body">${bodyHtml}</div></div>`;
    (ov.querySelector('.fg-modal-close') as HTMLElement).onclick = () => ov.remove();
    ov.addEventListener('click', e => { if (e.target === ov) ov.remove(); });
    ov.querySelectorAll('.fg-diff-file-clickable[data-idx]').forEach(el => {
        const f = all[+((el as HTMLElement).dataset.idx as string)];
        if (!f) return;
        el.addEventListener('dblclick', e => {
            e.stopPropagation();
            if (_openChangedFile(f)) ov.remove();
        });
    });
    document.body.appendChild(ov);
}

function pruneMessagesAfterCheckpoint(checkpointRow: HTMLElement): void {
    const msgs = getMessagesEl();
    if (!msgs) return;

    // Walk up to the direct child of msgs — handles checkpoints nested inside
    // agent-loop or other sub-containers (agentSend called with a container arg).
    // If checkpointRow is detached (createResponsePlaceholder moved it into the model
    // response div and removed it), find the model response div by checkpoint ID.
    let boundary: Element | null = msgs.contains(checkpointRow)
        ? checkpointRow
        : (() => {
            const id = checkpointRow.dataset.checkpointId;
            return id ? msgs.querySelector(`.agent-msg-model[data-checkpoint-id="${id}"]`) : null;
        })();
    if (!boundary) return;
    while (boundary.parentElement && boundary.parentElement !== msgs) {
        boundary = boundary.parentElement;
    }

    // Remove all direct children of msgs that come after the boundary.
    let el: Element | null = msgs.lastElementChild;
    while (el && el !== boundary) {
        const prev = el.previousElementSibling;
        el.remove();
        el = prev;
    }

    // Remove boundary and the user message that preceded it.
    const userMsgEl = boundary.previousElementSibling;
    if (boundary.parentNode) boundary.remove();
    if (userMsgEl?.parentNode) userMsgEl.remove();
}

async function rewindToCheckpoint(ckptId: string, checkpointRow: HTMLElement): Promise<void> {
    if (aiBusy()) { console.warn('[rewind] blocked — an AI task is running'); return; }
    if (!await applyCheckpoint(ckptId)) return;
    pruneMessagesAfterCheckpoint(checkpointRow);
    saveHistory();
    updateTokenLabel();
    setInputState(true);
}

// The Rewind button: it drops every later message and puts the workspace back, and neither can be undone.
async function rewindWithConfirm(ckptId: string, checkpointRow: HTMLElement): Promise<void> {
    if (aiBusy()) return;
    if (!confirm('Rewind to before this message?\n\nThe messages after it are removed and the workspace is restored to how it was then. This cannot be undone.')) return;
    await rewindToCheckpoint(ckptId, checkpointRow);
}

async function rerunCheckpoint(ckptId: string, checkpointRow: HTMLElement): Promise<void> {
    if (aiBusy()) { console.warn('[rerun] blocked — an AI task is running'); return; }
    await _withChatLease(null, () => _rerunCheckpointLeased(ckptId, checkpointRow));
}
async function _rerunCheckpointLeased(ckptId: string, checkpointRow: HTMLElement): Promise<void> {
    if (aiBusy()) return;
    const raw = localStorage.getItem(ckptKey(ckptId));
    if (!raw) {
        console.warn('[checkpoint] not found in localStorage:', ckptId);
        appendMessage?.('model', '<em style="color:var(--muted)">Checkpoint data no longer available — cannot re-run this message.</em>');
        return;
    }
    const ckpt = JSON.parse(raw);
    const { userText } = ckpt;
    const sourceChat = activeChatId;   // the rerun belongs to this chat for as long as it takes to load the attachments
    const { images, files, unavailable } = await _checkpointAttachments(ckptId, ckpt);
    if (activeChatId !== sourceChat || aiBusy()) { console.warn('[rerun] dropped: the open chat changed or an AI task started while the attachments loaded; nothing was changed'); return; }
    if (unavailable && !confirm('The files attached to this message could not be loaded.\n\nOK reruns it with the text only; Cancel changes nothing.')) return;
    if (!userText && !images.length && !files.length) { console.warn('[checkpoint] no message content in checkpoint:', ckptId); return; }
    if (!await applyCheckpoint(ckptId)) return;
    if (activeChatId !== sourceChat) return;
    pruneMessagesAfterCheckpoint(checkpointRow);
    saveHistory();
    updateTokenLabel();
    setInputState(true);
    // Restore attachments into the pending arrays so agentSend() picks them up
    clearImageAttachments();
    for (const img of images) addImageAttachment(img.mimeType, img.base64, { name: img.name, workspacePath: img.workspacePath });
    await _restoreCheckpointFiles(files);
    const input = document.getElementById('agent-input') as HTMLTextAreaElement | null;
    if (input) { _setInputText(input, userText || ''); autoResizeTextarea(input); }
    await agentSend();   // the chat lease is held until the turn has taken it over
}

function clearCheckpoints(): void {
    try {
        const list = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]');
        list.forEach((id: any) => localStorage.removeItem(ckptKey(id)));
        localStorage.removeItem(KEYS.CKPT_LIST);
        if (typeof sessionDeleteCheckpointAttachments === 'function') sessionDeleteCheckpointAttachments(list);
    } catch {}
}

// Delete one chat's checkpoints. Checkpoints saved before they recorded a chatId are kept;
// they age out of the _CKPT_LIST_MAX window or go with clearCheckpoints() on project clear.
function deleteChatCheckpoints(chatId: string): void {
    try {
        const list: string[] = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]');
        const dropped = list.filter(id => {
            try { return JSON.parse(localStorage.getItem(ckptKey(id)) || 'null')?.chatId === chatId; }
            catch { return false; }
        });
        if (!dropped.length) return;
        dropped.forEach(id => localStorage.removeItem(ckptKey(id)));
        localStorage.setItem(KEYS.CKPT_LIST, JSON.stringify(list.filter(id => !dropped.includes(id))));
        if (typeof sessionDeleteCheckpointAttachments === 'function') sessionDeleteCheckpointAttachments(dropped);
    } catch {}
}

// ── Rerun the AI turn from a step box ─────────────────────────────────────
// The ↺ Rerun button on step boxes (step graph + event log) carries data-hist-len: the length of
// the chat history that step's model call started from. Rerun cuts the history back to that
// length and continues the turn loop from there, in a bubble that keeps the earlier steps.
function _confirmRerunStep(): Promise<{ resetWorkspace: boolean } | null> {
    return new Promise(resolve => {
        const ov = document.createElement('div');
        ov.className = 'fg-modal-overlay';
        ov.innerHTML = `<div class="fg-modal fg-modal-sm">
            <div class="fg-modal-header"><span class="fg-modal-title">Rerun from this step?</span></div>
            <div class="fg-modal-body"><p>Rerun the turn from this step. <span id="fg-rerun-ws-note">Workspace is not reset.</span> This step and everything after it are removed.</p>
            <label class="fg-modal-check-label"><input type="checkbox" id="fg-rerun-ws"> Reset Turn-initial Workspace</label></div>
            <div class="fg-modal-btns">
                <button class="fg-modal-btn fg-modal-btn-cancel">Cancel</button>
                <button class="fg-modal-btn fg-modal-btn-ok">Rerun</button>
            </div></div>`;
        document.body.appendChild(ov);
        const wsCb = ov.querySelector('#fg-rerun-ws') as HTMLInputElement;
        const wsNote = ov.querySelector('#fg-rerun-ws-note') as HTMLElement;
        wsCb.onchange = () => { wsNote.textContent = wsCb.checked ? 'Workspace is reset to the start of the turn.' : 'Workspace is not reset.'; };
        const done = (v: { resetWorkspace: boolean } | null) => { ov.remove(); resolve(v); };
        (ov.querySelector('.fg-modal-btn-cancel') as HTMLElement).onclick = () => done(null);
        (ov.querySelector('.fg-modal-btn-ok') as HTMLElement).onclick = () =>
            done({ resetWorkspace: (ov.querySelector('#fg-rerun-ws') as HTMLInputElement).checked });
        ov.addEventListener('click', e => { if (e.target === ov) done(null); });
    });
}

// The checkpoint id of the user message that started the turn this element belongs to.
function _turnCheckpointId(el: Element): string | null {
    const msgs = getMessagesEl();
    let top: Element | null = el;
    while (top && top.parentElement !== msgs) top = top.parentElement;
    for (let n: Element | null = top; n; n = n.previousElementSibling) {
        const id = (n as HTMLElement).dataset?.checkpointId;
        if (id) return id;
    }
    return null;
}

async function rerunFromStep(btn: HTMLElement): Promise<void> {
    if (aiBusy()) { alert('An AI task is running — stop it before rerunning.'); return; }   // here too: the lease below must not be taken and released under a running turn
    await _withChatLease(null, () => _rerunFromStepLeased(btn));
}
async function _rerunFromStepLeased(btn: HTMLElement): Promise<void> {
    if (aiBusy()) { alert('An AI task is running — stop it before rerunning.'); return; }
    const histLen = Number(btn.dataset.histLen);
    const hist = getChatHistory();
    if (!Number.isInteger(histLen) || histLen < 1 || histLen > hist.length) {
        alert('This step can no longer be rerun: the conversation history it started from is gone (compacted, rewound or cleared).');
        return;
    }
    const startChat = activeChatId;
    const choice = await _confirmRerunStep();
    if (!choice) return;
    if (aiBusy() || activeChatId !== startChat) return;   // the modal awaited: a turn may have started or the chat changed meanwhile
    const oldDiv = btn.closest('.agent-msg') as HTMLElement | null;
    if (!oldDiv) return;
    const ckptId = oldDiv.dataset.checkpointId || _turnCheckpointId(btn);
    if (choice.resetWorkspace) {
        // The workspace goes back first, as in applyCheckpoint: when it cannot, the history stays and nothing is rerun against newer files.
        if (!ckptId) { alert('The turn-initial workspace snapshot is no longer available; the workspace was left as it is.'); }
        else {
            const restored = await _restoreCheckpointWorkspaceUI(ckptId);
            if (restored === 'failed') { alert('The workspace could not be restored to this step, so nothing was rerun.'); return; }
            if (restored === 'missing' && !confirm('There is no workspace snapshot for this point, so the files cannot be put back.\n\nOK reruns the step against the current files; Cancel changes nothing.')) return;   // as applyCheckpoint asks
            if (aiBusy() || activeChatId !== startChat) return;
        }
    }
    setChatHistory(hist.slice(0, histLen));
    updateTokenLabel();
    // Later messages belong to a history that no longer exists.
    while (oldDiv.nextElementSibling) oldDiv.nextElementSibling.remove();
    // The new bubble takes over the steps before this one and continues the graph; the old one goes.
    await runTurnFromHistory(() => {
        const ph: RenderAdapter = createResponsePlaceholder(null, { continueFrom: { oldDiv, cutSeq: Number(btn.dataset.seq) } });
        oldDiv.remove();
        return ph;
    });
}

// Runs the AI turn on the chat history as it stands, with no new user message: the tail of _agentSendReady. A rerun from a step uses it after cutting
// the history back (the WebUI continues the step graph in a new bubble; the TUI continues the turn it cut). `makePlaceholder` builds the
// turn's display.
async function runTurnFromHistory(makePlaceholder: () => RenderAdapter): Promise<void> {
    (window as any).reopenApprovals?.();   // a Stop closed the gate; a rerun may ask again (codex review of cacfd79)
    setSoftStopPending(false);
    if (typeof _resetModelWarmup === 'function') _resetModelWarmup();   // a browser global: the terminal UI has none (a bare call there is a ReferenceError)
    setAgentStreaming(true);
    setInputState(false);
    repairOAIHistory();
    _resetPerTurnState(getChatHistory());   // the failure counts and tool-call history of the attempt being rerun would end this one early
    const _ph: RenderAdapter = makePlaceholder();
    setActivePlaceholder(_ph);
    setActiveAbortController(new AbortController());
    const _ctrl0 = activeAbortController;
    const placeholder = activePlaceholder;
    if (!mainAgentRole) setMainAgentRole('director');
    try {
        const finalText = await runTurn(null, placeholder, { toolFilterOverride: null });
        placeholder.finalize(_uiFinalText(finalText));
    } catch (err) {
        _handleTurnError(err, placeholder, 'agent');
    }
    try {
        updateChatMetaLastAt(activeChatId);
        saveHistory();
    } finally {
        _tearDownTurn(undefined, _ctrl0);
    }
    runPostTurnAgents().catch((e: any) => console.warn('[post-turn]', e?.message ?? e));
    setTimeout(() => _processQueue(), 0);
}

// Buttons are rebuilt from saved HTML after a reload, so handlers are bound by a function, not inline.
function bindRerunButton(btn: HTMLElement): void {
    btn.onclick = (e: MouseEvent) => { e.stopPropagation(); void rerunFromStep(btn); };
}
Object.assign(window, { rerunFromStep, bindRerunButton, rerunTurnFromHistory: runTurnFromHistory, _goalTakeQueued });

window.rewindToCheckpoint  = rewindToCheckpoint;
(window as any).rewindWithConfirm = rewindWithConfirm;
window.rerunCheckpoint   = rerunCheckpoint;
(window as any).showCheckpointFileDiff = showCheckpointFileDiff;
(window as any).fitChangedFiles = fitChangedFiles;

function appendCheckpointRow(ckptId: string, container: HTMLElement | null = null): HTMLElement {
    const row = document.createElement('div');
    row.className = 'agent-ckpt-row';
    row.dataset.checkpointId = ckptId;

    const rewindBtn = document.createElement('button');
    rewindBtn.className = 'agent-ckpt-btn'; rewindBtn.dataset.action = 'rewind';
    rewindBtn.textContent = '⏮ Rewind'; rewindBtn.title = 'Restore history to before this message';
    rewindBtn.onclick = (e) => { e.stopPropagation(); rewindWithConfirm(ckptId, row); };

    const rerunBtn = document.createElement('button');
    rerunBtn.className = 'agent-ckpt-btn'; rerunBtn.dataset.action = 'rerun';
    rerunBtn.textContent = '↺ Rerun'; rerunBtn.title = 'Rewind and re-send this message';
    rerunBtn.onclick = (e) => { e.stopPropagation(); rerunCheckpoint(ckptId, row); };

    const modelLabel = document.createElement('span');
    modelLabel.className = 'agent-ckpt-model';
    try {
        const ckpt     = JSON.parse(localStorage.getItem(ckptKey(ckptId)) || '{}');
        const provider = ckpt.provider || getProvider();
        const model    = ckpt.model    || getActiveModel();
        // Worker spec is a "provider|model" string — keep it joined for brevity.
        const worker = ckpt.workerModel ? modelFriendlyName(ckpt.workerModel) : '';
        const modelPart = worker ? `${model} · ${worker}` : model;
        modelLabel.textContent = `${provider} · ${modelPart}`;
    } catch { modelLabel.textContent = getActiveModel(); }

    row.append(rewindBtn, rerunBtn, modelLabel);
    (container || getMessagesEl())?.appendChild(row);
    return row;
}

// ── Message editing ────────────────────────────────────────────────────────

function _pruneFromUserMsg(msgEl: HTMLElement): void {
    const msgs = getMessagesEl();
    if (!msgs) return;
    let boundary: Element | null = msgEl;
    while (boundary.parentElement && boundary.parentElement !== msgs) boundary = boundary.parentElement;
    if (!msgs.contains(boundary)) return;
    let el: Element | null = msgs.lastElementChild;
    while (el && el !== boundary) { const p = el.previousElementSibling; el.remove(); el = p; }
    boundary.remove();
}

async function _startEditUserMsg(msgEl: HTMLElement): Promise<void> {
    if (aiBusy()) return;
    const ckptId = msgEl.dataset.checkpointId;
    if (!ckptId) return;
    const raw = localStorage.getItem(ckptKey(ckptId));
    if (!raw) {
        appendMessage?.('model', '<em style="color:var(--muted)">Checkpoint expired — cannot edit this message.</em>');
        return;
    }
    const { userText = '' } = JSON.parse(raw);
    const bubble = msgEl.querySelector('.agent-msg-bubble') as HTMLElement | null;
    if (!bubble) return;
    const origHtml = bubble.innerHTML;

    // Lock the bubble at its current rendered height before we clear it.
    // Without this, replacing the rendered HTML with a plain-text textarea makes
    // the bubble shrink (plain text is shorter than rendered markdown with code
    // blocks, headers, etc.).  Setting minHeight preserves the visual space.
    const origHeight = bubble.offsetHeight;
    bubble.style.minHeight = origHeight + 'px';
    bubble.innerHTML = '';

    const ta = document.createElement('textarea');
    ta.className = 'msg-edit-textarea';
    ta.value = userText;
    // Auto-size: start at 'auto' so scrollHeight is the natural content height.
    ta.style.height = 'auto';
    requestAnimationFrame(() => {
        ta.style.height = ta.scrollHeight + 'px';
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.focus();
    });
    ta.addEventListener('input', () => {
        ta.style.height = 'auto';
        ta.style.height = ta.scrollHeight + 'px';
    });
    ta.addEventListener('click', e => e.stopPropagation());
    bubble.appendChild(ta);

    const btnRow = document.createElement('div');
    btnRow.className = 'msg-edit-btns';
    const saveBtn   = document.createElement('button');
    saveBtn.className = 'agent-ckpt-btn';
    saveBtn.textContent = '↻ Re-run';
    saveBtn.title = 'Save edit and re-run from here';
    const cancelBtn = document.createElement('button');
    cancelBtn.className = 'agent-ckpt-btn';
    cancelBtn.textContent = 'Cancel';
    btnRow.append(saveBtn, cancelBtn);

    // The message's attachments: removable chips and two ways to add more (this device, the workspace). They are kept in lists of their own
    // and become the composer's attachments at Re-run, so Cancel changes nothing.
    const editImgs: any[] = [], editFiles: any[] = [];
    let reading = 0;
    const attBox = document.createElement('div');
    attBox.className = 'msg-edit-attachments';
    attBox.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-top:6px';
    attBox.addEventListener('click', e => e.stopPropagation());
    const attNote = document.createElement('span');
    attNote.style.cssText = 'color:var(--muted);font-size:11px';
    const renderAtt = () => {
        attBox.textContent = '';
        for (const img of editImgs) {
            const wrap = document.createElement('div'); wrap.className = 'img-thumb-wrap';
            const im = document.createElement('img'); im.className = 'img-thumb'; im.alt = img.name || 'attachment'; im.src = `data:${img.mimeType};base64,${img.base64}`;
            const x = document.createElement('button'); x.type = 'button'; x.className = 'img-remove-btn'; x.textContent = '×'; x.title = 'Remove from this message';
            x.onclick = () => { editImgs.splice(editImgs.indexOf(img), 1); renderAtt(); };
            wrap.append(im, x); attBox.appendChild(wrap);
        }
        for (const f of editFiles) {
            const chip = document.createElement('div'); chip.className = 'file-chip'; chip.title = f.name;
            const icon = document.createElement('span'); icon.className = 'file-chip-icon'; icon.textContent = _fileIcon?.(f.mimeType, f.name) ?? '📎';
            const nm = document.createElement('span'); nm.className = 'file-chip-name'; nm.textContent = f.name.length > 26 ? f.name.slice(0, 23) + '…' : f.name;
            const x = document.createElement('button'); x.type = 'button'; x.className = 'img-remove-btn'; x.textContent = '×'; x.title = 'Remove from this message';
            x.onclick = () => { editFiles.splice(editFiles.indexOf(f), 1); renderAtt(); };
            chip.append(icon, nm, x); attBox.appendChild(chip);
        }
        const addBtn = document.createElement('button'); addBtn.type = 'button'; addBtn.className = 'agent-ckpt-btn'; addBtn.textContent = '📎 Add files';
        addBtn.title = 'Attach files from this device to the message';
        const wsBtn = document.createElement('button'); wsBtn.type = 'button'; wsBtn.className = 'agent-ckpt-btn'; wsBtn.textContent = 'Select from workspace';
        wsBtn.title = 'Attach files that are already in the workspace';
        const input = document.createElement('input'); input.type = 'file'; input.multiple = true; input.style.display = 'none';
        addBtn.onclick = () => input.click();
        const collect = async (work: () => Promise<unknown>) => {
            reading++; attNote.textContent = 'Reading…';
            const sink = { images: [] as any[], files: [] as any[] };
            try { await readAttachmentsInto(sink, work); if (attNote.textContent === 'Reading…') attNote.textContent = ''; }   // not the note of an unavailable checkpoint file
            catch (e: any) { attNote.textContent = `Could not attach: ${e?.message || e}`; }
            finally { reading--; }
            editImgs.push(...sink.images); editFiles.push(...sink.files);
            if (bubble.isConnected) renderAtt();
        };
        input.onchange = () => { const fl = [...(input.files || [])]; input.value = ''; void collect(() => Promise.all(fl.map(f => addFileAttachment(f)))); };
        wsBtn.onclick = async () => {
            const paths: string[] = await (window as any).pickWorkspaceFiles?.('Attach files to the message') ?? [];
            if (paths.length) void collect(() => Promise.all(paths.map(pth => addWorkspaceAttachment(pth))));
        };
        attBox.append(addBtn, wsBtn, input, attNote);
    };
    renderAtt();
    const attReady = (async () => {
        try {
            const { images = [], files = [], unavailable } = await _checkpointAttachments(ckptId, JSON.parse(raw));
            editImgs.push(...images); editFiles.push(...files);
            if (unavailable) attNote.textContent = 'The files attached to this message could not be loaded; re-running sends it without them.';
        } catch (e: any) { console.warn('[checkpoint] the attachments of the message could not be read:', e?.message ?? e); }
        if (bubble.isConnected) renderAtt();
    })();
    bubble.appendChild(attBox);
    bubble.appendChild(btnRow);

    let cancelled = false;   // Cancel while Re-run waits for the checkpoint's files: the save must not resume (Codex review of 58ad8b9)
    cancelBtn.onclick = (e) => {
        e.stopPropagation(); cancelled = true;
        bubble.style.minHeight = ''; // allow natural resize again
        bubble.innerHTML = origHtml;
    };

    const doSave = async () => {
        const newText = ta.value.trim();
        if (!newText) { ta.focus(); return; }
        if (aiBusy()) return;   // an AI task started while the editor was open
        if (reading > 0) { attNote.textContent = 'A file is still being attached. Re-run again when it has finished.'; return; }
        await attReady;
        if (cancelled || aiBusy()) return;
        if (reading > 0) { attNote.textContent = 'A file is still being attached. Re-run again when it has finished.'; return; }   // one added while the checkpoint's files loaded
        // Update checkpoint with edited text
        try {
            const d = JSON.parse(localStorage.getItem(ckptKey(ckptId)) || '{}');
            d.userText = newText;
            localStorage.setItem(ckptKey(ckptId), JSON.stringify(d));
        } catch (e: any) { console.warn('[checkpoint] the edited text could not be saved to the checkpoint:', e?.message ?? e); }
        if (!await applyCheckpoint(ckptId)) return;
        _pruneFromUserMsg(msgEl);
        saveHistory();
        updateTokenLabel();
        setInputState(true);
        // The attachments the editor now holds: the message's own, less the ones removed, plus the ones added
        try {
            clearImageAttachments();
            for (const img of editImgs) addImageAttachment(img.mimeType, img.base64, { name: img.name, workspacePath: img.workspacePath });
            await _restoreCheckpointFiles(editFiles);
        } catch (e: any) { console.warn('[checkpoint] the attachments could not be put back:', e?.message ?? e); }
        const inp = document.getElementById('agent-input') as HTMLTextAreaElement | null;
        if (inp) { _setInputText(inp, newText); autoResizeTextarea(inp); }
        agentSend();
    };

    saveBtn.onclick = (e) => { e.stopPropagation(); doSave(); };
    ta.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) { e.preventDefault(); doSave(); }   // Enter that confirms an IME composition is not a save
        if (e.key === 'Escape') { e.preventDefault(); cancelBtn.click(); }
    });
}

// ── Input state ────────────────────────────────────────────────────────────

function setInputState(enabled: boolean): void {
    const btn      = document.getElementById('agent-action-btn') as HTMLElement | null;
    const breakBtn = document.getElementById('agent-break-btn');
    if (btn) {
        btn.innerHTML = enabled
            ? `<svg xmlns="http://www.w3.org/2000/svg" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5m0 0L5 12m7-7l7 7"/></svg>`
            : `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2"/></svg>`;
        btn.title     = enabled ? 'Send (Enter)' : 'Stop now';
        btn.setAttribute('aria-label', enabled ? 'Send message' : 'Stop now');
        btn.className = enabled ? 'send-btn send-btn-go' : 'send-btn send-btn-stop';
        btn.style.display = ''; // always show (stop always shown; send always shown for discoverability)
    }
    if (breakBtn) breakBtn.style.display = enabled ? 'none' : '';
    if (enabled) addVoiceButtons?.();
}

function _updateSendBtnVisibility(): void {
    const btn   = document.getElementById('agent-action-btn') as HTMLElement | null;
    const input = document.getElementById('agent-input') as HTMLElement | null;
    if (!btn || !btn.classList.contains('send-btn-go')) return;

    const hasModel = getActiveMainModelList().length > 0;

    // Always visible — hiding on empty input confused users into thinking send was broken.
    (btn as HTMLButtonElement).disabled = !hasModel;
    btn.title = hasModel ? 'Send' : 'No model configured — add one in Settings → Models';
    btn.style.opacity = hasModel ? '' : '0.35';

    if (input) {
        (input as HTMLElement).dataset.placeholder = hasModel
            ? 'Message…'
            : 'No model configured — open Settings → Models';
    }
}

// ── Input auto-resize (works for both textarea and contenteditable div) ────

function autoResizeTextarea(el: HTMLTextAreaElement): void {
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 200) + 'px';
}

window._readInputText  = _readInputText;
window._setInputText   = _setInputText;

// ── Message queue ──────────────────────────────────────────────────────────────

// Re-render the WebUI queue panel whenever the queue changes, and auto-interrupt
// the current turn if the head of the queue is promoted to 'steering'.
// A queued message belongs to the chat it was written in (a legacy unowned one to any): another chat's head neither runs nor steers here (codex R114, D027).
const _queuedHere = (m?: { chatId?: string | null } | null): boolean => !m?.chatId || !activeChatId || m.chatId === activeChatId;
MsgQueue.subscribe(() => {
    _renderQueuePanel();
    const head = MsgQueue.peekWhere(_queuedHere);
    if (agentStreaming && head?.mode === 'steering') {
        setSoftStopPending(true);
        activeAbortController?.abort();
    }
});

/** Rebuild the #msg-queue-panel DOM from current queue state (WebUI only). */
function _renderQueuePanel(): void {
    const panel = document.getElementById('msg-queue-panel');
    if (!panel) return;
    const items = MsgQueue.getAll();
    if (!items.length) { panel.style.display = 'none'; panel.innerHTML = ''; return; }
    panel.style.display = 'flex';
    panel.innerHTML = '';
    items.forEach((item, i) => {
        const row = document.createElement('div');
        row.className = `mq-item mq-${item.mode}`;

        // Mode badge — click to toggle steering ↔ queued
        const badge = document.createElement('button');
        badge.className = 'mq-badge';
        badge.title = item.mode === 'steering'
            ? 'Interrupts current turn — click to queue instead'
            : 'Waits for current turn — click to interrupt instead';
        badge.textContent = item.mode === 'steering' ? '⚡ Steer' : '⏎ Queue';
        badge.onclick = () => MsgQueue.setMode(item.id, item.mode === 'steering' ? 'queued' : 'steering');

        const txt = document.createElement('span');
        txt.className = 'mq-text';
        txt.textContent = item.text.length > 80 ? item.text.slice(0, 77) + '…' : item.text;

        const actions = document.createElement('span');
        actions.className = 'mq-actions';

        if (i > 0) {
            const up = document.createElement('button');
            up.className = 'mq-btn'; up.title = 'Move up'; up.textContent = '↑';
            up.onclick = () => MsgQueue.move(item.id, -1);
            actions.appendChild(up);
        }
        if (i < items.length - 1) {
            const dn = document.createElement('button');
            dn.className = 'mq-btn'; dn.title = 'Move down'; dn.textContent = '↓';
            dn.onclick = () => MsgQueue.move(item.id, 1);
            actions.appendChild(dn);
        }
        const del = document.createElement('button');
        del.className = 'mq-btn mq-cancel'; del.title = 'Cancel'; del.textContent = '✕';
        del.onclick = () => MsgQueue.cancel(item.id);
        actions.appendChild(del);

        row.appendChild(badge);
        row.appendChild(txt);
        row.appendChild(actions);
        panel.appendChild(row);
    });
}

let _leasePing = false;   // a dequeue is waiting for another tab's lease holder to answer
/** Dequeue and send the next pending message, or interrupt if steering. */
async function _processQueue(): Promise<void> {
    if (agentStreaming) {
        // Already handled by the MsgQueue subscriber (auto-interrupt on steering head).
        return;
    }
    // A dequeued message is being prepared: the next one waits for that turn to finish, as for a streaming one (codex 354).
    if (preparing()) return;
    if ((window as any).__fgTabOutdated) return;   // as in agentSend: the turn could not be saved; the message stays in the queue panel
    // A background job (Autopilot, /goal, init) owns the chat between its turns: a queued message is not its turn. It waits; the job processes the queue when it lets go (codex R112).
    if (aiJob || _leasePing) return;
    // A message belongs to the chat it was written in; with another chat open it stays parked instead of becoming a request there (codex R114), and it does not hold back this chat's messages behind it (codex M11).
    let head = MsgQueue.peekWhere(_queuedHere);
    // /loop: nothing is waiting for this chat, so the loop's prompt goes in as the next message (what the person queued meanwhile has run first).
    if (!head) { const t = nextLoopPrompt(activeChatId as string | null); if (t) { _loopMsgId = MsgQueue.enqueue(t, 'queued', activeChatId).id; head = MsgQueue.peekWhere(_queuedHere); } }
    if (!head) return;
    // The same cross-tab rule as a direct Send: a turn in a chat another tab is running would overwrite its history. The message stays queued and is tried again (codex R113).
    const leaseChat = activeChatId as string | null;
    // Only one attempt waits on the ping: a second one would resume with the head already taken and release the lease of the turn the first started.
    let leased = acquireChatLease(leaseChat);
    if (!leased) { _leasePing = true; try { leased = !(await chatLeaseHolderAlive(leaseChat)) && acquireChatLease(leaseChat); } finally { _leasePing = false; } }
    if (!leased) { setTimeout(() => _processQueue(), 3000); return; }
    // The ping above waits: the chat may have changed or the head been cancelled meanwhile. The lease is of the chat the head was read for.
    if (activeChatId !== leaseChat || MsgQueue.peekWhere(_queuedHere) !== head) { releaseChatLease(leaseChat); setTimeout(() => _processQueue(), 0); return; }
    const msg = MsgQueue.take(head.id);
    if (!msg) { releaseChatLease(leaseChat); return; }
    // A steer-interrupt sets softStopPending=true to abort the current turn; clear it so the
    // dequeued message actually runs instead of hitting the loop-entry guard in runTurn.
    setSoftStopPending(false);
    // Show a user-message bubble now that the queued message is actually being sent
    // (agentSend only enqueues the text; no bubble is appended at submit time).
    // Guard on getMessagesEl() returning a real element — it is null in TUI (JSDOM) and
    // appendMessage would throw trying to call .appendChild on null.
    const _qMsgsEl = getMessagesEl();
    if (_qMsgsEl) {
        const _bubble = appendMessage('user', renderMarkdown(msg.text));
        // Add ✎ edit button (same pattern as agentSend above).
        const _qEditBubble = _bubble.querySelector('.agent-msg-bubble') as HTMLElement | null;
        if (_qEditBubble) {
            const _qEditBtn = document.createElement('button');
            _qEditBtn.className = 'user-msg-edit-btn';
            _qEditBtn.dataset.action = 'edit-user-message';
            _qEditBtn.title = 'Edit message';
            _qEditBtn.textContent = '✎';
            _qEditBtn.addEventListener('click', (e: MouseEvent) => {
                e.stopPropagation();
                _startEditUserMsg?.(_bubble);
            });
            _qEditBubble.appendChild(_qEditBtn);
        }
    }
    // TUI side-effect: add the user message to the event log when it actually fires.
    // It may be asynchronous (the TUI copies the workspace for /rewind first): the chat stays claimed meanwhile, so a message sent
    // in that gap queues behind this one instead of starting a second turn.
    const _dq = window._onQueueDequeue?.(msg);
    if (_dq && typeof (_dq as Promise<void>).then === 'function') {
        const _dqPrep = beginPreparation('turn', { chat: activeChatId as string | null });
        try { await _dq; } finally { endPreparation(_dqPrep); }
        if (_dqPrep && !_dqPrep.lease.valid()) { releaseChatLease(leaseChat); setTimeout(() => _processQueue(), 0); return; }   // Stop or a new chat meanwhile: the messages still queued go on, as after a cancelled preparation
    }
    try {
        const r = await runAgentTurn(msg.text, null);
        // A loop whose turn failed or is waiting for the person would only repeat the failure: it ends here (a stopped turn was ended by Stop, which ends the loop itself).
        if (msg.id === _loopMsgId && (r?.finishSignal === 'error' || r?.finishSignal === 'blocked')) stopLoop(`stopped: the run ended ${r.finishSignal === 'error' ? 'with an error' : 'waiting for you'}`);
    } catch {
        // runAgentTurn catches and finalizes its own errors; nothing to surface here.
        if (msg.id === _loopMsgId) stopLoop('stopped: the run failed');
    } finally { releaseChatLease(leaseChat); }
}

// Task-intent detection (_isCompletionRequest) moved to turn-context.js, which owns
// per-turn trigger evaluation for both the interactive and headless entry points.

// ── Per-turn helpers ────────────────────────────────────────────────────────

// Reset per-turn bookkeeping. history is the conversation array for this session
// (the chat's history for the default session, the session's own for isolated ones).
function _resetPerTurnState(history: readonly any[]): void {
    syncGuidanceMemory(activeChatId, history.length, history);
    setFailureCounts({});
    setToolCallHistory([]);
}

// Shared teardown: clears placeholder/abort state, re-enables input.
// Pass the session object so its abortController field is also cleared.
// Pass `ctrl` (the turn's own controller) when the turn may be unwinding after Stop: the next message can start a turn at once, with its own
// placeholder and controller, and the old turn's teardown must not wipe those (its Stop button and abort would stop working).
export function _tearDownTurn(session?: AgentSession, ctrl?: AbortController): void {
    if (ctrl && activeAbortController && activeAbortController !== ctrl) {
        if (session && session.abortController === ctrl) session.abortController = null;
        return;   // a newer turn owns the placeholder, the controller and the streaming and input state
    }
    setActivePlaceholder(null);
    if (session) session.abortController = null;
    setActiveAbortController(null);
    setAgentStreaming(false);
    setInputState(true);
}

// Unified error handler for the turn catch block.
// Finalizes the placeholder, logs, and returns the display string.
function _handleTurnError(err: any, placeholder: RenderAdapter, logTag: string): string {
    if (err?.name === 'AbortError') {
        placeholder.finalize('*(stopped)*');
        return '*(stopped)*';
    }
    const msg = `**Error:** ${err?.message ?? String(err)}`;   // a thrown string or null has no message
    console.error(`[${logTag}]`, err);
    placeholder.finalize(msg);
    return msg;
}

// Strip terminal escape sequences.
const _doStripTerminal = (text: string) => _stripTerminal(text);
// What the interactive view shows when a turn ends with no text at all. An empty bubble reads as a
// broken page; the history (and headless callers) still get the empty string.
const _EMPTY_REPLY_NOTE = '*(The model returned an empty reply. Try sending again, or switch model.)*';
const _uiFinalText = (text: string) => { const t = _doStripTerminal(text); return t && t.trim() ? t : _EMPTY_REPLY_NOTE; };

// Fire-and-forget suggestion refresh. tag is used in the warning label.
function _fireSuggestion(tag: string): void {
    generateAndShowSuggestion().catch((e: any) => console.warn(`[suggest] ${tag}:`, e));
}

// ── Media routing helper ──────────────────────────────────────────────────

type _MediaRouting = {
    provider: string;
    mediaGeminiModel: string | null;
    mediaOAIEndpoint: { provider: string; model: string; url?: string; key?: string; proxy?: boolean } | null;
};

/**
 * Determine which provider/model should handle this turn based on attachment types.
 * Returns the (possibly overridden) provider, a Gemini model string if Google was
 * selected, or a custom-endpoint descriptor if an OAI-compat model was selected.
 */
function _resolveMediaRouting(
    defaultProvider: string,
    sendImages: any[],
    sendFiles: any[],
): _MediaRouting {
    let provider = defaultProvider;
    let mediaGeminiModel: string | null = null;
    let mediaOAIEndpoint: { provider: string; model: string; url?: string; key?: string; proxy?: boolean } | null = null;
    const _needed = new Set<string>();
    if (sendImages.length) _needed.add('image');
    sendFiles.filter((f: any) => f.contentType === 'binary').forEach((f: any) => {
        if (f.mimeType.startsWith('audio/'))  _needed.add('audio');
        if (f.mimeType.startsWith('video/'))  _needed.add('video');
        if (f.mimeType === 'application/pdf') _needed.add('pdf');
    });
    if (_needed.size && typeof getMediaCapableSpec === 'function') {
        const capSpec = getMediaCapableSpec([..._needed]);
        if (capSpec) {
            const bar = capSpec.indexOf('|');
            const capProvider = capSpec.slice(0, bar);
            const capModel    = capSpec.slice(bar + 1);
            provider = capProvider;
            if (capProvider === 'google') mediaGeminiModel = capModel;
            else mediaOAIEndpoint = specToEndpoint(capSpec);
        } else {
            // No capable model found — show a warning chip in the strip
            const _uncovered = [..._needed].filter(t => t !== 'pdf' && t !== 'file');
            if (_uncovered.length) {
                const strip = document.getElementById('img-strip');
                if (strip) {
                    const warn = document.createElement('div');
                    warn.className = 'file-chip media-warn-chip';
                    warn.title = `Add a ${_uncovered.join('/')} capable model to your model list (e.g. Gemini) or set one in Settings → Multimedia → Media Model Routing`;
                    warn.textContent = `⚠ No ${_uncovered.join('/')} model — add a Gemini model`;
                    strip.appendChild(warn);
                    strip.style.display = 'flex';
                }
            }
        }
    }
    return { provider, mediaGeminiModel, mediaOAIEndpoint };
}

/**
 * Build and append the user turn's message to the chat's history.
 * Selects a multimodal content array when the active model supports audio/video/image,
 * or falls back to a plain text message annotating unsupported attachments.
 */
function _pushHistoryMessage(
    provider: string,
    mediaGeminiModel: string | null,
    mediaOAIEndpoint: _MediaRouting['mediaOAIEndpoint'],
    sendImages: any[],
    binaryFiles: any[],
    historyText: string,
): void {
    const _audioFiles = binaryFiles.filter((f: any) => f.mimeType.startsWith('audio/'));
    const _videoFiles = binaryFiles.filter((f: any) => f.mimeType.startsWith('video/'));
    const _otherBin   = binaryFiles.filter((f: any) => !f.mimeType.startsWith('audio/') && !f.mimeType.startsWith('video/'));

    // Resolve which media types are supported by the active model for this turn.
    let _supportsAudio = false, _supportsVideo = false;
    if (provider === 'google') {
        const _activeGeminiModel = mediaGeminiModel || getGeminiModel();
        const _googleEntry = getAllModels().find((m: any) => m.provider === 'google' && m.model === _activeGeminiModel);
        const _googleMedia = _googleEntry?.media || ['text'];
        _supportsAudio = _googleMedia.includes('audio');
        _supportsVideo = _googleMedia.includes('video');
    } else {
        // Only use input_audio / video_url content types for providers that implement
        // the OpenAI multimodal content-type spec. NVIDIA NIM and Groq use
        // different API surfaces and silently drop unknown content types.
        const _OAI_MEDIA_PROVIDERS = new Set(['openrouter', 'custom', 'vllm', 'openai']);   // vllm: selected as capable, so its audio/video parts must be sent (codex R46-001)
        const _oaiSpec = mediaOAIEndpoint
            ? `${mediaOAIEndpoint.provider}|${mediaOAIEndpoint.model}`
            : (getActiveMainModelList()[0] || '');
        const _oaiEntry = getAllModels().find((m: any) => `${m.provider}|${m.model}` === _oaiSpec);
        const _oaiMedia = _oaiEntry?.media || ['text'];
        const _oaiProvider = (mediaOAIEndpoint ?? {}).provider || provider;
        _supportsAudio = _oaiMedia.includes('audio') && _OAI_MEDIA_PROVIDERS.has(_oaiProvider);
        _supportsVideo = _oaiMedia.includes('video') && _OAI_MEDIA_PROVIDERS.has(_oaiProvider);
    }

    // Audio / video: native parts when the model takes them; either way the note names the workspace copy.
    const _mediaNote = (Kind: string, kind: string, f: any, native: boolean) => {
        const where = f.workspacePath ? `; original available at ${f.workspacePath}` : '';
        return native
            ? `[Attached ${kind}: ${f.name}, ${_fmtSz(f.size)}${where}]`
            : `[${Kind} attached: ${f.name}, ${_fmtSz(f.size)} — ${kind} not supported by ${_modelLabel}${where}]`;
    };
    const _modelLabel = provider === 'google' ? (mediaGeminiModel || getGeminiModel()) : provider;
    const _binaryNote = [
        ...sendImages.filter((img: any) => img.workspacePath).map((img: any) =>
            `[Attached image: ${img.name || 'image'}, ${_fmtSz(Math.floor(img.base64.length * 3 / 4))}; original available at ${img.workspacePath}]`),
        ..._otherBin.map((f: any) => {
            const sz = _fmtSz(f.size);
            if (f.workspacePath) return `[Attached file: ${f.name}, ${sz}; original available at ${f.workspacePath}]`;
            if (f.mimeType === 'application/pdf') return `[PDF attached: ${f.name}, ${sz}]`;
            return `[Binary file attached: ${f.name}, ${f.mimeType}, ${sz}]`;
        }),
        ..._audioFiles.map((f: any) => _mediaNote('Audio', 'audio', f, _supportsAudio)),
        ..._videoFiles.map((f: any) => _mediaNote('Video', 'video', f, _supportsVideo)),
    ].join('\n');

    const msgText = [_binaryNote, historyText].filter(Boolean).join('\n\n');
    const _hasNativeMedia = sendImages.length
        || (_supportsAudio && _audioFiles.length)
        || (_supportsVideo && _videoFiles.length);

    if (_hasNativeMedia) {
        const content: any[] = [];
        sendImages.forEach((img: any) => content.push({
            type: 'image_url', image_url: { url: `data:${img.mimeType};base64,${img.base64}` }
        }));
        if (_supportsAudio) _audioFiles.forEach((f: any) => content.push({
            type: 'input_audio', input_audio: { data: f.content, format: _audioFmt(f.mimeType) }
        }));
        if (_supportsVideo) _videoFiles.forEach((f: any) => content.push({
            type: 'video_url', video_url: { url: `data:${f.mimeType};base64,${f.content}` }
        }));
        content.push({ type: 'text', text: msgText || 'Describe the attached content.' });
        appendChatMessage({ role: 'user', content });
    } else {
        appendChatMessage({ role: 'user', content: msgText || historyText });
    }
}

// ── Main send / abort / clear ──────────────────────────────────────────────

let _leaseIds = new Set<string>();   // chats whose turn lease the newest send holds (chat-lease.ts); each send releases only its own set, see the finally of the send (L1)
// A send waiting for its attachments, and a dequeued message being prepared (workspace scan, intent check, prelude), are the one
// preparation slot of turn-owner.ts: Escape cancels it, New chat and Send see the chat as busy, leaving the chat abandons it.
/** A dequeued turn (not this send) is being prepared: new text queues behind it like behind a streaming turn. */
const _turnPreparing = (): boolean => currentPreparation()?.kind === 'turn';
function cancelSendPreparation(): boolean { return cancelPreparation(); }
// The response placeholder (the working indicator) made right after the user's message is shown, until the turn adopts it.
let _earlyPlaceholder: RenderAdapter | null = null;
/** The text just taken out of the composer, until the message is in the history: an error before that puts it back (the box was emptied before the long awaits). */
let _unsentText: string | null = null;
// Text attachments are capped at 50,000 characters each, but there was no cap on all of them together: 12 files made one 601,080-character
// message (codex R155). Together they get at most 40% of the model's context (about 4 characters a token; never less than one whole file).
// A file past the budget is not inlined: the model is told where its workspace copy is, or, with no copy, gets what still fits.
export function attachmentBudgetChars(contextTokens: number): number {
    return Math.max(50_100, Math.floor(contextTokens * 4 * 0.4));
}
export function attachmentTextBlocks(files: { name: string; content: string; workspacePath?: string }[], budget: number): string {
    let left = budget;
    return files.map(f => {
        const lang = (_LANG_MAP as Record<string, string>)[f.name.split('.').pop()?.toLowerCase() || ''] || '';
        const where = f.workspacePath ? `\nOriginal file: ${f.workspacePath}` : '';
        let content = f.content;
        if (content.length > left) {
            if (f.workspacePath || left < 2000) {
                return `<file name="${escapeHtml(f.name)}">${where}\n[Not included here: the attachments together are larger than this model's context allows${f.workspacePath ? '. Read the original file with the file tools' : ''}.]\n</file>`;
            }
            const cut = content.charCodeAt(left - 1) >= 0xd800 && content.charCodeAt(left - 1) <= 0xdbff ? left - 1 : left;   // not between a surrogate pair
            content = content.slice(0, cut) + `\n…[cut: the attachments together are larger than this model's context allows]`;
        }
        left -= content.length;
        return `<file name="${escapeHtml(f.name)}">${where}\n\`\`\`${lang}\n${content}\n\`\`\`\n</file>`;
    }).join('\n\n');
}

async function agentSend(container: HTMLElement | null = null): Promise<void> {
    // A newer build upgraded the session database in another tab: this tab cannot save, so a turn here would be lost on reload (idb-session-adapter.ts, exploration G02).
    if ((window as any).__fgTabOutdated) { appendMessage('model', '<em>FreeGent was updated in another tab, so this tab can no longer save. Reload it to continue; your message is still in the box.</em>', container); return; }
    // Busy turns still accept queued text. Only preparation (file reads, intent,
    // workspace context) is serialized so a double tap cannot start two turns.
    if (agentStreaming || _turnPreparing()) return _agentSendReady(container);
    if (aiJob || preparing()) return;
    // The send owns the composer from this click on, including any wait for the chat's history: a second click, Escape and
    // navigation all act on this one preparation (codex 319-322, 329). It used to be created only after that wait, so each click
    // waiting on a loading chat crossed the guard and started a turn of its own.
    const _myLeases = (_leaseIds = new Set<string>());   // a stopped send still unwinding must not release the lease of the send that replaced it
    _sendsActive++;   // an interactive turn counts as in flight until its send has fully unwound (turnsInFlight / stopTurnAndWait)
    const loadSeq = (window as any).chatLoadSeq?.() ?? 0;
    // Valid while the reader stays in this chat and no other chat load has begun since the click (leaving and coming back
    // makes the chat id equal again but the composer is a different one by then).
    const prep = beginPreparation('send', { chat: activeChatId as string | null, check: () => ((window as any).chatLoadSeq?.() ?? 0) === loadSeq });
    if (!prep) { _sendsActive--; return; }
    try {
        // History still loading: the Send waits for it (the text stays in the box meanwhile) and goes out with the chat's context.
        if ((window as any).isChatLoading?.()) {
            // A load that never finishes (a storage read that hangs) must not leave Send waiting silently for ever.
            const ready = await Promise.race([(window as any).whenChatReady?.().then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), 10_000)),
                new Promise<boolean>(r => { prep.wake = () => r(true); })]);
            if (!prep.lease.valid()) return;      // Escape, another chat, or a navigation round trip: nothing was taken from the composer
            if (!ready) { appendMessage('model', '<em>This chat is still loading, so your message was not sent. It is still in the box; try again in a moment.</em>', container); return; }
        }
        (window as any).reopenApprovals?.();   // a Stop or New Chat before this turn refused the old batch's asks; this turn may ask again
        let attachmentsSettled = true;
        if (typeof waitForAttachments === 'function')
            attachmentsSettled = (await Promise.race([waitForAttachments(), new Promise<boolean>(r => { prep.wake = () => r(true); })])) !== false;
        // Nothing was taken from the composer yet: a cancelled or abandoned send leaves the text and the files where they are.
        if (!prep.lease.valid()) return;
        // A file that is still being read at the deadline is not "no file": sending without it and clearing the composer threw the read away unreported.
        if (!attachmentsSettled) {
            appendMessage('model', '<em>A file you attached is still being read, so the message was not sent. Your text and the file stay in the box; send again when the file has finished loading.</em>', container);
            return;
        }
        // One tab at a time runs a turn in a chat (chat-lease.ts): the tab that finished last used to overwrite the other's messages.
        // A record left by a page that is gone (reload, crash) is not "another tab": ask the holder, and take over when nobody answers.
        if (!acquireChatLease(activeChatId) && (await chatLeaseHolderAlive(activeChatId as string) || !acquireChatLease(activeChatId))) {
            appendMessage('model', '<em>This chat is running a turn in another browser tab. Wait for it to finish, or start a new chat. Your message is still in the box.</em>', container);
            return;
        }
        _leaseIds.add(activeChatId as string);
        await _agentSendReady(container);
    } catch (error: any) {
        console.error('[send]', error);
        // Preparation failed after the working indicator was shown: take it away with the turn.
        if (_earlyPlaceholder) { try { (_earlyPlaceholder as any).div?.remove(); } catch {} _earlyPlaceholder = null; }
        if (agentStreaming) _tearDownTurn();
        appendMessage('model', `<em>Message was not sent: ${escapeHtml(error.message || String(error))}</em>`, container);
        // The composer was emptied before the long awaits: put the text back, unless something was typed meanwhile.
        if (_unsentText) { const box = document.getElementById('agent-input') as HTMLTextAreaElement | null; if (box && !(box.textContent || '').trim()) { box.textContent = _unsentText; try { autoResizeTextarea(box); } catch {} } }
        _unsentText = null;
    } finally {
        for (const id of _myLeases) if (_leaseIds === _myLeases || !_leaseIds.has(id)) releaseChatLease(id);   // a chat the newer send also holds stays held
        _myLeases.clear();
        endPreparation(prep);
        _sendsActive--;
    }
}
/** The active chat is no longer in the shared chat list: it was deleted in another tab. Carry the message (text and files) to a
 *  new chat instead of answering under an id that is not listed, where the reply vanished on reload. The old id is not brought back. */
function _moveToNewChatIfDeletedElsewhere(container: HTMLElement | null): void {
    if (!activeChatId || typeof getChatList !== 'function') return;
    const here = activeChatId;
    if (getChatList().some((c: any) => c.id === here)) return;
    const hadMessages = chatHistoryLength() > 0;
    const inp = document.getElementById('agent-input');
    const html = inp?.innerHTML ?? '';
    const att = typeof getPendingAttachments === 'function' ? getPendingAttachments() : { images: [], files: [] };
    createNewChat();
    try { localStorage.removeItem(chatKey.draft(here)); } catch {}
    if (inp) inp.innerHTML = html;
    for (const i of att.images) addImageAttachment?.(i.mimeType, i.base64, { name: i.name, workspacePath: i.workspacePath });
    for (const f of att.files) restoreFileAttachment?.(f);
    currentPreparation()?.lease.rebind(activeChatId);   // the send follows its message: this is not the reader switching chats
    if (acquireChatLease(activeChatId)) _leaseIds.add(activeChatId as string);
    if (hadMessages) appendMessage('model', '<em>The chat you were writing in was deleted in another browser tab. Your message goes to a new chat.</em>', container);
}

/** A message that starts with "/": a command that ends this send (model-update, loop, goal, compact), or a skill that names this turn's skill and may rewrite the text. */
async function _runSlashCommand(rawText: string, text: string, input: HTMLTextAreaElement, _prep: ReturnType<typeof currentPreparation>, container: HTMLElement | null): Promise<{ handled: boolean; text: string; slashSkill: string | null }> {
    let _slashSkill: string | null = null;
    if (rawText.startsWith('/')) {
        const spaceIdx = rawText.indexOf(' ');
        const cmd = (spaceIdx === -1 ? rawText.slice(1) : rawText.slice(1, spaceIdx)).toLowerCase();
        if (cmd === 'model-update') {
            input.innerHTML = '';
            autoResizeTextarea(input);
            showModelUpdateModal?.();
            return { handled: true, text, slashSkill: null };
        } else if (cmd === 'loop') {
            input.innerHTML = '';
            autoResizeTextarea(input);
            window.clearInputDraft?.();
            endPreparation(_prep);
            runLoopCommand(spaceIdx === -1 ? '' : rawText.slice(spaceIdx + 1));
            return { handled: true, text, slashSkill: null };
        } else if (cmd === 'goal') {
            input.innerHTML = '';
            autoResizeTextarea(input);
            window.clearInputDraft?.();
            endPreparation(_prep);   // this send is over; the goal takes the chat once it has unwound
            const goalArg = spaceIdx === -1 ? '' : rawText.slice(spaceIdx + 1);
            setTimeout(() => { void runGoalCommand(goalArg); }, 0);
            return { handled: true, text, slashSkill: null };
        } else if (skillsRegistry.has(cmd)) {
            _slashSkill = cmd;
            text = spaceIdx === -1 ? `Invoke the /${cmd} skill.` : rawText.slice(spaceIdx + 1).trim();
        } else if (cmd === 'compact') {
            input.innerHTML = '';
            autoResizeTextarea(input);
            endPreparation(_prep);
            setAgentStreaming(true);
            setInputState(false);
            const _ph: RenderAdapter = workflowMode ? NULL_RENDER_ADAPTER : createResponsePlaceholder(container);
            setActivePlaceholder(_ph);
            setActiveAbortController(new AbortController());
            const ph = activePlaceholder;
            const _compactCtl = activeAbortController;
            try {
                const _compacted = await compactHistory(ph);
                // Stop during the summary leaves the history as it was: say so (codex R65). The stopped call's snapshot is not put back: a new turn may have added to the history since.
                if (!_compactCtl?.signal?.aborted) setChatHistory(_compacted);
                ph.finalize(_compactCtl?.signal?.aborted ? 'Compaction stopped.' : 'Compacted.');
            } catch (e: any) {
                ph.finalize(`**Compaction error:** ${e.message}`);
                console.error('[compact]', e);
            } finally {
                if (activeAbortController === _compactCtl) saveHistory();
                _tearDownTurn(undefined, _compactCtl);
            }
            _focusComposer(input);
            return { handled: true, text, slashSkill: null };
        }
    }
    return { handled: false, text, slashSkill: _slashSkill };
}

async function _agentSendReady(container: HTMLElement | null = null): Promise<void> {
    // Another tab may have saved this chat since this one loaded it: take its messages first.
    const _prep = currentPreparation();
    const _preparedFor = _prep?.lease.chat;
    if (!agentStreaming && !_turnPreparing()) { try { await reloadChatIfChangedElsewhere(); } catch {} }
    if (_prep && _preparedFor !== undefined && (!_prep.lease.valid() || activeChatId !== _preparedFor)) return;   // cancelled, or the reader moved to another chat meanwhile
    // The database may have been upgraded by another tab while this send waited (a chat, an attachment, a history refresh): the first check at the top is too early (review of e6d15e1).
    if ((window as any).__fgTabOutdated) { appendMessage('model', '<em>FreeGent was updated in another tab, so this tab can no longer save. Reload it to continue; your message is still in the box.</em>', container); return; }
    if (!agentStreaming && !_turnPreparing()) _moveToNewChatIfDeletedElsewhere(container);
    if (agentStreaming || _turnPreparing()) {
        // The text-only queue cannot carry media. Preserve the complete submission
        // in the composer rather than queuing just its text and dropping its files.
        if (typeof hasPendingAttachments === 'function' && hasPendingAttachments()) {
            warnAttachmentSendBusy(); return;
        }
        // Agent busy — read text and enqueue as a pending message instead of sending now.
        const _qInput = document.getElementById('agent-input') as HTMLElement | null;
        const _qText  = _readInputText(_qInput);
        if (_qText && /^\/loop(\s|$)/i.test(_qText)) {   // a loop command is not a message: a reset in particular must act now
            if (_qInput) { _qInput.innerHTML = ''; autoResizeTextarea(_qInput as any); }
            runLoopCommand(_qText.replace(/^\/loop/i, ''));
            return;
        }
        if (_qText && /^\/goal(\s|$)/i.test(_qText)) {   // nor is a goal command: queued, it reached the model as text and no goal started
            if (_qInput) { _qInput.innerHTML = ''; autoResizeTextarea(_qInput as any); }
            void runGoalCommand(_qText.replace(/^\/goal/i, '').trim());
            return;
        }
        if (_qText) {
            MsgQueue.enqueue(_qText, 'queued', activeChatId);
            if (_qInput) { _qInput.innerHTML = ''; autoResizeTextarea(_qInput as any); }
        }
        return;
    }
    setSoftStopPending(false);
    _resetModelWarmup?.();
    clearSuggestion?.();

    let provider: string = getProvider();

    // Snapshot pending attachments early — used by media routing, early-return guard, and send.
    const { images: sendImages, files: sendFiles } = getPendingAttachments();

    // ── Media-capability routing ───────────────────────────────────────────
    // Check pending attachments before the key guard so we validate the right provider.
    const _routing = _resolveMediaRouting(provider, sendImages, sendFiles);
    provider = _routing.provider;
    let _mediaGeminiModel = _routing.mediaGeminiModel;
    let _mediaOAIEndpoint = _routing.mediaOAIEndpoint;

    // Settings → Privacy can rule out every model in the list: say so instead of silently opening Settings.
    if (!getActiveMainModelList().length && getMainModelList().some(specBlockedByPrivacy)) {
        throw new Error(getPrivacyLevel() === 'local'
            ? 'Settings → Privacy is set to Local, which allows only models on this machine or your local network, and none is in your priority list. Add one under Settings → Models → Add custom model (for example http://localhost:11434/v1), or set Privacy to Routed.'
            : 'Settings → Privacy is set to Provider-only, and the models in your priority list (NVIDIA, Kilo, Numes, TokenRouter) cannot be called from a browser without the Cloudflare Worker. Add another provider, or set Privacy to Routed.');
    }

    // Key guard: check local key AND CF Worker key via specHasKey. With neither, a hosted page offers the guest quota.
    // When media routing kept the priority list's provider, check its first active spec: a
    // provider-only spec ('kilo|') missed per-model noKey, so keyless models opened Settings.
    const _activeSpec = getActiveMainModelList()[0];
    const _keySpec = _activeSpec?.startsWith(provider + '|') ? _activeSpec : provider + '|';
    if (!specHasKey(_keySpec)) {
        if (canOfferGuestQuota()) { const _offerChat = activeChatId; offerGuestQuota(() => { if (activeChatId === _offerChat) void agentSend(container); }, () => getActiveMainModelList().length > 0); } else showSettings('credentials');
        return;
    }

    const input = document.getElementById('agent-input') as HTMLTextAreaElement;
    const rawText = _readInputText(input);
    if (!rawText && !sendImages.length && !sendFiles.length) return;

    // Slash command: detect /skill-name [args] and activate skill for this turn
    let text: string = rawText;

    // Reset reactive-trigger bookkeeping. _reactiveFired persists across turns within a task
    // (resets only when history is empty, i.e. at task/session start).  Once a skill fires as
    // either a turn-start prelude or a reactive nudge it won't re-inject in the same session —
    // the guidance is already in context.  Other counters reset each turn (per-turn health).
    _resetPerTurnState(getChatHistory());

    // Media attachment types present this turn (before clearImageAttachments()).
    const _msgMedia = new Set<string>();
    if (sendImages.length) _msgMedia.add('image');
    for (const f of sendFiles) {
        if (f.mimeType === 'application/pdf') _msgMedia.add('pdf');
        if (f.contentType === 'binary') {
            if (f.mimeType.startsWith('audio/'))  _msgMedia.add('audio');
            if (f.mimeType.startsWith('video/'))  _msgMedia.add('video');
        }
        if (f.contentType === 'text') _msgMedia.add('file');
    }

    const _isFirstTurn = chatHistoryLength() === 0;
    // A /skill command names a skill for this turn; the triggers below replace the turn's skill set, so it is added again after them.
    const _slash = await _runSlashCommand(rawText, text, input, _prep, container);
    if (_slash.handled) return;
    text = _slash.text;
    const _slashSkill = _slash.slashSkill;

    // Name the chat now, in parallel with the turn (utility model, fire-and-forget) — waiting
    // for the turn left a long Cowork run labeled "New Chat" until it finished.
    if (chatHistoryLength() === 0 && activeChatId) autoNameChat(activeChatId, text).catch(() => {});

    _unsentText = rawText;
    input.innerHTML = '';
    autoResizeTextarea(input);
    window.clearInputDraft?.();  // remove saved draft now that the message is sent (bridged late by init.ts)
    setLastUserMessageText(rawText);
    setCurrentUserIntent(rawText); // used by intent validation in executeToolAsync
    (window as any).resetIntentTaint?.();   // a new request: nothing external has been read yet
    _forgetOtherChatFiles();
    if (rawText.trim()) _userInputHistory.push(rawText);
    endPreparation(_prep);
    setAgentStreaming(true);
    setActiveAbortController(new AbortController());   // owns the turn from here: a stopped turn that is still unwinding must not clear the streaming and input state set below (its teardown sees another controller)
    const _chatAtSend = activeChatId, _prepCtrl = activeAbortController;   // the chat this message belongs to, and the controller that owns the turn until it starts (L1)
    const _stopSeq0 = _stopSeq;   // a Stop from here on, before the turn's AbortController exists, must still end this turn (codex R649)
    setInputState(false);

    // If the previous run for this chat was aborted or crashed (the run marker persists across
    // page reloads because cleanup never ran), prune its log entries before the new run starts.
    // This prevents the same failed attempt from accumulating repeatedly in sessionLogTurns.
    if (activeChatId) {
        const _prevRunCkpt = localStorage.getItem(chatKey.runCkpt(activeChatId));
        if (_prevRunCkpt) _pruneLogsFrom(parseInt(_prevRunCkpt, 10));
    }
    const ckptId = saveCheckpoint(rawText); // must come before clearImageAttachments
    // Mark this run as in-progress; cleared on completion so only crashed/aborted runs leave it set.
    // Best-effort: a full localStorage (QuotaExceededError) must not abort the send.
    if (activeChatId) try { localStorage.setItem(chatKey.runCkpt(activeChatId), ckptId); } catch {}
    // Files whose read failed while this message was being prepared: the send goes ahead without them, and says so. Taken here, where the send is
    // committed: a send refused before (privacy, no key, nothing to send) leaves the notes for the next one (codex N65). Before the composer is emptied,
    // which drops the notes of this chat: taken after it they were always empty (commit review of 674ef5a, issue 1).
    const _failedReadNotes: string[] = (window as any).takeAttachmentFailures?.() ?? [];
    clearImageAttachments(); // clears both _pendingImages and _pendingFiles
    const _thumbsHtml = sendImages.filter((img: any) => /^image\/[\w.+-]+$/.test(String(img.mimeType)) && typeof img.base64 === 'string' && /^[A-Za-z0-9+/=]+$/.test(img.base64)).map((img: any) =>   // the same shape chat-state checks on restore (R107-F4)
        `<img src="data:${img.mimeType};base64,${img.base64}" class="chat-img-thumb" alt="image">`
    ).join('');
    const _fileChipsHtml = sendFiles.map((f: any) =>
        `<span class="chat-file-chip">${_fileIcon(f.mimeType, f.name)} ${escapeHtml(f.name)}</span>`
    ).join('');
    const _failedHtml = _failedReadNotes.map(n => `<span class="chat-file-chip media-warn-chip">⚠ ${escapeHtml(n)}</span>`).join('');
    const _userMsgDiv = appendMessage('user', userBubbleHtml({ thumbsHtml: _thumbsHtml, chipsHtml: _fileChipsHtml + _failedHtml, text: rawText }), container);
    _userMsgDiv.dataset.checkpointId = ckptId;
    // Add a dedicated ✎ edit button inside the bubble (appears on hover, same as ❐ copy).
    // Using a button avoids the copy-vs-edit event-propagation clash that a whole-bubble
    // click listener caused: the copy button's stopPropagation raced with the closest()
    // guard in unpredictable ways.  A button is unambiguous.
    const _editBubble = _userMsgDiv.querySelector('.agent-msg-bubble') as HTMLElement | null;
    if (_editBubble) {
        const _editBtn = document.createElement('button');
        _editBtn.className = 'user-msg-edit-btn';
        _editBtn.dataset.action = 'edit-user-message';
        _editBtn.title = 'Edit message';
        _editBtn.textContent = '✎';
        _editBtn.addEventListener('click', (e: MouseEvent) => {
            e.stopPropagation();
            _startEditUserMsg(_userMsgDiv);
        });
        _editBubble.appendChild(_editBtn);
    }
    appendCheckpointRow(ckptId, container);
    // Show that the agent is working now: preparing the turn (intent check, memory recall, ledger repair) can take seconds, and
    // a message with nothing after it looks unsent.
    _earlyPlaceholder = workflowMode ? null : createResponsePlaceholder(container);

    // Skill triggers + tool-group gating — shared with runAgentTurn via turn-context.js so headless runs evaluate exactly what the UI
    // does. After the bubble is on screen: the task-intent check can make a model call, and a slow, rate limited or out-of-quota
    // utility model used to hold the message back for seconds, so it looked as if nothing had been sent.
    applyTurnTriggers({
        rawText,
        // Interactive turn: three-band task-intent check (a model call only for ambiguous task wording, at most 4 s).
        isTaskCompletion: workflowMode ? null : await isTaskCompletionRequest(rawText, undefined, 4000),
        history:  getChatHistory(),
        wsPaths:  await collectWorkspacePaths(),
        msgMedia: _msgMedia,
    });
    if (_slashSkill && !_skillUnavailable(skillsRegistry.get(_slashSkill))) currentTurnSkills.add(_slashSkill);   // `/deep-research` with deep_research off must not inject instructions to call it (8ef99f2#2)
    await _saveCheckpointSnapshot(ckptId);

    // History is always in OAI format — no conversion needed when switching providers.
    repairOAIHistory();
    setLastProvider(provider);

    // Repair ledger before the agent runs so it starts from a clean state
    await repairLedgerIfBroken().catch(() => {});

    // Prepend keyword/role-triggered skill guidance to the message stored in history
    // (NOT the displayed bubble, which already used rawText above). This keeps the
    // system prompt stable for prefix caching and carries the guidance across all
    // tool-call steps of this turn. Always-on skills stay in the system prompt.
    // A parked or checkpointed attachment can name a workspace copy another chat has since renamed or deleted: do not
    // tell the model its original is there, or its file tools follow the path into "File not found".
    if (sendImages.some((i: any) => i.workspacePath) || sendFiles.some((f: any) => f.workspacePath)) {
        try {
            const present = new Set((await agentListFilesNoStat()).map(f => f.name));
            for (const a of [...sendImages, ...sendFiles]) if (a.workspacePath && !present.has(a.workspacePath)) a.workspacePath = undefined;
        } catch {}
    }
    // Build text-file attachment blocks (injected for all providers)
    const _attachText = attachmentTextBlocks(sendFiles.filter((f: any) => f.contentType === 'text'), attachmentBudgetChars(getContextThreshold()));

    // Guidance + memory/project context blocks (turn-context.js). Attached file names
    // enrich the semantic-recall query. Shared with runAgentTurn.
    const _prelude = await buildTurnPrelude({
        text,
        isFirstTurn: _isFirstTurn,
    });

    const _failedNote = _failedReadNotes.length ? `[Attachments that could not be read and are not included: ${_failedReadNotes.join('; ')}]` : '';
    const historyText = [_prelude, _attachText, _failedNote, text].filter(Boolean).join('\n\n');

    const _binaryFiles = sendFiles.filter((f: any) => f.contentType === 'binary');

    // The reader left this chat while the message was prepared (Stop, then another chat): the message must not be added to the chat they are in now, nor the turn run
    // there. Whatever turn owns the controller now is another one and is left alone (L1).
    if (activeChatId !== _chatAtSend) {
        if (_earlyPlaceholder) { try { (_earlyPlaceholder as any).div?.remove(); } catch {} _earlyPlaceholder = null; }
        _tearDownTurn(undefined, _prepCtrl ?? undefined);
        // The text goes back to the chat it was written in (its draft), not into the composer of the chat that is open now.
        if (_unsentText && _chatAtSend) { try { localStorage.setItem(chatKey.draft(_chatAtSend as string), _unsentText); } catch {} }
        _unsentText = null;
        return;
    }
    // History is always in OAI format. Media is stored as OAI content types
    // (image_url, input_audio, video_url) and sent directly to the OAI-compat endpoint.
    _pushHistoryMessage(provider, _mediaGeminiModel, _mediaOAIEndpoint, sendImages, _binaryFiles, historyText);
    _unsentText = null;
    // Persist now: a reload, crash or sleep before the turn ends must not lose the message just sent.
    try { saveHistory(); } catch (e: any) { console.warn('[agent-core] saving the sent message failed:', e?.message); }

    const _ph: RenderAdapter = workflowMode ? NULL_RENDER_ADAPTER : (_earlyPlaceholder ?? createResponsePlaceholder(container));
    _earlyPlaceholder = null;
    setActivePlaceholder(_ph);
    setActiveAbortController(new AbortController());
    const _ctrl1 = activeAbortController;
    if (_stopSeq !== _stopSeq0) activeAbortController?.abort();   // Stop came in during the preparation awaits: the new controller starts aborted
    const placeholder     = activePlaceholder;

    if (!mainAgentRole) setMainAgentRole('director');

    const _capturedChatId  = activeChatId;
    const _capturedMsgDiv  = placeholder.div;
    let _runCompleted = false;
    try {
        // When media routing redirects to a specialised model (audio/video/image),
        // suppress workspace tools — the model should just describe the media directly.
        // An explicit empty-Set toolFilterOverride is honoured by activeTools() regardless
        // of the active role, so no role change is needed here.
        const _mediaActive = !!((_mediaGeminiModel || _mediaOAIEndpoint));
        const _mediaToolFilter = _mediaActive ? new Set() : null;
        const _ep = provider === 'google'
            ? specToEndpoint(`google|${_mediaGeminiModel ?? getGeminiModel()}`)
            : (_mediaOAIEndpoint ?? null);
        let finalText = await runTurn(_ep, placeholder, { toolFilterOverride: _mediaToolFilter });

        // Stopped before anything was answered: the history ends on the user's own request. Left like that, the next message
        // lets the model do what the user just cancelled (real-model run: Stop on a running command, then "reply SAFE" -
        // the model answered and ran the command again). Say that it was stopped.
        if (finalText === '*(break)*' && getChatHistory().at(-1)?.role === 'user')
            appendChatMessage({ role: 'assistant', content: '[The user stopped this request before it was answered. Do not carry it out unless they ask for it again.]' });
        _closeSoftStop(finalText);
        placeholder.finalize(_uiFinalText(finalText));
        _runCompleted = true;
    } catch (err) {
        // Roll back the user message pushed before the turn — failed/aborted turns
        // must leave no trace in history so the next attempt starts clean.
        dropTrailingUserMessage();
        _handleTurnError(err, placeholder, 'agent');
    }

    // Await before saveHistory so the diff button is included in the saved HTML.
    // If fire-and-forget, the HTML snapshot captures the DOM before the button is appended,
    // causing the button to disappear after a page reload.
    await _appendDiffButton(_capturedMsgDiv, _capturedChatId as string).catch(() => {});

    // Clear the in-progress run marker only on successful completion; aborted/errored runs
    // leave it set so the next agentSend automatically prunes the stale log entries.
    if (_runCompleted && _capturedChatId) localStorage.removeItem(chatKey.runCkpt(_capturedChatId));

    try {
        updateChatMetaLastAt(activeChatId);
        saveHistory();
    } finally {
        _tearDownTurn(undefined, _ctrl1);
        _focusComposer(input);
    }

    // Fire-and-forget post-turn agents (log review, memory, task extraction).
    runPostTurnAgents().catch((e: any) => console.warn('[post-turn]', e?.message ?? e));
    _fireSuggestion('post-turn');

    // Process next queued message (if any) after all synchronous post-turn work.
    setTimeout(() => _processQueue(), 0);
}

// A retry, a rerun and a rerun from a step are turns like a send: one tab at a time runs a turn in a chat (chat-lease.ts), or the tab that finishes last overwrites
// the other's messages (R38c-F1). The lease is taken before the history is cut or the workspace restored.
async function _withChatLease(container: HTMLElement | null, run: () => Promise<void>): Promise<void> {
    const chat = activeChatId as string;
    if (!acquireChatLease(chat) && (await chatLeaseHolderAlive(chat) || !acquireChatLease(chat))) {
        appendMessage('model', '<em>This chat is running a turn in another browser tab. Wait for it to finish, then try again.</em>', container);
        return;
    }
    try { await run(); } finally { releaseChatLease(chat); }
}
async function retryLastTurn(container: HTMLElement | null = null): Promise<void> {
    if (aiBusy() || !lastUserMessageText) return;
    await _withChatLease(container, () => _retryLastTurnLeased(container));
}

async function _retryLastTurnLeased(container: HTMLElement | null = null): Promise<void> {
    if (aiBusy() || !lastUserMessageText) return;

    // Truncate to just after the last real user message
    // A failed turn was rolled back and left no trace: the message to send again is the one it removed, not the previous turn's.
    const _failed = takeDroppedUserMessage();
    if (_failed) appendChatMessage(_failed);
    else {
        const h = getChatHistory();
        let i: number = h.length - 1;
        while (i >= 0 && h[i].role !== 'user') i--;
        if (i >= 0) setChatHistory(h.slice(0, i + 1));
    }
    // retryLastTurn has no checkpoint of its own, but agentSend() already created one
    // for the message being regenerated (saveCheckpoint, id = send timestamp) — the most
    // recent entry in fg_ckpt_list is that checkpoint, reused here as the prune anchor.
    let _regenCkptId: string | null = null;
    try {
        const _list = JSON.parse(localStorage.getItem(KEYS.CKPT_LIST) || '[]');
        // The list is global (every chat): the newest checkpoint of THIS chat is the one the retry regenerates, not whichever chat sent last (R52a-5).
        _regenCkptId = [..._list].reverse().find((id: string) => { try { return JSON.parse(localStorage.getItem(ckptKey(id)) || 'null')?.chatId === activeChatId; } catch { return false; } }) ?? null;
        _pruneLogsFrom(parseInt(_regenCkptId as string, 10));
    } catch {}
    // Mirror the run marker so a failed/aborted retry leaves the same trail that
    // agentSend's run-marker check will auto-prune on the next attempt.
    if (_regenCkptId && activeChatId) try { localStorage.setItem(chatKey.runCkpt(activeChatId), _regenCkptId); } catch {}

    const msgs = getMessagesEl();
    if (msgs?.lastElementChild?.classList.contains('agent-msg-model'))
        msgs.lastElementChild.remove();

    _resetPerTurnState(getChatHistory());   // a retry starts with no failure counts: those of the failed turn would stop it again at once
    setSoftStopPending(false);   // a "stop after this step" left from the turn being retried would end this one after its first step (deep review 33); every other turn entry clears it
    setAgentStreaming(true);
    setInputState(false);
    const _ph: RenderAdapter = workflowMode ? NULL_RENDER_ADAPTER : createResponsePlaceholder(container);
    setActivePlaceholder(_ph);
    setActiveAbortController(new AbortController());
    const _ctrl2 = activeAbortController;
    const placeholder     = activePlaceholder;

    let _regenCompleted = false;
    try {
        const finalText = await runTurn(null, placeholder);
        placeholder.finalize(_uiFinalText(finalText));
        _regenCompleted = true;
    } catch (err) {
        _handleTurnError(err, placeholder, 'agent');
    }

    if (_regenCompleted && activeChatId) localStorage.removeItem(chatKey.runCkpt(activeChatId));
    try {
        saveHistory();
    } finally {
        _tearDownTurn(undefined, _ctrl2);
        if (!container) _focusComposer();
    }
    if (_regenCompleted) _fireSuggestion('retry');
}

/** A soft stop (Ctrl+C / "stop after this step") ends the turn right after the step's tool results were recorded. History repair
 *  (repairHistoryArray) removes a trailing tool exchange as orphaned, so the next message would lose the completed step: its
 *  output, and the fact that its command ran (TUI report cases 047-051, 072). A closing assistant line makes the exchange complete. */
function _closeSoftStop(finalText: string, sess?: any): void {
    if (finalText !== '*(break)*') return;
    // A headless run that hit its time limit sets stopCause: the note must not say a person stopped it (the output of a timed-out run ends with this line).
    const by = sess?.stopCause ? `Stopped after this step (${sess.stopCause})` : 'Stopped by the user after this step';
    const note = { role: 'assistant', content: `[${by}. The step finished and its tool results above are complete; continue from them only if asked.]` };
    try {
        if (sess) {   // an isolated (headless) session keeps its own log
            const msgs = sess.deriveMessages?.() ?? [];
            if (msgs.at(-1)?.role === 'tool') sess.append('user/message', note as any, { surfaceOp: 'append' } as any);
        } else if (getChatHistory().at(-1)?.role === 'tool') appendChatMessage(note);
    } catch {}
}

function stopAfterStep(): void {
    if (aiJob === 'runner' && typeof runnerAbort === 'function') runnerAbort();
    if (aiJob === 'goal') stopGoal('stopped by you');
    // A loop's next run may already be taken from the queue and still preparing (no stream to abort): the break must end that one too, or Ctrl+C "starts the next request".
    if (stopLoop('stopped by you')) cancelPreparation();
    setSoftStopPending(true);
    // A partial stop finishes the active tool. Stop-now still aborts it immediately.
    if (!sandboxBusy() && !runtime.nativeBusy && !pythonRunBusy()) activeAbortController?.abort();
}

let _stopSeq = 0;   // counts Stop presses: lets a turn that is still being prepared notice one
function stopNow(opts: { keepLoop?: boolean } = {}): void {
    _stopSeq++;
    // Stopping while the task runner owns the chat must end the runner too; aborting only the
    // stream let its loop carry on with the next turn / task.
    if (aiJob === 'runner' && typeof runnerAbort === 'function') runnerAbort();
    if (aiJob === 'goal') stopGoal('stopped by you');   // the loop would otherwise start the next turn
    if (!opts.keepLoop) stopLoop('stopped by you');
    setSoftStopPending(false);
    (window as any).cancelPendingApprovals?.();   // an approval left on screen would still run its tool
    cancelPreparation();   // a send or dequeued turn that has not started streaming has no stream to abort: it ends here
    activeAbortController?.abort();
    // The commands the turn started are part of it: left running they wrote their files into the next turn's workspace (codex R81).
    try { runtime.killNative(); } catch (e: any) { console.warn('[agent-core] killNative failed; a command may still be running:', e?.message); }
    setAgentStreaming(false);
    setInputState(true);
}

/** Stop whatever turn is running and wait (up to 5 s) for it to wind down. For actions that replace the open conversation
 *  (import a chat or a project, delete the running chat): a turn left running keeps its tool calls and its replies, and they
 *  land in whatever chat is open when they arrive. Returns false when the user declined to stop a running Autopilot, or when the turn did not wind down within 5 s (nothing is replaced then). */
async function stopTurnAndWait(opts: { onlyOpenChat?: boolean } = {}): Promise<boolean> {
    // A command the turn started is part of it: the turn is not over while it can still write.
    const busy = () => aiBusy() || turnsInFlight() > 0 || runtime.nativeBusy;
    // Autopilot owns the chat: stopping the turn ends the whole run, so that is the user's call.
    if (busy() && aiJob === 'runner' && !confirm('Autopilot is running. Doing this stops it.\n\nOK stops Autopilot and continues; Cancel leaves everything as it is.')) return false;
    // Messages queued behind the running turn were written for the conversation that is being replaced: left in
    // the queue they would start as soon as the stopped turn ends, in whatever chat and project is open then.
    // `onlyOpenChat` (an import of one chat, deleting the running one): the messages parked for other chats are still theirs; a project replace takes every chat (ZE28a).
    const parked = opts.onlyOpenChat ? MsgQueue.getAll().filter(m => m.chatId === activeChatId) : MsgQueue.getAll();
    if (opts.onlyOpenChat) MsgQueue.dropChat(activeChatId as string); else MsgQueue.clear();
    if (!opts.onlyOpenChat || activeLoop()?.chatId === activeChatId) stopLoop('the conversation was replaced');
    if (!busy()) return true;
    stopNow({ keepLoop: !!opts.onlyOpenChat });   // a loop of the open chat was stopped above; another chat's runs on
    for (let i = 0; i < 100 && busy(); i++) await new Promise(r => setTimeout(r, 50));
    if (busy()) {   // a tool that ignores cancellation: do not replace the conversation under it
        MsgQueue.restore(parked);   // nothing is replaced, so the messages still belong to the open conversation
        alert('The running task did not stop in time, so nothing was changed. Try again in a moment.');
        return false;
    }
    return true;
}

function handleSendButton(): void {
    if (agentStreaming) stopNow();
    else userSend();
}

// Send from the composer (Enter / send button). While a background AI job owns the chat
// (task runner, init agent), a user turn — or a queued message dequeued after the
// job's turn — would interleave with the job's next turn. Keep the text in the input instead.
function userSend(): void {
    if (preparing() && !_turnPreparing()) return;   // a send already preparing owns the composer; a dequeued turn being prepared lets new text queue behind it (codex 465/466)
    if ((window as any).__fgTabOutdated) { void agentSend(); return; }   // says why nothing is sent; a steer to a task or goal could not be saved either (review 2026-11-16 CR-03)
    // Steer the task runner: the message goes to the running task's agent after the current step.
    if (aiJob === 'runner' && typeof runnerSteer === 'function') {
        const inp  = document.getElementById('agent-input') as HTMLElement | null;
        const text = _readInputText(inp);
        if (!text) return;
        if (typeof hasPendingAttachments === 'function' && hasPendingAttachments()) { warnAttachmentSendBusy(); return; }
        if (inp) { inp.innerHTML = ''; autoResizeTextarea(inp as any); }
        runnerSteer(text);
        return;
    }
    // A message while a /goal runs steers it: it is added to the next turn's prompt, not queued as a conversation of its own.
    if (aiJob === 'goal') {
        const inp  = document.getElementById('agent-input') as HTMLElement | null;
        const text = _readInputText(inp);
        if (!text) return;
        if (typeof hasPendingAttachments === 'function' && hasPendingAttachments()) { warnAttachmentSendBusy(); return; }
        if (/^\/goal\b/i.test(text)) { if (inp) { inp.innerHTML = ''; autoResizeTextarea(inp as any); } void runGoalCommand(text.replace(/^\/goal\b/i, '').trim()); return; }
        if (inp) { inp.innerHTML = ''; autoResizeTextarea(inp as any); }
        if (steerGoal(text)) appendMessage?.('model', `<em style="color:var(--muted)">Added to the goal's next turn: ${escapeHtml(text.slice(0, 200))}</em>`);
        else { if (inp) _setInputText(inp, text); appendMessage?.('model', `<em style="color:var(--muted)">The goal is finishing, so the note was not added. It is back in the input.</em>`); }
        return;
    }
    if (aiJob) {
        const what = { runner: 'The task runner', init: 'The project-init agent', goal: 'A goal' }[aiJob] || 'An AI task';
        appendMessage?.('model', `<em style="color:var(--muted)">${what} is running — stop it or wait for it to finish before sending.</em>`);
        return;
    }
    agentSend();
}

function createNewChat(): void {
    (window as any).closeChatViewer?.();
    (window as any)._flushDraft?.();   // the open chat's unsent text is saved under that chat first
    (window as any).parkPendingAttachments?.(activeChatId);   // and so are its pending attachments
    // A runner that lists chats by owner (the TUI: this workspace's sessions) names the new chat itself, so it stays discoverable.
    const id  = ((window as any).fgNewChatId?.() as string | undefined) || 'chat_' + Date.now();
    const now = Date.now();
    const list = getChatList();
    list.push({ id, name: 'New Chat', createdAt: now, lastAt: now });
    saveChatList(list);
    setActiveChatId(id);
    localStorage.setItem(KEYS.ACTIVE_CHAT, id);
    setChatHistory([]);
    setLastProvider('');
    setLastUserMessageText('');
    if (typeof clearMainAgentRole === 'function') clearMainAgentRole();
    (window as any).cancelPendingApprovals?.();   // an approval from the previous chat must not act on this one
    clearImageAttachments();
    (window as any)._restoreDraft?.(id);   // empty: a new chat has no draft
    // Cannot import clearReplaceState directly — llm-loops.ts imports
    // agent-core.ts (circular). The call goes via the window bridge from llm-loops.ts.
    if (typeof clearReplaceState   === 'function') clearReplaceState();
    // Reset tool filter so the new chat starts unclassified.
    setSessionToolFilter?.(null);
    const msgs = getMessagesEl();
    if (msgs) msgs.innerHTML = '';
    updateChatNameBar();
    updateRailRecentChats?.();
    updateTokenLabel();
    setInputState(true);
    // Clear the previous chat's stale suggestion immediately (shows blank),
    // then generate a fresh one for the new (empty) chat context.
    clearSuggestion?.();
    _fireSuggestion('new-chat');
}

function newChat(): void {
    if (aiBusy()) return;
    // A chat another tab has written since this one loaded it is not empty, whatever this tab holds.
    const stale = typeof chatChangedElsewhere === 'function' && chatChangedElsewhere();
    // While a chat's history loads it reads as empty; that is not a blank chat to reuse.
    const hasHistory = chatHistoryLength() > 0 || stale || !!(window as any).isChatLoading?.();
    if (!hasHistory) {
        const msgs = getMessagesEl();
        if (msgs) msgs.innerHTML = '';
        return;
    }
    if (!stale) saveHistory();   // saving the stale copy would overwrite the other tab's messages
    createNewChat();
}

// Core turn driver: evaluate turn context, push prompt to history, call runTurn, return
// response text. No DOM reads or writes — callers supply the prompt directly and receive
// the response as a return value. This is the programmatic/headless entry point
// (benchmarks, TUI, agent-loop); agentSend() is the interactive wrapper that adds DOM
// input reading, attachments, and checkpoints. Both run the same per-turn evaluation via
// turn-context.js — see that module for why it has to be shared.
// `placeholder` lets a caller that already owns a render target reuse it across turns.
// Turns that have started and not yet finished teardown. agentStreaming is only set once a turn's preparation (workspace
// scan, prelude) is done, so on its own it reads "idle" for that whole window — the runner then opened the next task's chat
// under a turn that was still starting. A turn is counted from its first line.
let _turnsActive = 0;
let _sendsActive = 0;   // interactive sends (agentSend) that have not finished unwinding
const turnsInFlight = (): number => _turnsActive + _sendsActive;
async function runAgentTurn(prompt: string, container: HTMLElement | null = null, session?: AgentSession,
                            opts: { placeholder?: RenderAdapter | null; forceToolCall?: boolean; maxSteps?: number; excludeTools?: string[] } = {}): Promise<TurnResult> {
    (window as any).reopenApprovals?.();
    _turnsActive++;
    // An interactive turn that nobody else owns (a dequeued message) is "preparing" until it starts streaming: the chat reads as
    // busy, Escape and Stop cancel it, and leaving the chat abandons it. Runner and headless turns have their own owner.
    const prep = !aiJob && !preparing() && (session ?? defaultSession) === defaultSession && !(session ?? defaultSession).workflowMode
        ? beginPreparation('turn', { chat: activeChatId as string | null }) : null;
    try { return await _runAgentTurn(prompt, container, session, opts, prep?.lease ?? null, prep); }
    finally { _turnsActive--; endPreparation(prep); }
}
async function _runAgentTurn(prompt: string, container: HTMLElement | null = null, session?: AgentSession,
                            { placeholder: _reusePh = null as RenderAdapter | null, forceToolCall = false,
                              maxSteps = undefined as number | undefined, excludeTools = undefined as string[] | undefined } = {},
                            prepLease: Lease | null = null, prep: Preparation | null = null): Promise<TurnResult> {
    const _s = session ?? defaultSession;
    // The request this turn serves (a task prompt for Autopilot), for the intent check on risky tool calls.
    if (_s === defaultSession) { setCurrentUserIntent(prompt); (window as any).resetIntentTaint?.(); }

    autoloadPyodideIfEnabled?.();

    // An isolated session without an event log gets one; the default session's is the chat's.
    if (_s === defaultSession) repairOAIHistory();
    if (!_s._session) _s._session = registry.create({ chatId: activeChatId ?? 'anon' });
    const _evtSess = _s._session;
    const _histBefore = _evtSess.deriveMessages();

    _forgetOtherChatFiles();   // a queued, /loop or /goal turn passes here, not through agentSend
    // Reset reactive-trigger bookkeeping — see agentSend for rationale.
    _resetPerTurnState(_histBefore);
    const _isFirstTurn = _histBefore.length === 0;
    // Headless / runner turns (workflowMode) keep the regex: their prompts routinely say "your task
    // is…", and a model call per turn would slow runs and change benchmark behaviour.
    applyTurnTriggers({ rawText: prompt, history: _histBefore, wsPaths: await collectWorkspacePaths(),
        isTaskCompletion: _s.workflowMode ? null : await isTaskCompletionRequest(prompt) });
    const _prelude = await buildTurnPrelude({ text: prompt, isFirstTurn: _isFirstTurn });
    // Cancelled (Escape, Stop) or abandoned (another chat) while preparing: nothing was written, nothing is sent.
    if (prepLease && !prepLease.valid()) {
        setTimeout(() => _processQueue(), 0);
        return { text: '', finishSignal: 'stopped' } as any;
    }
    endPreparation(prep);

    // increment turn counter and emit turn/start.
    const _evtTurn = (_s._evtTurn ?? -1) + 1;
    _s._evtTurn = _evtTurn;
    const _t0Turn = Date.now();
    try {
        _evtSess.append('turn/start', { turn: _evtTurn, chatId: activeChatId ?? 'unknown' });
    } catch {}

    const _userContent = _prelude ? `${_prelude}\n\n${prompt}` : prompt;
    try {
        _evtSess.append('user/message', { role: 'user', content: _userContent }, { surfaceOp: 'append' } as any);
    } catch {}

    const _ph: RenderAdapter = _reusePh
        ?? (_s.workflowMode ? NULL_RENDER_ADAPTER : createResponsePlaceholder(container));
    setActivePlaceholder(_ph);
    const _ctrl = new AbortController();
    _s.abortController = _ctrl;
    // An isolated session (headless) keeps its controller on the session object, but request
    // signals, retry sleeps and Stop / the run timeout all read the module-level one: publish it
    // there too (a no-op for the default session, whose accessor does the same).
    setActiveAbortController(_ctrl);
    setAgentStreaming(true);
    setInputState(false);

    const placeholder = activePlaceholder;
    let finalText = '';
    let _turnEndReason: import('./session-event.ts').TurnEndReason = { kind: 'completed' };
    let _errored = false;
    // §4: how the turn's work ended. Read from module-level globals (the canonical source post-turn
    // for both defaultSession and dedicated sessions, since setLastTurnDoneToken updates the global
    // which defaultSession proxies, and dedicated sessions are single-threaded).
    const _finish = (): FinishSignal =>
        (softStopPending || _ctrl.signal.aborted) ? 'stopped'  :   // stopNow() clears softStopPending and aborts: that is a stop too, or directorLoop starts another turn (harness review 1.4)
        // The prompt is rolled back on error, so a continuation turn would run without it.
        _errored                     ? 'error'    :
        // _lastTurnBlockedToken: set in llm-loops before _stripTerminal removes "BLOCKED:" —
        // the only reliable way to detect a genuine model BLOCKED declaration at this point.
        // Checked before the done token: an accepted "BLOCKED: <reason>" is a terminal reply, so
        // _handleTurnState sets the done token for it too, and the turn used to read 'complete'.
        _lastTurnBlockedToken        ? 'blocked'  :
        _lastTurnDoneToken           ? 'complete' :
        // _BLOCKED_DECLARATION_RE on finalText catches _gracefulSynthesis returns (not stripped).
        _BLOCKED_DECLARATION_RE.test(finalText) ? 'blocked' :
        'running';
    try {
        finalText = await runTurn(null, placeholder, { session: _s, forceToolCall, maxSteps, excludeTools });
        if (finalText === '*(break)*') { _turnEndReason = { kind: 'soft-stop' }; _closeSoftStop(finalText, _s._session ?? _evtSess); }
        placeholder.finalize(_uiFinalText(finalText));
    } catch (err) {
        // Roll back the user message so the stale entry does not create consecutive user messages
        // in deriveMessages() on retry (a tombstone: content:null makes the projection skip it).
        // The session is re-read: a repair at the start of the turn may have replaced the chat's.
        try { dropTrailingUserMessage(_s._session ?? _evtSess); } catch (e: any) { console.warn('[agent-core] the refused message could not be rolled back:', e?.message); }
        _turnEndReason = { kind: 'error', message: String((err as any)?.message ?? err) };
        _errored = true;
        finalText = _handleTurnError(err, placeholder, 'runAgentTurn');
    } finally {
        // emit turn/end regardless of how the turn finished. `reason` is the lifecycle; finish and
        // stopReason record how the work ended, so a blocked or loop-stopped turn is not logged as
        // an ordinary completion.
        try {
            const _stopNow = typeof getTurnStopInfo === 'function' ? getTurnStopInfo(_s) : null;
            (_s._session ?? _evtSess).append('turn/end', { turn: _evtTurn, reason: _turnEndReason, durationMs: Date.now() - _t0Turn,
                finish: _finish(), stopReason: _stopNow?.reason ?? null });
        } catch {}
    }

    try {
        saveHistory();
    } finally {
        _tearDownTurn(_s, _ctrl);
    }

    // Process next queued message after the turn fully tears down.
    setTimeout(() => _processQueue(), 0);

    // §4: build structured TurnResult.
    const _finishSignal: FinishSignal = _finish();

    const _stop = typeof getTurnStopInfo === 'function' ? getTurnStopInfo(_s) : null;
    return {
        text:         finalText,
        finishSignal: _finishSignal,
        ...(_stop ? { stop: _stop } : {}),
    };
}

// Window bridge for module consumers and inline handlers (ESM migration).

/** Ctrl+X Ctrl+S: send a waiting message into the running work now. The first message still waiting its turn becomes a steering message and
 *  goes to the head, which interrupts the turn after its current step (the queue's existing 'steering' mode); with nothing queued, the text in
 *  the box is sent as one. A running /goal takes it as guidance for its next turn. Returns what was steered, for the caller's notice. */
function steerNextQueued(composerText = ''): { did: 'queued' | 'composer' | 'goal' | 'none'; text: string } {
    const text = composerText.trim();
    const items = MsgQueue.getAll().filter(_queuedHere);
    const target = items.find(m => m.mode !== 'steering');
    if (target) {
        while (MsgQueue.getAll()[0]?.id !== target.id) MsgQueue.move(target.id, -1);   // steering acts when the message reaches the head
        MsgQueue.setMode(target.id, 'steering');
        return { did: 'queued', text: target.text };
    }
    if (items.length) return { did: 'queued', text: items[0].text };   // already steering
    if (!text) return { did: 'none', text };
    if (aiJob === 'goal') return steerGoal(text) ? { did: 'goal', text } : { did: 'none', text };
    if (!aiBusy()) return { did: 'none', text };   // nothing is running: Enter sends it
    // The text-only queue cannot carry files: as with Send, the draft and its attachments stay together in the composer (codex N63).
    if (typeof hasPendingAttachments === 'function' && hasPendingAttachments()) { warnAttachmentSendBusy(); return { did: 'none', text }; }
    MsgQueue.enqueue(text, 'steering', activeChatId);
    return { did: 'composer', text };
}

/** `/steer <text>` in the TUI: the text itself steers the running turn (or goal), whatever is waiting in the queue; steerNextQueued would promote a queued message and drop it. */
function steerWithText(text: string): { did: 'composer' | 'goal' | 'none'; text: string } {
    text = String(text ?? '').trim();
    if (!text) return { did: 'none', text };
    if (aiJob === 'goal') return steerGoal(text) ? { did: 'goal', text } : { did: 'none', text };
    if (!aiBusy()) return { did: 'none', text };
    // The same text already waiting to steer is not queued again: `/steer use postgres` twice would fire it twice (opencode review of 88c3326).
    if (!MsgQueue.getAll().filter(_queuedHere).some(m => m.text === text && m.mode === 'steering')) MsgQueue.enqueue(text, 'steering', activeChatId);
    const item = MsgQueue.getAll().filter(_queuedHere).find(m => m.text === text && m.mode === 'steering');
    if (item) while (MsgQueue.getAll()[0]?.id !== item.id) { const before = MsgQueue.getAll()[0]?.id; MsgQueue.move(item.id, -1); if (MsgQueue.getAll()[0]?.id === before) break; }   // steering acts when the message reaches the head
    return { did: 'composer', text };
}

// ── /loop ───────────────────────────────────────────────────────────────────
// loop.ts decides what the next run is; this puts it in the message queue when the queue has run dry (_processQueue) and says what happened.
// The terminal sets window._loopNotice to show a line in its own log; the browser shows it in the chat.
let _loopMsgId = '';
function _loopNote(msg: string): void {
    const f = (window as any)._loopNotice;
    if (typeof f === 'function') f(msg); else appendMessage?.('model', `<em style="color:var(--muted)">${escapeHtml(msg)}</em>`);
}
onLoopChange((l, why) => {
    if (l) return;
    if (_loopMsgId) { MsgQueue.cancel(_loopMsgId); _loopMsgId = ''; }   // the run that was waiting behind a busy turn is not wanted any more
    _loopNote(`Loop ${why}.`);
});
/** `/loop …` (the text after the command): start, or with nothing, end the loop. */
function runLoopCommand(arg: string): void {
    const cmd = parseLoopCommand(arg);
    if (cmd.op === 'reset') { if (!stopLoop('reset')) _loopNote('No loop is running.'); return; }
    if (cmd.op === 'error') { _loopNote(cmd.message); return; }
    if (aiJob) { _loopNote('A background job (Autopilot, a goal or project init) is running — stop it or wait for it to finish, then run /loop again.'); return; }
    const replaced = !!activeLoop();
    if (replaced) stopLoop('replaced');
    startLoop(cmd, activeChatId as string | null);
    _loopMsgId = MsgQueue.enqueue(cmd.prompt, 'queued', activeChatId).id;
    _loopNote(`Loop started (${describeLimits(cmd)}): after every turn the prompt is sent again. Stop, or /loop alone, ends it.`);
    setTimeout(() => _processQueue(), 0);
}

// ── /goal ───────────────────────────────────────────────────────────────────
// goal.ts owns the loop; this is the browser's end of it: a turn in the open chat, the record in the workspace, a line on the screen.
const GOAL_WAIT_MS = 300_000;
function _goalNote(msg: string): void {
    appendMessage?.('model', `<em style="color:var(--muted)">${escapeHtml(msg).replace(/\n/g, '<br>')}</em>`);
}
function _setGoalStatus(rec: GoalRecord | null): void {
    let el = document.getElementById('goal-status');
    const active = !!rec && (rec.status === 'active' || rec.status === 'paused' || rec.status === 'blocked' || rec.status === 'cap');
    if (!active) { el?.remove(); return; }
    if (!el) {
        const inp = document.getElementById('agent-input');
        if (!inp?.parentElement) return;
        el = document.createElement('div');
        el.id = 'goal-status'; el.className = 'goal-status';
        el.addEventListener('click', e => {
            const b = (e.target as HTMLElement).closest('button[data-goal]') as HTMLElement | null;
            if (b) void runGoalCommand(b.dataset.goal!);
        });
        inp.parentElement.insertBefore(el, inp);
    }
    const running = rec!.status === 'active' && goalRunning();
    const label = running ? `Goal · turn ${rec!.turns}/${rec!.maxTurns}` : rec!.status === 'blocked' ? 'Goal · waiting for you' : `Goal · ${rec!.status === 'cap' ? 'out of turns' : 'paused'}`;
    el.innerHTML = `<span class="goal-status-text" title="${escapeHtml(rec!.text)}"><b>${label}</b> — ${escapeHtml(rec!.text.slice(0, 120))}</span>`
        + (running ? `<button type="button" data-goal="stop">Stop</button>` : `<button type="button" data-goal="resume">Resume</button><button type="button" data-goal="clear">Clear</button>`);
}
/** Messages waiting in the queue panel while a goal runs go into the goal's next turn. Returns whether one was a steering one (it ended the turn early). */
function _goalTakeQueued(): boolean {   // also on window, for the terminal's goal host (fg-tui.tsx)
    let steered = false;
    for (let m = MsgQueue.peekWhere(_queuedHere); m; m = MsgQueue.peekWhere(_queuedHere)) {
        if (!steerGoal(m.text)) break;   // the goal is finishing: the message stays queued and runs when the goal lets go
        if (m.mode === 'steering') steered = true;
        MsgQueue.take(m.id);
    }
    return steered;
}
async function _goalIdle(): Promise<boolean> {
    const t0 = Date.now();
    // Not the message queue: while the goal holds the chat (aiJob) _processQueue leaves it alone, so a message parked there (one for another
    // chat, or queued before the goal) only made this wait the full five minutes. It runs when the goal lets go (opencode ODR-04).
    while (agentStreaming || preparing()) {
        if (Date.now() - t0 > GOAL_WAIT_MS) return false;
        await new Promise(r => setTimeout(r, 200));
    }
    _goalTakeQueued();
    return true;
}
function _webGoalHost(chat: string | null): GoalHost {
    const epoch = workspaceEpoch();   // a Clear or Load while it runs makes the next save fail, which ends the loop
    return {
        async runTurn(prompt, { visible }) {
            // The goal belongs to the chat it started in. Turns sent to whatever chat the reader moved to would land in the wrong conversation.
            if (activeChatId !== chat) return { text: 'the chat was switched', finishSignal: 'stopped' };
            setSoftStopPending(false);
            appendMessage('user', renderMarkdown ? renderMarkdown(visible) : escapeHtml(visible));
            const r: any = await runAgentTurn(prompt, null);
            // A steering message in the queue panel ends the turn early (soft stop); that is not the user stopping the goal.
            const steered = _goalTakeQueued();
            return { text: String(r?.text ?? ''), finishSignal: steered && r?.finishSignal === 'stopped' ? 'running' : r?.finishSignal ?? 'running', edited: r?.stop?.edited };
        },
        read: () => agentReadFile(GOAL_PATH).catch(() => null),
        write: (c) => agentWriteFile(GOAL_PATH, c, null, { epoch }),
        remove: () => agentDeleteFile(GOAL_PATH, { epoch }),
        notify: _goalNote,
        waitQuiet: _goalIdle,
        onChange: _setGoalStatus,
    };
}
/** `/goal …` from the composer. `text` is what follows the command. */
async function runGoalCommand(text: string, _container: HTMLElement | null = null): Promise<void> {
    const cmd = parseGoalCommand(text);
    const host = _webGoalHost(activeChatId as string | null);
    if (cmd.op === 'status') { const g = await loadGoal(host); _goalNote(describeGoal(g)); _setGoalStatus(g); return; }
    if (cmd.op === 'stop') {
        if (!stopGoal('stopped by you')) { _goalNote('No goal is running.'); return; }
        try { dom_stopNowForGoal(); } catch {}
        return;
    }
    if (cmd.op === 'clear') { if (await clearGoal(host)) _goalNote('Goal cleared.'); return; }
    // start / resume: the loop is a background job that owns the chat between its turns, like Autopilot.
    // Between a /loop's runs nothing is busy, so it is asked for by name: the two would send turns into one chat by turns.
    const refused = jobRefusal('goal');
    if (refused === 'loop') { _goalNote('A loop is running — end it with /loop alone (or Stop), then run /goal again.'); return; }
    if (refused) { _goalNote('Something is already running in this chat. Stop it, or wait for it to finish, then run /goal again.'); return; }
    if (!getActiveMainModelList().length) { _goalNote('No model is configured. Choose one in Settings, then run /goal again.'); return; }
    if (!acquireChatLease(activeChatId)) { _goalNote('This chat is running a turn in another browser tab.'); return; }
    const chat = activeChatId as string | null;
    const release = claimJob('goal');
    if (!release) { releaseChatLease(chat); return; }
    let loop: Promise<GoalRecord> | null = null;
    try { loop = cmd.op === 'resume' ? (await resumeGoal(host))?.done ?? null : startGoal(cmd.text, host); }
    catch (e: any) { _goalNote(`The goal could not start: ${e?.message ?? e}`); }
    if (!loop) { release(); releaseChatLease(chat); return; }
    try { await loop; }
    catch (e: any) { console.error('[goal]', e); _goalNote(`The goal stopped with an error: ${e?.message ?? e}`); }   // the TUI catches it too; here it was an unhandled rejection
    finally { release(); releaseChatLease(chat); _setGoalStatus(await loadGoal(host)); setTimeout(() => _processQueue(), 0); }
}
// A stop that reaches a turn in progress as well as the loop.
function dom_stopNowForGoal(): void { if (agentStreaming) stopNow(); }
/** Shows a goal left over from an earlier visit (paused: it never restarts by itself). Called when a chat is shown. */
async function refreshGoalStatus(): Promise<void> {
    if (goalRunning()) return;
    try { _setGoalStatus(await loadGoal(_webGoalHost(activeChatId as string | null))); } catch {}
}

// A tab frozen past the lease time (chat-lease.ts) whose chat another tab has since taken: its running turn would go on writing files and history beside the other tab's. It is stopped (ZE05/Q24).
if (typeof window !== 'undefined') window.addEventListener('fg-lease-lost', (e: any) => {
    if (!e?.detail?.chatId || e.detail.chatId !== activeChatId || !aiBusy()) return;
    appendMessage?.('model', '<em style="color:var(--muted)">This chat was continued in another tab while this one was paused, so the turn here was stopped. Nothing more from it is saved in this chat.</em>');
    stopNow();
});

Object.assign(window, { steerWithText, steerNextQueued, runGoalCommand, runLoopCommand, refreshGoalStatus, _processQueue, cancelSendPreparation, stopTurnAndWait, turnsInFlight, restoreChatWorkspace, _htmlToMarkdown, _readInputText, _setInputText, showCheckpointDiff, rewindToCheckpoint, rerunCheckpoint, clearCheckpoints, deleteChatCheckpoints, migrateCheckpointAttachments, setInputState, _updateSendBtnVisibility, autoResizeTextarea, agentSend, userSend, runAgentTurn, retryLastTurn, stopAfterStep, stopNow, handleSendButton, createNewChat, newChat, _startEditUserMsg, msgQueue: MsgQueue, _userInputHistory });

// §7: named ES module exports alongside window bridge (headless / harness adapter paths).
export { runAgentTurn, stopNow, createNewChat, turnsInFlight, stopTurnAndWait, _closeSoftStop };
