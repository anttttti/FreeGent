import { lease, revokeLeases, liveLeases, type Lease } from './lease.js';
import { workspaceEpoch } from './exec-limits.js';
import { mimeOfExt, docKindOfExt, docKindOfMime, MODEL_IMAGE_MIMES } from './mime.js';
import { decodeTextBytes } from './text-decode.js';
// chat-attachments.ts — pending image/file attachment state and UI (thumbnails, chips, drag-drop, paste).
// Depends on: nothing (pure DOM + state).

// ── Pending attachment state ──────────────────────────────────────────────────
const _attachmentReads = new Set<Promise<void>>();

// Sending waits for file decoding/extraction rather than snapshotting an empty list.
// Bounded: a read that never settles must not leave the composer stuck in "send-preparing", and one
// failed read must not sink the others (each read reports its own failure as a chip error).
const ATTACHMENT_WAIT_MS = 30_000;
// Resolves true when every read has settled, false when the deadline passed with a read still outstanding: the caller must not treat that as a finished read (the
// send used to go ahead without the file and then clear the composer, revoking the read that was still running, codex R92).
async function waitForAttachments(): Promise<boolean> {
    const deadline = Date.now() + ATTACHMENT_WAIT_MS;
    while (_attachmentReads.size && Date.now() < deadline) {
        await Promise.race([
            Promise.allSettled(Array.from(_attachmentReads)),
            new Promise(r => setTimeout(r, Math.max(0, deadline - Date.now()))),
        ]);
    }
    return _attachmentReads.size === 0;
}
function hasPendingAttachments(): boolean { return !!(_pendingImages.length || _pendingFiles.length || _attachmentReads.size); }
export function warnAttachmentSendBusy(): void {
    const strip = document.getElementById('img-strip');
    if (!strip || strip.querySelector('[data-attachment-send-status]')) return;
    const status = document.createElement('div'); status.className = 'file-chip media-warn-chip';
    status.dataset.attachmentSendStatus = 'busy'; status.setAttribute('role', 'status');
    status.textContent = 'Finish or stop the current response before sending attachments. Your draft and files are kept here.';
    strip.appendChild(status); strip.style.display = 'flex';
}
// Attachments whose read failed, per chat, until the next send takes them: the warning chip goes away when the send clears the
// composer, but the model and the transcript must still be told that the file did not arrive.
const _failedReads: { owner: string | null; text: string }[] = [];
export function takeAttachmentFailures(): string[] {
    const mine = _failedReads.filter(f => f.owner === _readerChat());
    for (const f of mine) _failedReads.splice(_failedReads.indexOf(f), 1);
    return mine.map(f => f.text);
}
// One read can fail on two paths (the reader's own rejection and the caller that awaited it): report it once.
const _reportedErrors = new WeakSet<object>();
function _showAttachmentWarning(text: string): void {
    const strip = document.getElementById('img-strip');
    if (!strip) return;
    const warning = document.createElement('div');
    warning.className = 'file-chip media-warn-chip';
    warning.setAttribute('role', 'alert');
    warning.textContent = text;
    strip.appendChild(warning);
    strip.style.display = 'flex';
}
// `owner`: the chat the file was chosen in. A read that fails after the reader moved to another chat belongs to the chat it was
// started in (its chip and its note to the model), not to the one that happens to be open when the failure arrives.
function _attachmentError(name: string, error: any, owner: string | null = _readerChat()): void {
    if (error && typeof error === 'object') { if (_reportedErrors.has(error)) return; _reportedErrors.add(error); }
    const text = `${name}: ${error?.message || 'Could not read attachment'}`;
    _failedReads.push({ owner, text });
    if (owner !== _readerChat() && owner) { _parkFor(owner).warnings.push(text); return; }   // shown when the reader comes back
    _showAttachmentWarning(text);
}
function _readAttachment(file: Blob, how: 'readAsText' | 'readAsDataURL'): Promise<string>;
function _readAttachment(file: Blob, how: 'readAsArrayBuffer'): Promise<ArrayBuffer>;
function _readAttachment(file: Blob, how: 'readAsText' | 'readAsDataURL' | 'readAsArrayBuffer'): Promise<any> {   // FileReader also works on Safari versions without Blob.text()/arrayBuffer()
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => reader.result !== null ? resolve(reader.result) : reject(new Error('Empty file reader result'));
        reader.onerror = () => reject(reader.error || new Error('Could not read file'));
        reader.onabort = () => reject(new Error('File reading cancelled'));
        try { reader[how](file); } catch (error) { reject(error); }
    });
}

