// exec-sandbox-host.ts — FreeGent: the page's side of the exec sandbox.
//
// Agent code that runs in the browser (execute_code in JavaScript or Python, and the WASM bash
// shell with its node/js-eval/python commands) runs in one hidden <iframe sandbox="allow-scripts">.
// Without allow-same-origin the frame has an opaque origin: it can't read localStorage (typed API
// keys), IndexedDB (chats), the page's DOM, or the dev-server token, and the dev server refuses
// its requests. Workers it starts inherit that origin.
//
// The frame loads fg-exec-sandbox.js (exec-sandbox/entry.ts, bundled by dev-api.ts
// buildExecSandbox and served next to the app). The only things it can ask the page for are the
// workspace operations in WS_OPS — the same file access the agent's own tools have — and a
// proxied plain GET (_answerNet), the same network access fetch_url has, and a fixed public
// package cache whose keys and artifact hashes are validated before access.
//
// Not used headless: there execute_code runs through nativeExec.

import { setFrameDoc } from './frame-host.js';
import { normalizeWorkspacePath } from './path-norm.js';
import { checkFetchAllowed } from './fetch-allow.js';
import { secretEgressReason, noteSecrets } from './secret-egress.js';
import { combineSignals } from './abort.js';
import { activeAbortController } from './state.js';
import { execSandboxCspMeta } from './privacy.js';
import { readBytesCapped } from './read-capped.js';
import { workspaceEpoch, EXEC_TIMEOUT_MAX_MS } from './exec-limits.js';
import { bytesToText, base64ToBytes } from './shiro/utils/bytes.js';
import { isCredentialPath } from './secret-egress.js';

const LOAD_TIMEOUT_MS = 30_000;

// Largest workspace file (stored characters; base64 for binary files) copied into a JavaScript or
// Python run. Bash reads the workspace directly and has no limit.
export const EXEC_FILE_MAX_CHARS = 10_000_000;

let frame: HTMLIFrameElement | null = null;
let ready: Promise<void> | null = null;
let boot: { frame: HTMLIFrameElement; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout>; onReady: (e: MessageEvent) => void } | null = null;
let seq = 0;
const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: any; cleanup?: () => void; onProgress?: (message: string) => void; kind?: string; epoch?: number }>();
const eventListeners = new Map<string, Set<(data: any) => void>>();
// Calls already answered to their callers (aborted, timed out) whose code may still be running in the frame.
const abandoned = new Set<number>();
// Abandoned Bash calls. Bash writes the workspace as it runs (JavaScript and Python hand back their changes at the end, which an abandoned call's
// caller no longer applies), so while one of them may still be running, workspace writes from the frame are refused (codex R212).
const abandonedBash = new Set<number>();
const _WS_WRITES = new Set(['agentWriteFile', 'agentDeleteFile']);
const EXEC_WRITE_MAX_CHARS = 256 * 1024 * 1024;   // as the shell's own output bound (dd, tar): only an unbounded producer reaches it

// Workspace operations the frame may request (the page's bridged workspace functions).
const WS_OPS = new Set(['agentWriteFile', 'agentDeleteFile', 'agentListFiles', 'readWorkspaceFile']);

function _onMessage(e: MessageEvent): void {
    if (!frame || e.source !== frame.contentWindow) return;
    const d = e.data;
    if (!d || typeof d !== 'object') return;
    if (d.fg === 'load-error') {
        if (boot) resetSandbox('The execution sandbox script could not load; reload the page and check the connection');
    } else if (d.fg === 'progress') {
        if (typeof d.message === 'string') pending.get(d.id)?.onProgress?.(d.message);
    } else if (d.fg === 'reply') {
        const p = pending.get(d.id);
        if (!p) { abandoned.delete(d.id); abandonedBash.delete(d.id); return; }      // an abandoned call finished by itself
        pending.delete(d.id);
        clearTimeout(p.timer);
        p.cleanup?.();
        if (d.error !== undefined) p.reject(new Error(d.error)); else p.resolve(d.value);
        _restartIfOnlyAbandonedRemain();
    } else if (d.fg === 'ws') {
        void _answerWorkspace(d,frame.contentWindow!);
    } else if (d.fg === 'net') {
        void _answerNet(d,frame.contentWindow!);
    } else if (d.fg === 'net-check') {
        try { _requireRunning('network'); _vetNet(d); frame.contentWindow!.postMessage({ fg: 'net-reply', id: d.id }, '*'); }
        catch (err: any) { frame.contentWindow!.postMessage({ fg: 'net-reply', id: d.id, error: String(err?.message ?? err) }, '*'); }
    } else if (d.fg === 'package-cache') {
        void _answerPackageCache(d,frame.contentWindow!);
    } else if (d.fg === 'event') {
        for (const l of eventListeners.get(d.name) ?? []) l(d.data);
    }
}

// The frame is one long-lived page: a timer or listener that code left behind must not keep using the host's network or package cache once its call ended (S6).
// A Pyodide worker started through createSandboxedPyodideWorker is alive until it is terminated: its package installs (micropip, pyfetch) happen between calls, when nothing is pending.
let _pyWorkersLive = 0;
function _requireRunning(what: string): void {
    if (!pending.size && !_pyWorkersLive) throw new Error(`no command is running: ${what} is not available to the sandbox`);
}
// The path as the workspace will read it (`.env/`, `./.env`, `a/../.env` all name the same file); credential checks look at it and at the raw string.
// Windows drops trailing dots and spaces: `.env.` is `.env`. On Linux a real file named `.env.` is refused too: the guard takes the stricter reading.
function _wsNorm(path: string): string {
    const r = normalizeWorkspacePath(path);
    return (r.error ? path.replace(/\\/g, '/') : r.path).split('/').map(seg => seg.trim().replace(/[. ]+$/, '') || seg.trim()).filter(seg => seg && seg !== '.').join('/');
}
const _isCred = (path: unknown): boolean => typeof path === 'string' && (isCredentialPath(path) || isCredentialPath(_wsNorm(path)));

async function _answerWorkspace(d: any, target:Window): Promise<void> {
    const reply = (msg: any) => target.postMessage({ fg: 'ws-reply', id: d.id, ...msg }, '*');
    try {
        if (!WS_OPS.has(d.op) || !Array.isArray(d.args)) throw new Error(`workspace op not allowed: ${d.op}`);
        if (abandonedBash.size && _WS_WRITES.has(d.op)) throw new Error('the command was stopped (cancelled or timed out): its file changes are not applied');
        // The frame is one long-lived page: code it left behind (a timer, a patched prototype) must not keep reaching the workspace after its call ended. Reading needs a
        // call in flight, writing a bash call (the shell is the one that writes as it runs; JavaScript and Python hand their changes back at the end), and a write is made
        // for the project that call started in (security review 2026-12-05 H-1).
        if (!pending.size) throw new Error('no command is running: the workspace is not available to the sandbox');
        let epoch: number | undefined;
        if (_WS_WRITES.has(d.op)) {
            const calls = [...pending.values()].filter(p => p.kind === 'bash');
            if (!calls.length) throw new Error('no shell command is running: the sandbox cannot write the workspace');
            epoch = calls[calls.length - 1].epoch;
            const [path, content, encoding] = d.args;
            if (new Set(calls.map(p => p.epoch)).size > 1) throw new Error('shell commands of different projects are running: the sandbox cannot tell which one this write belongs to');   // (a write is checked against one project; harness security review)
            if (d.op === 'agentWriteFile' && typeof content === 'string' && content.length > EXEC_WRITE_MAX_CHARS) throw new Error(`workspace write of ${(content.length / 1048576).toFixed(0)} M characters refused: over the ${EXEC_WRITE_MAX_CHARS >> 20} M a single write may hold`);   // SB1
            if (typeof path !== 'string' || d.args.length > (d.op === 'agentWriteFile' ? 3 : 1) || (d.op === 'agentWriteFile' && (typeof content !== 'string' || (encoding != null && typeof encoding !== 'string'))))
                throw new Error(`workspace op ${d.op}: the arguments are not (path, content, encoding)`);
            if (_isCred(path)) throw new Error(`${path} holds credentials: a command in the sandbox cannot change it`);
        }
        // The shell's raw record read goes through the folder for local/ paths, as every other read does (codex R268).
        const fn = (globalThis as any)[d.op === 'readWorkspaceFile' ? 'readWorkspaceRecord' : d.op] ?? (globalThis as any)[d.op];
        if (typeof fn !== 'function') throw new Error(`workspace op unavailable: ${d.op}`);
        const value = await (_WS_WRITES.has(d.op)
            ? (d.op === 'agentWriteFile' ? fn(d.args[0], d.args[1], d.args[2] ?? null, { epoch }) : fn(d.args[0], { epoch }))
            : fn(...d.args));
        // A credential file the shell reads is remembered at once, so a request later in the same command (`curl -d @.env`) is checked against it (_vetNet; review of 0c7051f).
        if (!_WS_WRITES.has(d.op) && _isCred(d.args?.[0])) {   // by its normalised name too: `.env/` was read untracked (S6)
            // A local/ record from the synced folder arrives as base64: remember its text, not the encoding.
            const text = typeof value === 'string' ? value : typeof value?.content !== 'string' ? '' : value.encoding === 'base64' ? bytesToText(base64ToBytes(value.content)) : value.content;
            if (text) noteSecrets(d.args[0], text);
        }
        reply({ value });
    } catch (err: any) {
        reply({ error: String(err?.message ?? err) });
    }
}