type _Img = { mimeType: string; base64: string; name?: string; workspacePath?: string };
let _pendingImages: _Img[] = [];
let _pendingFiles: { name: string; mimeType: string; contentType: string; content: string; size: number; workspacePath?: string }[] = [];

// Vision APIs take PNG, JPEG, GIF and WebP. Other rasters (BMP, AVIF, ICO, HEIC, TIFF …) are decoded by the
// browser and re-encoded as PNG for the model; null when this browser cannot decode the format.
async function _rasterToPng(dataUrl: string): Promise<{ mimeType: string; base64: string } | null> {
    try {
        const img = new Image();
        img.src = dataUrl;
        await img.decode();
        const MAX = 2048, scale = Math.min(1, MAX / Math.max(img.naturalWidth, img.naturalHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
        canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
        canvas.getContext('2d')!.drawImage(img, 0, 0, canvas.width, canvas.height);
        const out = canvas.toDataURL('image/png');
        return out.startsWith('data:image/png') ? { mimeType: 'image/png', base64: out.slice(out.indexOf(',') + 1) } : null;
    } catch { return null; }
}

// ── File attachment helpers ───────────────────────────────────────────────────

const _TEXT_EXTS = new Set([
    'txt','log','md','mdx','csv','tsv','json','jsonc','yaml','yml','toml','ini','cfg','conf','env',
    'xml','svg','html','htm','css','scss','sass','less',
    'js','mjs','cjs','ts','tsx','jsx','vue','svelte',
    'py','pyw','rb','go','rs','java','cpp','cxx','cc','c','h','hpp','cs','php','swift',
    'kt','kts','scala','groovy','lua','dart','ex','exs','clj','cljs','hs','ml','r',
    'sh','bash','zsh','fish','ps1','bat','cmd',
    'sql','graphql','gql','prisma','tf','hcl',
    'dockerfile','makefile','gitignore','dockerignore','lock','cabal',
    'tex','rst','org','adoc','wiki',
]);

export const _LANG_MAP = {
    py:'python', pyw:'python', js:'javascript', mjs:'javascript', cjs:'javascript',
    ts:'typescript', tsx:'tsx', jsx:'jsx', vue:'vue', svelte:'svelte',
    rb:'ruby', go:'go', rs:'rust', java:'java', cpp:'cpp', cxx:'cpp', cc:'cpp',
    c:'c', h:'c', hpp:'cpp', cs:'csharp', php:'php', swift:'swift',
    kt:'kotlin', kts:'kotlin', scala:'scala', lua:'lua', dart:'dart', r:'r',
    sh:'bash', bash:'bash', zsh:'bash', fish:'fish', ps1:'powershell', bat:'batch',
    sql:'sql', html:'html', htm:'html', css:'css', scss:'scss', xml:'xml',
    json:'json', yaml:'yaml', yml:'yaml', toml:'toml', tf:'hcl',
    md:'markdown', tex:'latex', graphql:'graphql', prisma:'prisma',
};

export function _guessMime(ext: string): string { return mimeOfExt(ext); }

export function _fileIcon(mimeType: string, name: string): string {
    if (mimeType === 'application/pdf')    return '📄';
    if (mimeType.startsWith('image/'))     return '🖼️';
    if (mimeType.startsWith('audio/'))     return '🎵';
    if (mimeType.startsWith('video/'))     return '🎬';
    const ext = name.split('.').pop()?.toLowerCase() || '';
    if (ext === 'csv' || ext === 'tsv' || ['xlsx','xls','ods'].includes(ext)) return '📊';
    if (['pptx','ppt','odp'].includes(ext)) return '📽️';
    if (['docx','doc','odt','rtf'].includes(ext)) return '📄';
    if (['json','yaml','yml','toml','xml'].includes(ext)) return '{}';
    return '📝';
}

export function _fmtSz(n: number): string {
    return n >= 1048576 ? `${(n/1048576).toFixed(1)} MB`
         : n >= 1024    ? `${(n/1024).toFixed(0)} KB`
         : `${n} B`;
}

export function _audioFmt(mimeType: string): string {
    const m = { 'audio/mpeg':'mp3', 'audio/mp3':'mp3', 'audio/wav':'wav',
                'audio/ogg':'ogg', 'audio/flac':'flac', 'audio/mp4':'mp4',
                'audio/aac':'aac', 'audio/webm':'webm', 'audio/aiff':'aiff',
                'audio/x-wav':'wav', 'audio/wave':'wav', 'audio/x-aiff':'aiff', 'audio/x-flac':'flac' };
    return (m as Record<string, string>)[String(mimeType).split(';')[0].trim().toLowerCase()] || 'mp3';   // the type without its parameters: `audio/wav; codecs=1` is wav (U007)
}

function _addFileChip(att: any): void {
    const strip = document.getElementById('img-strip');
    if (!strip) return;
    const chip = document.createElement('div');
    chip.className = 'file-chip';
    chip.title = `${att.name} · ${_fmtSz(att.size)}`;
    const nameShort = att.name.length > 26 ? att.name.slice(0, 23) + '…' : att.name;
    const icon = document.createElement('span'); icon.className = 'file-chip-icon'; icon.textContent = _fileIcon(att.mimeType, att.name);
    const label = document.createElement('span'); label.className = 'file-chip-name'; label.textContent = nameShort;
    chip.append(icon, label);
    const rm = document.createElement('button');
    rm.className = 'img-remove-btn'; rm.textContent = '×'; rm.title = 'Remove';
    rm.onclick = () => {
        const i = _pendingFiles.indexOf(att);
        if (i >= 0) _pendingFiles.splice(i, 1);
        chip.remove();
        if (!strip.children.length) strip.style.display = 'none';
    };
    chip.appendChild(rm);
    strip.appendChild(chip);
    strip.style.display = 'flex';
}

/** Where an attachment is kept in the workspace: its own folder, so two files of one name never meet. */
const _attachmentWorkspacePath = (basename: string): string => `attachments/${Date.now()}-${Math.random().toString(36).slice(2, 10)}/${basename}`;

// ── Public API ────────────────────────────────────────────────────────────────

// Images go into the request as they are: the sum of what is waiting to be sent is bounded, or several large pictures made a request no provider takes (R55a-1).
const _MAX_PENDING_IMAGE_CHARS = 40_000_000;   // base64 characters, about 30 MB of pictures
export function addImageAttachment(mimeType: string, base64: string, extra: { name?: string; workspacePath?: string } = {}): boolean {   // false: refused
    if (_pendingImages.reduce((n, i) => n + i.base64.length, 0) + base64.length > _MAX_PENDING_IMAGE_CHARS) {
        _showAttachmentWarning(`${extra.name ?? 'This picture'} was not attached: ${_pendingImages.length ? 'the pictures waiting to be sent are already about 30 MB. Send them first, or remove one.' : `it is about ${Math.round(base64.length * 0.75 / 1048576)} MB and the limit is about 30 MB.`}`);
        return false;
    }
    const imgObj: _Img = { mimeType, base64, ...extra };
    _pendingImages.push(imgObj);
    const strip = document.getElementById('img-strip');
    if (!strip) return true;
    const wrap = document.createElement('div');
    wrap.className = 'img-thumb-wrap';
    const img = document.createElement('img');
    img.className = 'img-thumb'; img.alt = 'attachment';
    img.src = `data:${mimeType};base64,${base64}`;
    const removeBtn = document.createElement('button');
    removeBtn.className = 'img-remove-btn'; removeBtn.textContent = '×'; removeBtn.title = 'Remove';
    removeBtn.onclick = () => {
        const i = _pendingImages.indexOf(imgObj);
        if (i >= 0) _pendingImages.splice(i, 1);
        wrap.remove();
        if (!strip.children.length) strip.style.display = 'none';
    };
    wrap.append(img, removeBtn);
    strip.appendChild(wrap);
    strip.style.display = 'flex';
    return true;
}

// A read that is still running belongs to the chat it was started in. Leaving the chat parks its attachments
// (parkPendingAttachments), and a read in flight then survives: it finishes into that chat's parked set, so the
// file is there when the reader comes back. Anything else that empties the composer (a send, Clear) cancels it.
type _ReadMeta = { survives: boolean; read?: Promise<void>; name?: string; sink?: { images: _Img[]; files: any[] } | null };
type _ReadToken = Lease<_ReadMeta>;
// The sink is taken when the read starts (`sink` defaults to the one readAttachmentsInto has set for the reads its work starts): where a file goes was decided by what started it, not by what happens to be running when it finishes.
const _newRead = (owner: string | null, name: string, sink: { images: _Img[]; files: any[] } | null = _sink): _ReadToken => lease<_ReadMeta>('read', { chat: owner, meta: { survives: false, name, sink } });
const _readerChat = (): string | null => (globalThis as any).activeChatId ?? null;

// While a sink is set, files read by addFileAttachment / addWorkspaceAttachment are collected into it instead of the composer: the message
// editor reads the files it adds the same way and keeps them in its own list until Re-run.
let _sink: { images: _Img[]; files: any[] } | null = null;
export async function readAttachmentsInto(sink: { images: _Img[]; files: any[] }, work: () => Promise<unknown>): Promise<void> {
    // Every read `work` starts takes the sink in the synchronous part of its call; it is not set while the reads run, so two overlapping calls cannot
    // swap each other's files and a file chosen in the composer meanwhile goes to the composer.
    const prev = _sink; _sink = sink;
    let done: Promise<unknown>;
    try { done = work(); } finally { _sink = prev; }
    await done;
}

export function clearImageAttachments(): void {
    revokeLeases<_ReadMeta>('read', t => !t.meta.survives);
    _attachmentReads.clear();
    _pendingImages = [];
    _pendingFiles  = [];
    // Failure notes still waiting for the next send belong to the composer being emptied (a send has taken its own already).
    for (let i = _failedReads.length - 1; i >= 0; i--) if (_failedReads[i].owner === _readerChat()) _failedReads.splice(i, 1);
    const strip = document.getElementById('img-strip');
    if (strip) { strip.innerHTML = ''; strip.style.display = 'none'; }
}

// Pending attachments belong to the chat they were chosen in: switching chats parks them (in memory, per chat)
// and switching back puts the chips back, like the text draft. Before this the draft came back and the file
// did not, so a restored draft was sent without the attachment its author had chosen.
const _parkedAttachments = new Map<string, { images: _Img[]; files: typeof _pendingFiles; warnings: string[] }>();
export function parkPendingAttachments(chatId: string | null | undefined): void {
    if (!chatId) return;
    for (const t of liveLeases<_ReadMeta>('read')) if (t.chat === chatId) t.meta.survives = true;   // reads still running follow their chat
    // An entry that is still in the map was never restored (restore removes it): the chat was left again while its history
    // was loading. What is pending now was chosen in the meantime; the old selection stays and the new one joins it, instead
    // of replacing it or, with nothing pending, deleting it (codex report 8, cases 280/284).
    const prev = _parkedAttachments.get(chatId);
    const images = [...(prev?.images ?? []), ..._pendingImages], files = [...(prev?.files ?? []), ..._pendingFiles], warnings = [...(prev?.warnings ?? [])];
    if (images.length || files.length || warnings.length) _parkedAttachments.set(chatId, { images, files, warnings });
    else _parkedAttachments.delete(chatId);
}
/** Forget every parked attachment and cancel every read (Clear project: they belong to the project that is going). */
export function clearParkedAttachments(): void {
    _parkedAttachments.clear();
    _failedReads.length = 0;
    revokeLeases('read');
}
function _parkFor(chatId: string): { images: _Img[]; files: typeof _pendingFiles; warnings: string[] } {
    let p = _parkedAttachments.get(chatId);
    if (!p) { p = { images: [], files: [], warnings: [] }; _parkedAttachments.set(chatId, p); }
    return p;
}
export function restoreParkedAttachments(chatId: string | null | undefined): void {
    const parked = chatId ? _parkedAttachments.get(chatId) : null;
    if (!parked) return;
    _parkedAttachments.delete(chatId!);
    // A picture the pending budget refuses stays parked for the next return to this chat instead of being lost (R118-1).
    const refused = parked.images.filter(img => !addImageAttachment(img.mimeType, img.base64, { name: img.name, workspacePath: img.workspacePath }));
    if (refused.length) _parkFor(chatId!).images.push(...refused);
    for (const f of parked.files) restoreFileAttachment(f);
    for (const w of parked.warnings) _showAttachmentWarning(w);
}
// A read still running when the reader returns to its chat is waited for again and shown again, so a Send does not go out
// without a file the reader already chose (the file would otherwise turn up afterwards, attached to a later turn).
export function resumePendingReads(chatId: string | null | undefined): void {
    if (!chatId) return;
    const strip = document.getElementById('img-strip');
    for (const t of liveLeases<_ReadMeta>('read')) {
        const read = t.meta.read;
        if (t.chat !== chatId || !t.meta.survives || !read) continue;
        t.meta.survives = false;
        _attachmentReads.add(read);
        if (strip) {
            const chip = document.createElement('div');
            chip.className = 'file-chip attachment-loading'; chip.setAttribute('role', 'status');
            chip.textContent = `Reading ${t.meta.name ?? 'file'}…`;
            strip.appendChild(chip); strip.style.display = 'flex';
            void read.then(() => chip.remove(), () => chip.remove());
        }
    }
}

// Returns snapshots of the pending arrays for callers that need to read state
// (saveCheckpoint, agentSend) without exposing the mutable arrays directly.
export function getPendingAttachments(): {
    images: _Img[];
    files: { name: string; mimeType: string; contentType: string; content: string; size: number; workspacePath?: string }[];
} {
    return { images: [..._pendingImages], files: [..._pendingFiles] };
}

// Restores a saved attachment entry into pending state (used by rerunCheckpoint and
// _startEditUserMsg when replaying a turn with previously-attached files).
export function restoreFileAttachment(att: { name: string; mimeType: string; contentType: string; content: string; size: number; workspacePath?: string }): void {
    _pendingFiles.push(att);
    _addFileChip(att);
}

export function addFileAttachment(file: File, existingPath?: string, owner: string | null = _readerChat(), sink: { images: _Img[]; files: any[] } | null = _sink): Promise<void> {
    const token = _newRead(owner, file.name, sink);
    const strip = document.getElementById('img-strip');
    const loading = document.createElement('div');
    loading.className = 'file-chip attachment-loading'; loading.setAttribute('role', 'status');
    loading.textContent = `Reading ${file.name}…`;
    if (strip && owner === _readerChat()) { strip.appendChild(loading); strip.style.display = 'flex'; }
    const read = _loadFileAttachment(file, token, existingPath);
    token.meta.read = read;
    // A read of another chat's file (a second stage that starts after the reader left) must not hold this chat's Send: it is parked
    // with its chat and waited for again when the reader returns (codex 391).
    if (owner === _readerChat()) _attachmentReads.add(read); else token.meta.survives = true;
    // Attach a rejection handler even when the caller is an inline event handler.
    void read.then(() => { loading.remove(); _attachmentReads.delete(read); token.finish(); }, error => {
        loading.remove(); _attachmentReads.delete(read);
        // Reported here by the read's owner, or dropped because its composer was cleared: callers further out (the Select picker)
        // must not report the same error again against whatever chat is open now (codex 219/393).
        if (token.finish()) _attachmentError(file.name, error, token.chat);
        else if (error && typeof error === 'object') _reportedErrors.add(error);
    });
    return read;
}
// existingPath: the file already lives in the workspace there (Select mode), so no copy is written.
async function _loadFileAttachment(file: File, token: _ReadToken, existingPath?: string): Promise<void> {
    const name = file.name;
    const ext = name.split('.').pop()?.toLowerCase() || '';
    const mimeType = file.type && file.type !== 'application/octet-stream' ? file.type : _guessMime(ext);
    // An office file the browser reports as text/plain (renamed, odd registry) is still a document: its bytes are not text (R99-8).
    const isText = !docKindOfExt(ext) && (mimeType.startsWith('text/')
        || ['application/json','application/xml','application/javascript','application/typescript','application/yaml','image/svg+xml'].includes(mimeType)
        || _TEXT_EXTS.has(ext));
    const docExt = docKindOfExt(ext) ?? (!_TEXT_EXTS.has(ext) ? docKindOfMime(mimeType) : undefined);
    if (!isText && file.size > 25 * 1024 * 1024) throw new Error('Binary attachment exceeds the 25 MB limit');
    const current = () => token.valid();
    const _readEpoch = workspaceEpoch();   // the project this read began in: a write after Clear or Load is refused by the workspace
    let imageUrl: string | undefined, sendImage: { mimeType: string; base64: string } | undefined;
    if (mimeType.startsWith('image/') && mimeType !== 'image/svg+xml') {
        imageUrl = await _readAttachment(file, 'readAsDataURL');
        if (!current()) return;
        const base64 = imageUrl.slice(imageUrl.indexOf(',') + 1);
        sendImage = MODEL_IMAGE_MIMES.has(mimeType) ? { mimeType, base64 } : (await _rasterToPng(imageUrl)) ?? undefined;
        if (!current()) return;
    }
    // A raster the browser cannot decode (HEIC outside Safari, TIFF) is attached as a file instead: the model
    // is told its workspace path rather than receiving an image part the API would reject.
    if (imageUrl && sendImage) {
        const base64 = imageUrl.slice(imageUrl.indexOf(',') + 1);
        // Also store the image in the workspace, so tools can open it and the agent can move or
        // save it (as for other binary attachments); the model sees the pixels via the message.
        let workspacePath: string | undefined = existingPath;
        if (!existingPath && typeof agentWriteFile === 'function') {
            const basename = name.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..').pop() || 'image';
            workspacePath = _attachmentWorkspacePath(basename);
            try {
                await agentWriteFile(workspacePath, base64, 'base64', { epoch: _readEpoch });
                if (!current()) { await agentDeleteFile?.(workspacePath).catch(() => {}); return; }
            } catch { workspacePath = undefined; }
        }
        const extra = { name, ...(workspacePath ? { workspacePath } : {}) };
        if (token.meta.sink) token.meta.sink.images.push({ mimeType: sendImage.mimeType, base64: sendImage.base64, ...extra });
        else if (token.chat != null && token.chat !== _readerChat()) _parkFor(token.chat!).images.push({ mimeType: sendImage.mimeType, base64: sendImage.base64, ...extra });   // finished in another chat
        else if (!addImageAttachment(sendImage.mimeType, sendImage.base64, extra) && !existingPath && workspacePath) await agentDeleteFile?.(workspacePath).catch(() => {});   // refused: its workspace copy goes too
        return;
    }

    let content: string, contentType: string, original: string | null = null;
    if (isText) {
        // The same byte decoder as a Workspace upload: FileReader's text decoding read a Windows-1252 file with U+FFFD for its accents (D039).
        // A NUL in the bytes means it is not text for that decoder; FileReader then reads it as it always did.
        const head = file.size > 200_000 ? file.slice(0, 200_000, file.type) : file;
        content = decodeTextBytes(new Uint8Array(await _readAttachment(head, 'readAsArrayBuffer')), head !== file) ?? await _readAttachment(head, 'readAsText');
        contentType = 'text';
    } else {
        const url = await _readAttachment(file, 'readAsDataURL');
        content = url.slice(url.indexOf(',') + 1);
        original = content;
        if (docExt) {
            if (typeof extractDocumentText !== 'function') throw new Error('Document reader is not ready; try attaching again');
            content = await extractDocumentText(docExt === ext ? name : `${name}.${docExt}`, content);
            if (!content.trim()) throw new Error('No readable text in this document; image-only documents need OCR');
            contentType = 'text';
        } else contentType = 'binary';
    }
    if (!current()) return;
    if (contentType === 'text' && content.length > 50_000) {
        // Do not cut between the two halves of a surrogate pair: a lone high surrogate is malformed Unicode in the request.
        let cut = 50_000;
        const last = content.charCodeAt(cut - 1);
        if (last >= 0xd800 && last <= 0xdbff) cut--;
        content = content.slice(0, cut) + '\n…[truncated — showing first 50,000 characters]';
    }
    let workspacePath: string | undefined = existingPath;
    if (!existingPath && original && typeof agentWriteFile === 'function') {
        // Last path segment only, with dot-segments dropped, so a hostile name cannot leave attachments/.
        const basename = name.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..').pop() || 'attachment';
        workspacePath = _attachmentWorkspacePath(basename);
        if (!current()) return;   // composer was cleared while reading: don't write a file nothing references
        await agentWriteFile(workspacePath, original, 'base64', { epoch: _readEpoch });
        if (!current()) { await agentDeleteFile?.(workspacePath).catch(() => {}); return; }
    }
    const att = { name, mimeType, contentType, content, size: file.size, ...(workspacePath ? { workspacePath } : {}) };
    // The list the call was made for comes first (an edit dialog's own files must not be parked for, or shown in, the composer of whichever chat is open); a call with no chat is not parked under none.
    if (token.meta.sink) { token.meta.sink.files.push(att); return; }
    if (token.chat != null && token.chat !== _readerChat()) { _parkFor(token.chat).files.push(att); return; }   // finished in another chat
    _pendingFiles.push(att);
    _addFileChip(att);
}

let _chatDropZoneSetup = false;
export function setupChatDropZone(): void {
    if (_chatDropZoneSetup) return;
    const chatPanel = document.querySelector('#tab-content [data-panel="chat"]') as HTMLElement | null;
    const overlay   = document.getElementById('chat-drop-overlay');
    if (!chatPanel) return;
    _chatDropZoneSetup = true;

    chatPanel.addEventListener('dragover', e => {
        if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
        overlay?.classList.add('active');
    });
    chatPanel.addEventListener('dragleave', e => {
        if (e.relatedTarget && chatPanel.contains(e.relatedTarget as Node)) return;
        overlay?.classList.remove('active');
    });
    chatPanel.addEventListener('drop', e => {
        e.preventDefault();
        overlay?.classList.remove('active');
        addFiles(Array.from(e.dataTransfer?.files || []));
    });
}

// Every read of a drop or paste starts in the event, under the chat it was chosen in: one that waited for the one before it started
// after the reader had switched chats or cleared the composer, and attached to the wrong chat or came back (D036).
function addFiles(files: File[]): void {
    for (const file of files) void addFileAttachment(file).catch(() => {});
}

// Paste any file (image or otherwise) into the chat tab
document.addEventListener('paste', e => {
    const items = Array.from(e.clipboardData?.items || []).filter(i => i.kind === 'file');
    const fromItems = items.map(item => item.getAsFile()).filter((file): file is File => !!file);
    const files = fromItems.length ? fromItems : Array.from(e.clipboardData?.files || []);
    if (!files.length) return;
    const chatPanel = document.querySelector('#tab-content [data-panel="chat"]') as HTMLElement | null;
    if (!chatPanel?.classList.contains('active')) return;
    e.preventDefault();
    addFiles(files);
});

// ── Attach menu: Attach (device camera / photos) · Upload (any file) · Select (workspace file) ──
export function toggleAttachMenu(ev?: Event): void {
    ev?.stopPropagation();
    const menu = document.getElementById('attach-menu');
    if (!menu) return;
    menu.classList.toggle('open');
    menu.style.bottom = '';
    if (!menu.classList.contains('open') || menu.classList.contains('down')) return;
    // Open it above the composer's text field rather than over it (on a phone the field sits right above the button, and the menu hid
    // its top 44-65 px), when the screen has room for that.
    const input = document.getElementById('agent-input');
    const wrap = menu.parentElement;
    if (!input || !wrap) return;
    const wr = wrap.getBoundingClientRect(), ir = input.getBoundingClientRect();
    const bottom = wr.bottom - ir.top + 4;
    if (bottom > 48 && ir.top - menu.offsetHeight - 4 >= 0) menu.style.bottom = `${Math.round(bottom)}px`;
    // Keep it inside the screen sideways too (on a 280 px display it ran 31 px off the right edge).
    menu.style.left = '0px';
    const mr = menu.getBoundingClientRect();
    if (mr.right > innerWidth - 8) menu.style.left = `${Math.round(-(mr.right - (innerWidth - 8)))}px`;
    else if (mr.left < 8) menu.style.left = `${Math.round(8 - mr.left)}px`;
}
function closeAttachMenu(): void { document.getElementById('attach-menu')?.classList.remove('open'); }
document.addEventListener('click', e => {
    if (!(e.target as HTMLElement | null)?.closest?.('.attach-wrap')) closeAttachMenu();
});
document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    // Claim the key when the menu was open, so the global Escape (stop the reply) does not also act on it.
    if (document.getElementById('attach-menu')?.classList.contains('open')) e.preventDefault();
    closeAttachMenu();
});

// "Attach": the device's own attachment sheet (Photo Library / Take Photo / Files on phones).
export function attachFromDevice(): void { closeAttachMenu(); (document.getElementById('attach-device-input') as HTMLInputElement | null)?.click(); }
// "Upload": the plain file picker, every file type.
export function attachUpload(): void { closeAttachMenu(); (document.getElementById('attach-file-input') as HTMLInputElement | null)?.click(); }

// "Select": pick files that are already in the workspace (or the synced local folder).
// Resolves with the chosen paths, or [] when cancelled. Shared by the chat and the task dialog.
async function pickWorkspaceFiles(heading = 'Attach files from the workspace'): Promise<string[]> {
    if (typeof agentListFiles !== 'function') return [];
    let files: { name: string; size?: number }[] = [];
    try { files = await agentListFiles(); } catch { return []; }
    files = files.filter(f => !f.name.split('/').some(seg => seg.startsWith('.'))).sort((a, b) => a.name.localeCompare(b.name));

    return new Promise<string[]>(resolve => {
        const overlay = document.createElement('div');
        overlay.className = 'ws-pick-overlay';
        const box = document.createElement('div');
        box.className = 'ws-pick-box';
        const title = document.createElement('div');
        title.className = 'ws-pick-title'; title.textContent = heading;
        const filter = document.createElement('input');
        filter.className = 'settings-input'; filter.placeholder = 'Filter…'; filter.style.width = '100%';
        const list = document.createElement('div');
        list.className = 'ws-pick-list';
        const footer = document.createElement('div');
        footer.className = 'ws-pick-footer';
        const cancel = document.createElement('button');
        cancel.className = 'ws-action-btn'; cancel.textContent = 'Cancel';
        const ok = document.createElement('button');
        ok.className = 'ws-action-btn'; ok.textContent = 'Attach';
        footer.append(cancel, ok);
        box.append(title, filter, list, footer);
        overlay.appendChild(box);
        document.body.appendChild(overlay);

        const chosen = new Set<string>();
        const render = () => {
            const q = filter.value.trim().toLowerCase();
            list.innerHTML = '';
            const matching = files.filter(f => !q || f.name.toLowerCase().includes(q));
            const shown = matching.slice(0, 300);
            if (!shown.length) { list.textContent = files.length ? 'No matching files.' : 'The workspace has no files.'; return; }
            for (const f of shown) {
                const row = document.createElement('label');
                row.className = 'ws-pick-row';
                const cb = document.createElement('input');
                cb.type = 'checkbox'; cb.checked = chosen.has(f.name);
                cb.onchange = () => { cb.checked ? chosen.add(f.name) : chosen.delete(f.name); ok.textContent = chosen.size ? `Attach (${chosen.size})` : 'Attach'; };
                const nm = document.createElement('span');
                nm.textContent = f.name;
                row.append(cb, nm);
                if (typeof f.size === 'number') { const sz = document.createElement('span'); sz.className = 'ws-pick-size'; sz.textContent = _fmtSz(f.size); row.appendChild(sz); }
                list.appendChild(row);
            }
            if (matching.length > shown.length) {
                const more = document.createElement('div');
                more.className = 'ws-pick-size';
                more.textContent = `Showing ${shown.length} of ${matching.length} files. Type in the filter to find the others.`;
                list.appendChild(more);
            }
        };
        filter.oninput = render;
        render();
        const close = (result: string[]) => { overlay.remove(); resolve(result); };
        cancel.onclick = () => close([]);
        overlay.onclick = e => { if (e.target === overlay) close([]); };
        ok.onclick = () => close([...chosen]);
        // Enter in the filter attaches what is ticked, Escape closes the list (a keyboard could not finish it before).
        overlay.addEventListener('keydown', e => {
            if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close([]); }
            else if (e.key === 'Enter' && e.target === filter) { e.preventDefault(); close([...chosen]); }
        });
        filter.focus();
    });
}