async function _answerPackageCache(d:any, target:Window): Promise<void> {
    try {
        _requireRunning('the package cache');
        const {handlePackageCacheRequest} = await import('./shiro/wasi-packages.js');
        const value = await handlePackageCacheRequest(d.request);
        target.postMessage({fg:'package-cache-reply',id:d.id,value},'*',value instanceof ArrayBuffer ? [value] : []);
    } catch(error:any) {
        target.postMessage({fg:'package-cache-reply',id:d.id,error:String(error?.message ?? error)},'*');
    }
}

// Network fallback for the frame (exec-sandbox/net.ts). The frame fetches directly first; its
// requests carry Origin: null, so sites that don't allow cross-origin reads refuse them. For
// those it may ask the page for a plain GET, which goes through the same proxy as fetch_url's
// plain GETs: public HTTPS addresses only, no credentials or custom headers, the proxy's rate
// limit. The page never fetches the URL itself — that would carry the page's origin (and on the
// dev server its token) — and the frame never reaches the proxy directly: the CF Worker would
// have to accept Origin: null, which any site's sandboxed iframe can send.
const NET_TIMEOUT_MS = 30_000;
// Room for the largest pinned WASI package, Ruby at 34.3 MB: at 25 MB its download failed whenever the CDN's CORS refusal sent it this way (codex R213).
export const NET_MAX_BYTES = 48 * 1024 * 1024;

/** True when a request a page or sandbox composed names a server-key placeholder (`__fgsk__…`): the dev server substitutes the real key into it, so page code could use the key or probe which are configured. */
export function mentionsServerKey(url: unknown, headers?: unknown): boolean {
    const hit = (v: unknown) => { let t = String(v ?? ''); try { t = decodeURIComponent(t); } catch {} return /__fgsk__/i.test(t); };
    return hit(url) || Object.values((headers && typeof headers === 'object' ? headers : {}) as Record<string, unknown>).some(hit);
}

// What every request from sandboxed code must pass, whether the frame sends it directly (net-check, before it leaves) or asks the page to fetch it (net).
// A direct request reaches any site that allows every origin, so without this check a value read from /workspace/.env could be posted to one (ZE26a).
function _vetNet(d: any): void {
    const url = String(d.url ?? '');
    if (mentionsServerKey(url, d.headers)) throw new Error('a server-key placeholder cannot be used from sandboxed code');
    const denied = checkFetchAllowed(url);
    if (denied) throw new Error(denied);
    // A value the code read from a credential file leaves the way fetch_url would send it only when the request names that file (secret-egress.ts).
    const leak = secretEgressReason('sandbox fetch', `${url}\n${Object.entries(d.headers && typeof d.headers === 'object' ? d.headers : {}).map(([k, v]) => `${k}: ${v}`).join('\n')}\n${typeof d.body === 'string' ? d.body : ''}`, String((globalThis as any)._currentUserIntent ?? ''));
    if (leak) throw new Error(leak);
}

async function _answerNet(d: any, target:Window): Promise<void> {
    const reply = (msg: any, transfer: Transferable[] = []) =>
        target.postMessage({ fg: 'net-reply', id: d.id, ...msg }, '*', transfer);
    try {
        _requireRunning('the network');
        const url = String(d.url ?? '');
        if (!/^https?:\/\//i.test(url)) throw new Error('only http(s) URLs can be fetched');
        _vetNet(d);
        const proxy = typeof getEffectiveProxy === 'function' ? getEffectiveProxy() : '';
        if (!proxy) throw new Error('no fetch proxy is configured');
        const resp = await fetch(`${proxy}?url=${encodeURIComponent(url)}`, { signal: combineSignals(activeAbortController?.signal, NET_TIMEOUT_MS) });
        if (resp.headers.get('X-FG-Proxy-Error')) {
            const why = await resp.json().then(j => j?.error, () => '').catch(() => '');
            throw new Error(`the proxy refused this URL${why ? ` — ${why}` : ''}`);
        }
        // The proxy fetches with GET; for a HEAD only the headers are wanted, so the body is cancelled instead of downloaded (codex R214).
        if (d.method === 'HEAD') {
            resp.body?.cancel().catch(() => {});
            const body = new ArrayBuffer(0);
            reply({ value: { status: resp.status, contentType: resp.headers.get('Content-Type') ?? '', body } }, [body]);
            return;
        }
        // Counted while it is read: a response without a Content-Length, or with a wrong one, was held in full before the cap looked at it (night exploration D036).
        const read = await readBytesCapped(resp, NET_MAX_BYTES, () => new Error(`response is larger than ${NET_MAX_BYTES >> 20} MB`));
        const body = read.buffer.byteLength === read.byteLength ? read.buffer as ArrayBuffer : read.slice().buffer as ArrayBuffer;
        reply({ value: { status: resp.status, contentType: resp.headers.get('Content-Type') ?? '', body } }, [body]);
    } catch (err: any) {
        reply({ error: String(err?.message ?? err) });
    }
}

function sandboxScriptUrl(): string {
    return new URL('fg-exec-sandbox.js', document.baseURI).href;
}

// The CSP the current frame was made with. The policy is fixed when the frame loads, so a frame made at Routed kept running without the
// Local-privacy CSP after the level was switched (codex R304, P1): the next call after a change of level gets a new frame.
let _frameCsp = '';
function _ensureFrame(): Promise<void> {
    if (ready && execSandboxCspMeta() !== _frameCsp && !pending.size) resetSandbox('the privacy level changed; the code sandbox was restarted with its rules');
    if (ready) return ready;
    _frameCsp = execSandboxCspMeta();
    window.addEventListener('message', _onMessage);
    frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.style.cssText = 'position:absolute;width:0;height:0;border:0;visibility:hidden';
    const src = sandboxScriptUrl().replace(/"/g, '&quot;');
    const srcdoc = (retry: boolean) => `<!DOCTYPE html><html><head><meta charset="utf-8">${_frameCsp}<script src="${src}" onerror="parent.postMessage({fg:'load-error'},'*')"></script></head><body><!--${retry ? 'retry' : 'first'}--></body></html>`;
    setFrameDoc(frame, srcdoc(false));
    const ownedFrame = frame;
    ready = new Promise<void>((resolve, reject) => {
        const onReady = (e: MessageEvent) => {
            if (e.source !== ownedFrame.contentWindow || e.data?.fg !== 'ready') return;
            window.removeEventListener('message', onReady);
            clearTimeout(timer);
            if (boot?.frame === ownedFrame) boot = null;
            resolve();
        };
        // A script request that neither loads nor errors (slow, cached-stale or stalled fetch on
        // older browsers) hung chats for the whole timeout. Reload the frame once before giving
        // up, and say which script and browser it was so the log shows the cause.
        let retried = false;
        const arm = () => setTimeout(() => {
            if (boot?.frame !== ownedFrame) return;
            if (!retried) {
                retried = true;
                setFrameDoc(ownedFrame, srcdoc(true));
                timer = arm(); boot.timer = timer;
                return;
            }
            resetSandbox(`The code sandbox did not load within ${(LOAD_TIMEOUT_MS * 2) / 1000} seconds (tried twice; script ${sandboxScriptUrl()}; ${navigator.userAgent}). Continue without execute_code: use read_file, write_file and the other tools.`);
        }, LOAD_TIMEOUT_MS);
        let timer = arm();
        boot = { frame: ownedFrame, reject, timer, onReady };
        window.addEventListener('message', onReady);
    });
    document.body.appendChild(frame);
    return ready;
}

// Whether the running frame was made under a different network policy than the current privacy level asks for.
export function sandboxPolicyStale(): boolean { return !!ready && execSandboxCspMeta() !== _frameCsp; }

export function sandboxBusy(): boolean { return !!boot || pending.size > 0; }

// Tear the frame down (stuck code, or a fresh start). Pending calls fail; the next call reloads it.
export function resetSandbox(reason = 'the code sandbox was reset', errorName = 'Error'): void {
    _pyWorkersLive = 0;   // the frame and the Python worker in it are gone
    const error = new Error(reason); error.name = errorName;
    if (boot) {
        const loading = boot; boot = null;
        clearTimeout(loading.timer);
        window.removeEventListener('message', loading.onReady);
        loading.reject(error);
    }
    for (const [, p] of pending) { clearTimeout(p.timer); p.cleanup?.(); p.reject(error); }
    pending.clear();
    abandoned.clear();
    abandonedBash.clear();
    frame?.remove();
    frame = null;
    ready = null;
    window.removeEventListener('message', _onMessage);
    // Last, with the frame gone: the Python worker lived in it, so this is a restart, not a worker failure (it was reported as one, and one endless JS loop left Python
    // "unavailable (it failed to load)" for the session). The listener starts a new worker, which needs the new frame, so the old state must be cleared first.
    for (const l of [...(eventListeners.get('py-reset') ?? [])]) l(reason);   // a copy: the listener starts a worker, which adds a listener
}

// One call ends early (Stop, its own timeout). The frame is shared, so only that call is rejected, and the others keep running. The
// code of the ended call cannot be interrupted individually, so the frame is restarted once nothing else is waiting on it: at once
// when this was the last call (as before), otherwise when the last of the others has finished.
function _detach(id: number, error: Error): void {
    const p = pending.get(id);
    if (!p) return;
    pending.delete(id);
    clearTimeout(p.timer);
    p.cleanup?.();
    p.reject(error);
    abandoned.add(id);
    if (p.kind === 'bash') {
        // The refusal cannot tell this call's writes from another Bash call's: with one still running, the frame restarts now and that call
        // fails with the reason; with only JavaScript or Python left, they keep running and only workspace writes are refused.
        if ([...pending.values()].some(o => o.kind === 'bash')) { resetSandbox(`${error.message} (another bash command in the same sandbox was ended with it; run it again)`, error.name); return; }
        abandonedBash.add(id);
    }
    _restartIfOnlyAbandonedRemain(error);
}
function _restartIfOnlyAbandonedRemain(why?: Error): void {
    if (pending.size === 0 && abandoned.size > 0) resetSandbox(why?.message ?? 'the code sandbox was restarted to stop a call that was cancelled', why?.name ?? 'Error');
}

export async function sandboxCall(kind: string, payload: Record<string, any> = {}, timeoutMs = 0, onProgress?: (message: string) => void, signal?: AbortSignal): Promise<any> {
    const cancelled = () => { const error = new Error('Execution cancelled'); error.name = 'AbortError'; return error; };
    if (signal?.aborted) throw cancelled();
    const start = _ensureFrame();
    if (signal) await new Promise<void>((resolve, reject) => {
        // Still waiting for the frame to load: only this caller leaves; others waiting for the same load keep it.
        const abort = () => { cleanup(); reject(cancelled()); };
        const cleanup = () => signal.removeEventListener('abort', abort);
        signal.addEventListener('abort', abort, { once: true });
        start.then(() => { cleanup(); resolve(); }, error => { cleanup(); reject(error); });
        if (signal.aborted) abort();
    });
    else await start;
    if (signal?.aborted) throw cancelled();
    const id = ++seq;
    const epoch = workspaceEpoch();   // the project this call was started in: its writes are refused once the project is cleared or replaced
    return new Promise((resolve, reject) => {
        // A call with no limit of its own still ends: the longest limit any caller may ask for, and a minute over, so one stuck call cannot hold a turn for ever (R42c-6).
        const limitMs = timeoutMs > 0 ? timeoutMs : EXEC_TIMEOUT_MAX_MS + 60_000;
        const timer = setTimeout(() => _detach(id, new Error(`timed out after ${Math.round(limitMs / 1000)} s — the code sandbox was restarted`)), limitMs);
        const abort = () => _detach(id, cancelled());
        const cleanup = () => signal?.removeEventListener('abort', abort);
        pending.set(id, { resolve, reject, timer, cleanup, onProgress, kind, epoch });
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) { abort(); return; }
        try { frame!.contentWindow!.postMessage({ fg: 'call', id, kind, ...payload }, '*'); }
        catch (error) { pending.delete(id); clearTimeout(timer); cleanup(); reject(error); }
    });
}

function _on(name: string, fn: (data: any) => void): () => void {
    if (!eventListeners.has(name)) eventListeners.set(name, new Set());
    eventListeners.get(name)!.add(fn);
    return () => eventListeners.get(name)!.delete(fn);
}

// A Worker-shaped handle for the Pyodide worker running inside the sandbox, so config.ts keeps
// its postMessage / onmessage / onerror code.
export function createSandboxedPyodideWorker(): { postMessage(msg: any): void; onmessage: ((e: { data: any }) => void) | null; onerror: ((e: any) => void) | null; terminate(): void } {
    const handle: any = { onmessage: null, onerror: null };
    _pyWorkersLive++; let _counted = true;
    const offMsg = _on('py', data => handle.onmessage?.({ data }));
    const offErr = _on('py-error', message => handle.onerror?.({ message }));
    const offReset = _on('py-reset', message => handle.onerror?.({ message, reset: true }));
    const started = sandboxCall('py-start').catch(err => { handle.onerror?.({ message: String(err?.message ?? err) }); });
    handle.postMessage = (msg: any) => { void started.then(() => sandboxCall('py-post', { msg })).catch(err => handle.onerror?.({ message: String(err?.message ?? err) })); };
    // Sent at once, not after `started`: a replacement worker's py-start is issued right after this, and the frame must see the stop first
    // (chained, the stop arrived second and ended the new worker, so Python never became ready again after Stop).
    handle.terminate = () => { if (_counted) { _counted = false; _pyWorkersLive = Math.max(0, _pyWorkersLive - 1); } offMsg(); offErr(); offReset(); void sandboxCall('py-stop').catch(() => {}); };
    return handle;
}