export async function attachFromWorkspace(): Promise<void> {
    closeAttachMenu();
    const paths = await pickWorkspaceFiles();   // all reads start together, under the chat that picked them (as for a drop, D036)
    await Promise.all(paths.map(path => addWorkspaceAttachment(path).catch(e => _attachmentError(path, e))));
}

// Store an uploaded file in the workspace under attachments/ (as chat attachments are) and return its path.
const TASK_UPLOAD_MAX_BYTES = 100 * 1024 * 1024;
async function saveFileToWorkspace(file: File): Promise<string> {
    if (file.size > TASK_UPLOAD_MAX_BYTES) throw new Error(`${file.name} is ${(file.size / 1048576).toFixed(0)} MB; a task upload over ${TASK_UPLOAD_MAX_BYTES >> 20} MB is not stored (it is read whole into memory).`);   // ZE27b
    const url = await _readAttachment(file, 'readAsDataURL');
    const basename = file.name.replace(/\\/g, '/').split('/').filter(p => p && p !== '.' && p !== '..').pop() || 'attachment';
    const path = _attachmentWorkspacePath(basename);
    await agentWriteFile(path, url.slice(url.indexOf(',') + 1), 'base64');
    return path;
}

// Attach a file that is already in the workspace: same pipeline as an upload, no extra copy.
// mimeType: the type the file was attached with, when known (a checkpoint keeps it); the name's extension is only a guess.
export function addWorkspaceAttachment(path: string, mimeType?: string): Promise<void> {
    // The byte read is part of the attachment: it is owned by the chat the file was chosen in, and Clear/Send cancel it like any
    // other read. Before this only the later File read had a token, so a workspace read that failed after Clear still put its
    // warning in the fresh chat and its next request (codex report 8, case 219).
    const sink = _sink;   // the File read below starts after an await: it gets the sink this call started under
    const token = _newRead(_readerChat(), path, sink);
    const run = (async () => {
        let bytes: Uint8Array | ArrayBuffer;
        try { bytes = await agentReadFileBytes(path) as any; }
        catch (e) {
            const err = e && typeof e === 'object' ? e : new Error(String(e));
            if (token.finish()) _attachmentError(path, err, token.chat); else _reportedErrors.add(err);
            throw err;
        }
        if (!token.finish()) return;     // the File read below takes over with a lease of its own
        const name = path.split('/').pop() || path;
        const file = new File([bytes as BlobPart], name, { type: mimeType || _guessMime(name.split('.').pop()?.toLowerCase() || '') });
        await addFileAttachment(file, path, token.chat, sink);
    })();
    const settled = run.then(() => {}, () => {});
    token.meta.read = settled;
    _attachmentReads.add(settled);
    void settled.then(() => { _attachmentReads.delete(settled); token.finish(); });
    return run;
}

Object.assign(window, { toggleAttachMenu, attachFromDevice, attachUpload, attachFromWorkspace, addWorkspaceAttachment, pickWorkspaceFiles, saveFileToWorkspace });

Object.assign(window, { addImageAttachment, clearImageAttachments, parkPendingAttachments, restoreParkedAttachments, addFileAttachment, waitForAttachments, hasPendingAttachments, readAttachmentsInto, setupChatDropZone, restoreFileAttachment, getPendingAttachments, takeAttachmentFailures, resumePendingReads, _fileIcon, _audioFmt });
Object.assign(window, { clearParkedAttachments });   // workspace.ts reads it through an alias (w.clearParkedAttachments?.())
