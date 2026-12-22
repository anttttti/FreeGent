// fg-tui.tsx — interactive TUI entry point for FreeGent.
// Run with:  npx tsx fg-tui.tsx [--provider openai] [--model gpt-4o] ...
//
// Boots the same agent core as fg-run.ts (via headless-runner side effects),
// installs a TUI placeholder factory, then enters an interactive Ink session.

// bootstrap-jsdom MUST be the first import: it sets globalThis.window = dom.window
// before any other module body runs. headless-runner re-exports dom for us.
import './tui/tui-env.js';
import { detectProviderEnv, loadDotenv } from './dotenv.js';
import { setup, dom, saveProfile, PROFILE_PATH, listWorkspaceSessions, resumeSession, recentWorkspaceInputs } from './headless-runner.js';
import { isCacheCapable, oaiEndpoint, _markFlatCooldown } from './models/model-router.js';
import { installPassHeader, installPrivacyGuard, tuiRouted } from './proxy.js';
import { parsePrivacyLevel } from './privacy.js';
import { loadCfWorkerKeys, getDefaultMainModelList } from './config.js';
import { findLocalModel, useLocalModel, type LocalSearch } from './tui/tui-local-model.js';
import { KEYS } from './storage-keys.js';
import { THINKING_LEVELS, isThinkingLevel } from './settings-defs.js';
export { listWorkspaceSessions, resumeSession };
import { makeTuiPlaceholder } from './tui/tui-placeholder.js';
import * as Store from './tui/tui-store.js';
import { createMouseSplitter } from './mouse-input.js';
import { takeSnapshot, restoreSnapshot, dropSnapshot, type Snapshot } from './tui/tui-checkpoint.js';
import { tmpdir } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { join as joinPath } from 'node:path';
import { rmSync, readFileSync, mkdtempSync } from 'node:fs';
import { startGoal, resumeGoal, stopGoal, loadGoal, clearGoal, describeGoal, parseGoalCommand, GOAL_PATH, type GoalHost } from './goal.js';
import { claimJob, jobRefusal } from './job.js';
import { workspaceEpoch } from './exec-limits.js';
import { startLoopWatch, stallAnnouncer } from './loop-watch.js';
import { logAppend, defaultLogPath, rotateLog } from './safe-log.js';
import { aiBusy, setAiJob, activeChatId, setSoftStopPending, setActiveAbortController, setAgentStreaming, activeAbortController } from './state.js';
import { setChatHistory, getChatHistory, chatSession } from './chat-history.js';
import { stripInjected } from './history-util.js';
import { typedText, setPast } from './tui/tui-input-history.js';
import { inputLogPath, loadInputLog } from './tui/tui-input-log.js';
import { _stripTerminal } from './turn-protocol.js';
import React from 'react';
import { render } from 'ink';
import { Transform } from 'node:stream';
import { TuiApp } from './tui/tui-app.js';
import { setApprovalHandler } from './tools.js';
import { killRunningNative } from './native-running.js';
import { registry } from './session-registry.js';

// ── Mouse support ─────────────────────────────────────────────────────────────
// X10 mouse protocol: ESC [ ? 1000 h enables click events.
// The terminal sends ESC [ M <btn+32> <col+32> <row+32> (6 bytes) on each press.
// We filter these out of stdin before Ink's keypress parser sees them, then
// dispatch to a handler registered by tui-app.

let _mouseHandler:       ((row: number, col: number) => void)          | null = null;
let _scrollHandler:      ((row: number, col: number, dir: 1|-1) => void) | null = null;
let _heartbeatInterval:  ReturnType<typeof setInterval> | null = null;
let _stopLoopWatch:      (() => void) | null = null;
export function setMouseHandler (fn: (row: number, col: number) => void): void          { _mouseHandler  = fn; }
export function setScrollHandler(fn: (row: number, col: number, dir: 1|-1) => void): void { _scrollHandler = fn; }

// Transform that strips X10 mouse events from the byte stream before Ink reads (mouse-input.ts holds a report that arrives in two
// reads until it is complete). Non-mouse bytes pass through unchanged.
const _mouse = createMouseSplitter((r, c) => _mouseHandler?.(r, c), (r, c, d) => _scrollHandler?.(r, c, d));
let _mouseHoldTimer: ReturnType<typeof setTimeout> | null = null;
const stdinFilter = new Transform({
    transform(chunk: Buffer, _enc, cb) {
        if (_mouseHoldTimer) { clearTimeout(_mouseHoldTimer); _mouseHoldTimer = null; }
        const out = _mouse.write(chunk);
        if (_mouse.pending()) {
            // A bare Escape (or a cut report that never finishes) goes to Ink after a moment.
            _mouseHoldTimer = setTimeout(() => { _mouseHoldTimer = null; const rest = _mouse.flush(); if (rest.length) stdinFilter.push(rest); }, _mouse.holdMs());
            (_mouseHoldTimer as any).unref?.();
        }
        cb(null, out.length ? out : undefined);
    },
});
// Mirror TTY identity + socket lifecycle methods so Ink treats the filtered
// stream identically to the real stdin.
(stdinFilter as any).isTTY      = process.stdin.isTTY;
(stdinFilter as any).setRawMode = (on: boolean) => { process.stdin.setRawMode?.(on); return stdinFilter; };
(stdinFilter as any).ref        = () => { (process.stdin as any).ref?.();   return stdinFilter; };
(stdinFilter as any).unref      = () => { (process.stdin as any).unref?.(); return stdinFilter; };
process.stdin.pipe(stdinFilter);

// Parse CLI flags
const args  = process.argv.slice(2);
// `--prompt` with no message ends here with a reason, as the pipeline form does (bin/route.mjs): it booted an empty chat with no hint.
{ const i = args.indexOf('--prompt'); if (i >= 0 && (i + 1 >= args.length || args[i + 1].startsWith('--'))) { process.stderr.write('freegent: --prompt needs a message\n'); process.exit(2); } }
const _flag = (name: string, fallback = '') => {
    const idx = args.indexOf(name);
    // The next word is the value unless it is another option (`--model --yolo` used to set the model to "--yolo" and turn YOLO on). It then falls back to the environment, where fg-run.ts's _arg refuses with an error.
    if (idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--')) return args[idx + 1];
    const envKey = `FREEWORKER_${name.replace(/^--/, '').toUpperCase().replace(/-/g, '_')}`;
    return process.env[envKey] ?? fallback;
};

// Auto-detect provider and API key from standard env var names when
// FREEWORKER_PROVIDER / FREEWORKER_API_KEY are not explicitly set.
// Priority: CLI flag > FREEWORKER_* env > standard key names in .env.
loadDotenv();   // before detection: setup() loads it too, but by then the provider and key below were already chosen without the .env keys (codex R1080)
const _detected = detectProviderEnv(process.env, _flag('--provider'));

// --resume detection: flag may be bare (no value → resume most recent) or carry an ID.
const _resumeIdx = args.indexOf('--resume');
const _resumeId  = _resumeIdx >= 0 && args[_resumeIdx + 1] && !args[_resumeIdx + 1].startsWith('--')
    ? args[_resumeIdx + 1] : '';
// True when --resume is present at all (with or without an explicit ID).
const _resumeRequested = _resumeIdx >= 0 || !!process.env.FREEWORKER_RESUME;

const opts = {
    provider:        _flag('--provider') || _detected?.provider || 'openai',
    model:           _flag('--model'),
    apiKey:          _flag('--api-key') || _detected?.apiKey || '',
    apiUrl:          _flag('--api-url'),
    workspaceRoot:   _flag('--workspace', process.cwd()),
    logFile:         _flag('--log-file', defaultLogPath('fg-tui.log')),
    mainRole:        _flag('--role', ''),
    harness:         '',   // not a benchmark run: setup()'s default 'freegent' would rotate this log a second time (the lines of main() before it went to .prev) and set the utility model to none (ZE13)
    // Passed to setup() only when an explicit ID was given; bare --resume is resolved in main().
    resumeSessionId: _resumeId,
};

// --prompt "text": send one message immediately after the TUI boots.
const initialPrompt = _flag('--prompt');

// --privacy routed|provider|local is Settings → Privacy of the WebUI; --developer-key (or --developer_key) is its Developer key. Routed with the
// key sends the requests through the Worker (proxy.ts tuiRouted). Both are set in main() after setup(), so they beat the saved profile.
const _privacyArg = _flag('--privacy');
const _privacy    = parsePrivacyLevel(_privacyArg) ?? '';
const _devKey     = _flag('--developer-key') || _flag('--developer_key');
// --detect-local: the model server on this machine (a named --api-url, else vLLM, Ollama, LM Studio or llama.cpp on their usual ports) is the first model of this run only.
const _detectLocal = args.some((a, i) => a === '--detect-local' && args[i - 1] !== '--prompt');   // not the text of --prompt
if (args.includes('--api-key'))
    process.stderr.write('freegent: --api-key puts the key in the process list where other users of this machine can read it; prefer the environment, ./.env or ~/.config/freegent/credentials.\n');
if (args.some((a, i) => (a === '--help' || a === '-h') && args[i - 1] !== '--prompt' && args[i - 1] !== '-p')) { const { HELP } = await import('./bin/route.mjs'); console.log(HELP); process.exit(0); }   // first: a bad --privacy beside it must not hide the help; not the text of --prompt
if (_privacyArg && !_privacy) { process.stderr.write(`freegent: --privacy takes routed, provider or local, not "${_privacyArg}".\n`); process.exit(2); }
// --thinking-level is the Thinking select of the WebUI's toolbar (`/thinking` and Settings change it later): default sends no thinking field, off turns thinking off,
// the others are effort levels. It is set in main() after setup(), so it beats the saved profile, and it is saved with the profile like the other settings.
// A bare --thinking-level is refused even when FREEWORKER_THINKING_LEVEL is set (_flag would hand back the variable).
const _tIdx = args.indexOf('--thinking-level'), _tNext = args[_tIdx + 1];
const _thinkingArg = _tIdx >= 0 ? (_tNext && !_tNext.startsWith('--') ? _tNext : '') : _flag('--thinking-level');
if ((_thinkingArg || _tIdx >= 0) && !isThinkingLevel(_thinkingArg)) { process.stderr.write(`freegent: --thinking-level takes ${THINKING_LEVELS.join(', ')}, not "${_thinkingArg}".\n`); process.exit(2); }
if (!process.stdin.isTTY || !process.stdout.isTTY) { process.stderr.write('freegent: the terminal UI needs an interactive terminal. For one request from a script use `freegent -p "…"`.\n'); process.exit(2); }   // Ink would die on raw mode with a stack trace
if (args.includes('--developer-key') || args.includes('--developer_key'))
    process.stderr.write('freegent: --developer-key puts the key in the process list where other users of this machine can read it; prefer the FREEWORKER_DEVELOPER_KEY variable (also in ./.env or ~/.config/freegent/credentials).\n');
dom.window._fgTui = true;   // before setup(): the privacy level is the saved one in the TUI (privacy.ts), not always Routed as in other headless runs

// The privacy level and the Developer key, then what the WebUI installs at load: the Developer key header and the privacy guard on fetch, and the
// Worker's key list when the requests go through it. The code calls the bare fetch, which in Node is not the DOM window's.
// The terminal asks before a tool the Tool approval setting covers (/approval, Settings → Agent): without this handler nothing here asks.
// --yolo or --dangerously-skip-permissions (as in other coding agents) answers every question with Allow for this run; `/approval <level>` ends that.
(dom.window as any)._fgYolo = args.some((a, i) => (a === '--yolo' || a === '--dangerously-skip-permissions') && args[i - 1] !== '--prompt');   // not the text of --prompt
setApprovalHandler(req => (dom.window as any)._fgYolo ? Promise.resolve('once') : Store.askToolApproval(req), Store.dismissToolApproval);

function _applyRouting(): void {
    const ls = dom.window.localStorage;
    if (_privacy) ls.setItem(KEYS.PRIVACY_LEVEL, _privacy);
    if (_devKey)  ls.setItem(KEYS.DEV_KEY, _devKey);
    installPassHeader();
    installPrivacyGuard();
    globalThis.fetch = (dom.window as any).fetch;
    if (_privacy === 'routed' && !tuiRouted())
        Store.addNotice('_Privacy is Routed, but without a Developer key the Worker will not serve a terminal: requests go to the providers directly. Start with `--developer-key` or `FREEWORKER_DEVELOPER_KEY`._');
    loadCfWorkerKeys().catch(() => {});   // not awaited, as in the page: a slow Worker must not hold up the first screen
}

// Install the TUI placeholder factory persistently — every call to
// createResponsePlaceholder() from llm-loops will produce a TUI handle
// that drives tui-store instead of the DOM.
function _tuiFactory() { return makeTuiPlaceholder(); }
dom.window.createResponsePlaceholder = _tuiFactory;
(globalThis as any).createResponsePlaceholder = _tuiFactory;

// Bridge: browser-side prompt-suggest.ts calls this global to push a suggestion
// into the TUI store so InputLine can render it as ghost text.
dom.window._tuiSetPromptSuggestion = (text: string) => Store.setPromptSuggestion(text ?? '');

// Bridge: mirror the JSDOM msg-queue into tui-store so the Ink queue panel re-renders.
function _syncQueue() {
    const items = (dom.window.msgQueue as any)?.getAll() ?? [];
    Store.setQueue([...items]);
}
// Subscribe after agent-core loads (it sets window.msgQueue).
// Use a short defer so the module wiring completes first.
setTimeout(() => {
    (dom.window.msgQueue as any)?.subscribe(_syncQueue);
    _syncQueue();  // initial sync
}, 0);

// Hook called by agent-core's _processQueue when a queued message is about to be sent.
// Adds the user message to the TUI event log at the moment of actual dispatch.
dom.window._onQueueDequeue = async (msg: { text: string }) => {
    await _takeCheckpoint(msg.text);
    Store.addUserMessage(msg.text);
};

// ── Checkpoints: Rewind and Rerun ──────────────────────────────────────────────
// Before each message: where the history stood and a copy of the workspace's files (tui-checkpoint.ts). The turn that answers the message
// carries that as its origin (tui-store.ts TurnOrigin), which is what the Rewind and Rerun buttons of a turn, and a step's Rerun, go back to.
// The conversation can always be taken back; the workspace copies are kept for the last few messages only, in a temporary folder.
const _CKPT_KEEP = 10;
let _ckptDir = '';
const _ckptStore = (): string => _ckptDir ||= mkdtempSync(joinPath(tmpdir(), 'fg-tui-ckpt-'));   // made at the first message, not at start-up: --help and a bad argument left one behind each time (U5). A fresh private folder: a name that others can guess (the pid) could be a symlink planted beforehand (ZE35 SM-3)
interface Ckpt { id: number; snap: Snapshot | null; historyLen: number }
const _ckpts: Ckpt[] = [];
let _ckptSeq = 0;
function _modelLabel(): string {
    try { const spec: string = (dom.window as any).getActiveMainModelList?.()?.[0] ?? ''; return spec.replace('|', ' · '); } catch { return ''; }
}
async function _takeCheckpoint(text?: string): Promise<void> {
    const historyLen = getChatHistory().length;   // before the awaits: the history as the message found it
    const id = ++_ckptSeq;
    // Entered in id order before the copy is made: two overlapping checkpoints must not swap places, or the oldest one kept is the wrong one.
    const ck: Ckpt = { id, snap: null, historyLen };
    _ckpts.push(ck);
    while (_ckpts.length > _CKPT_KEEP) { const old = _ckpts.shift()!; if (old.snap) void dropSnapshot(old.snap); }
    try { ck.snap = await takeSnapshot(opts.workspaceRoot, _ckptStore(), String(id)); } catch { /* no workspace copy: the conversation can still be taken back */ }
    if (!_ckpts.includes(ck) && ck.snap) void dropSnapshot(ck.snap);   // evicted while its copy was being made
    // A turn the person did not start (a /goal turn) has a copy of the files but no message to rewind to or rerun.
    if (text !== undefined) Store.setNextTurnOrigin({ text, historyLen, ckptId: id, model: _modelLabel() });
}
const _dropCheckpoints = () => { if (!_ckptDir) return; try { rmSync(_ckptDir, { recursive: true, force: true }); } catch {} };

// Wire up sendMessage for use by the Ink input handler.
// Called once per user message; agent state is preserved across turns via
// the in-memory history.
// A session starts out named after its folder and start time. Like the WebUI, name it from its first message:
// the first words at once, then a short title from the utility model.
async function _nameSession(text: string): Promise<void> {
    const g = globalThis as any;
    const id = g.activeChatId;
    if (!id || text.startsWith('/') || g.getChatHistory?.().length) return;
    const list = g.getChatList?.() ?? [];
    if (!list.some((c: any) => c.id === id)) {   // the session row lives in SQLite; setChatName edits the list entry
        const now = Date.now();
        g.saveChatList?.([...list, { id, name: 'New Chat', createdAt: now, lastAt: now }]);
    }
    g.autoNameChat?.(id, text)?.catch?.(() => {});
}

// Sends the TUI has started and not finished: counted from the call, before the turn itself exists, so the status does
// not read "ready" during the naming and prelude work that runs first.
let _sendsActive = 0;

/** A reply (or a send that is about to start one) is in flight. Things that replace the open conversation must not run now. */
export function isTurnBusy(): boolean {
    const turns = (globalThis as any).turnsInFlight?.() ?? 0;
    return _sendsActive > 0 || turns > 0 || aiBusy();
}
// The status line and the input queue follow this, not whichever local notice happened to finish last.
Store.setBusyProbe(isTurnBusy);

/** Put the workspace back to the copy taken before a turn's message (if it is still kept) and say what came of it. */
async function _restoreTurnWorkspace(o: Store.TurnOrigin): Promise<string> {
    const ck = _ckpts.find(c => c.id === o.ckptId);
    if (!ck) return 'the workspace was not restored (its copy is gone)';
    if (!ck.snap) return 'the workspace was not restored (it could not be copied)';
    try {
        const r = await restoreSnapshot(opts.workspaceRoot, ck.snap);
        return `${r.restored.length} file${r.restored.length === 1 ? '' : 's'} restored, ${r.removed.length} removed`
            + (r.createdNotRemoved ? '; the workspace has too many files to find the ones the reply created, so those were left' : '')
            + (r.kept ? `; ${r.kept} file${r.kept === 1 ? '' : 's'} that are not in the copy were not removed (they are older than it)` : '')
            + (r.ignoreRulesChanged ? '; the ignore rules changed meanwhile, so files they now hide could not be found' : '')
            + (r.skippedOutside?.length ? `; ${r.skippedOutside.length} file${r.skippedOutside.length === 1 ? '' : 's'} behind a link that leaves the workspace were not touched` : '')
            + (r.failed?.length ? `; ${r.failed.length} file${r.failed.length === 1 ? '' : 's'} could not be put back because the path changed kind (${r.failed.slice(0, 3).join(', ')})` : '')
            + (r.skippedLarge.length ? `; ${r.skippedLarge.length} large file${r.skippedLarge.length === 1 ? '' : 's'} left as they are` : '');
    } catch (e: any) { return `files NOT restored: ${e?.message ?? e}`; }
}
/** The copies of the messages from `o` on belong to a conversation that is being cut: drop them (`keepOwn`: not the one of `o` itself). */
async function _dropCheckpointsFrom(o: Store.TurnOrigin, keepOwn: boolean): Promise<void> {
    const from = _ckpts.findIndex(c => c.id === o.ckptId);
    if (from < 0) return;
    for (const c of _ckpts.splice(keepOwn ? from + 1 : from)) if (c.snap) await dropSnapshot(c.snap);
}

/** Go back to before a turn's message: the conversation, the workspace's files and the screen (the Rewind button, /rewind). The files come back only as
 *  far as the copy reached (size limits in tui-checkpoint.ts); what could not be restored is said. Returns false when nothing was rewound. */
export async function rewindToTurn(turn: Store.TurnState, opts2: { announce?: boolean } = {}): Promise<boolean> {
    if (isTurnBusy()) { Store.addNotice('_A reply is still running — stop it (Ctrl+C or /stop) before rewinding._'); return false; }
    const o = turn.origin;
    if (!o) { Store.addNotice('_Nothing to rewind to._'); return false; }
    const history = getChatHistory();
    if (!Store.originStillValid(o, history)) { Store.addNotice('_This message can no longer be rewound to: the conversation was compacted, rewound or cleared since._'); return false; }
    _sendsActive++;
    try {
        const files = await _restoreTurnWorkspace(o);
        await _dropCheckpointsFrom(o, false);
        setChatHistory(history.slice(0, o.historyLen));
        Store.truncateFromTurn(turn);
        try { (dom.window as any).saveHistory?.(); } catch {}
        if (opts2.announce !== false) Store.addNotice(`Rewound to before that message — ${files}.`);
        return true;
    } finally { _sendsActive--; Store.syncRunning(); }
}

/** /rewind, Alt+key: the last message. */
export async function rewindLast(): Promise<void> {
    const turn = Store.lastOriginTurn();
    if (!turn) { Store.addNotice('_Nothing to rewind to._'); return; }
    await rewindToTurn(turn);
}

/** The Rerun button of a turn: rewind to before its message and send that message again. */
export async function rerunTurn(turn: Store.TurnState): Promise<void> {
    const text = turn.origin?.text;
    if (!text) { Store.addNotice('_Nothing to rerun._'); return; }
    if (!await rewindToTurn(turn, { announce: false })) return;
    Store.addUserMessage(text);
    await sendMessage(text);
}

/** The Rerun button of a step: cut the conversation back to where that step's model call started and run the turn on from there, keeping the
 *  steps before it. `resetWorkspace` also puts the files back to how they were when the turn began. */
export async function rerunFromStep(turn: Store.TurnState, step: Store.StepState, o: { resetWorkspace: boolean }): Promise<void> {
    if (isTurnBusy()) { Store.addNotice('_A reply is still running — stop it (Ctrl+C or /stop) before rerunning._'); return; }
    const anchor = step.anchor ?? step;
    const histLen = anchor.histLen;
    const history = getChatHistory();
    // The step belongs to a turn whose message must still stand where it was (length alone says nothing once a compaction has been followed by new messages).
    if (histLen == null || histLen < 1 || histLen > history.length || !Store.originStillValid(turn.origin, history)) {
        Store.addNotice('_This step can no longer be rerun: the conversation it started from is gone (compacted, rewound or cleared)._');
        return;
    }
    _sendsActive++;
    try {
        if (o.resetWorkspace) {
            if (turn.origin) Store.addNotice(`Workspace reset to the start of the turn — ${await _restoreTurnWorkspace(turn.origin)}.`);
            else Store.addNotice('_The workspace copy from the start of the turn is not available; the workspace was left as it is._');
        }
        if (turn.origin) await _dropCheckpointsFrom(turn.origin, true);   // the messages after this turn are cut
        setChatHistory(history.slice(0, histLen));
        Store.truncateFromStep(turn, anchor);
        await (globalThis as any).rerunTurnFromHistory(() => makeTuiPlaceholder({ continueTurn: turn }));
    } catch (e: any) {
        if (!turn.done) Store.finalizeTurn(turn, '');   // the cut turn must not stay open
        Store.addNotice(`Error: ${e?.message ?? String(e)}`);
    } finally { _sendsActive--; Store.syncRunning(); }
}

export async function sendMessage(text: string): Promise<void> {
    // A Ctrl+C (stop after this step) is spent when its turn has ended. Left set, it answered the next fresh message with "*(break)*" and
    // no request, until /stop cleared it (TUI report case 044). Only when nothing else is running: it must not cancel a stop that
    // a still-unwinding turn has yet to see.
    if (!isTurnBusy()) setSoftStopPending(false);
    _sendsActive++;
    try {
        await _takeCheckpoint(text);   // counted as busy from the call: the copy is awaited, and the status must not read "ready" meanwhile
        await _nameSession(text);
        await (globalThis as any).runAgentTurn(text, null);
        dom.window.generateAndShowSuggestion?.().catch?.(() => {});
    } catch (e: any) {
        // Surface errors through the store as a system message
        Store.addNotice(`Error: ${e?.message ?? String(e)}`);
    } finally {
        _sendsActive--;
        Store.setNextTurnOrigin(null);   // a send that never reached a turn must not pass its origin on to the next one
        Store.syncRunning();
    }
}


// ── /goal ─────────────────────────────────────────────────────────────────────
// goal.ts owns the loop (shared with the WebUI); this is the terminal's end of it: a turn in the open session, the record in the workspace,
// notices on the screen.
function goalHost(): GoalHost {
    const epoch = workspaceEpoch();
    const session = activeChatId;
    return {
        async runTurn(prompt, { visible }) {
            // The goal belongs to the session it started in; a turn sent to another one would land in the wrong conversation.
            if (activeChatId !== session) return { text: 'the session was switched', finishSignal: 'stopped' };
            await _takeCheckpoint();
            setSoftStopPending(false);
            Store.addUserMessage(visible);
            const r: any = await (globalThis as any).runAgentTurn(prompt, null);
            // Messages waiting in the queue panel join the goal's next turn; one that was steering ended this turn early, which is not a stop of the goal (as in the WebUI host).
            const steered = !!(dom.window as any)._goalTakeQueued?.();
            return { text: String(r?.text ?? ''), finishSignal: steered && r?.finishSignal === 'stopped' ? 'running' : r?.finishSignal ?? 'running', edited: r?.stop?.edited };
        },
        read: () => (dom.window as any).agentReadFile(GOAL_PATH).catch(() => null),
        write: (c) => (dom.window as any).agentWriteFile(GOAL_PATH, c, null, { epoch }),
        remove: () => (dom.window as any).agentDeleteFile(GOAL_PATH, { epoch }),
        notify: (m) => Store.addNotice(m.includes('\n') ? m : `_${m}_`),
        async waitQuiet() {
            const t0 = Date.now();
            // The queue is not what is waited on (it does not drain while the goal holds the chat: agent-core _goalIdle, opencode ODR-04), but what is in it now goes into the next turn.
            while (((globalThis as any).turnsInFlight?.() ?? 0) > 0) {
                if (Date.now() - t0 > 300_000) return false;
                await new Promise(r => setTimeout(r, 200));
            }
            (dom.window as any)._goalTakeQueued?.();
            return true;
        },
    };
}
/** `/goal …`: start, resume, show, stop or clear the standing goal. Resolves when a started loop ends. */
export async function runGoal(arg: string): Promise<void> {
    const cmd = parseGoalCommand(arg);
    const host = goalHost();
    if (cmd.op === 'status') { Store.addNotice(describeGoal(await loadGoal(host))); return; }
    if (cmd.op === 'stop') {
        if (!stopGoal('stopped by you')) Store.addNotice('_No goal is running._');
        else stopAgent();
        return;
    }
    if (cmd.op === 'clear') { if (await clearGoal(host)) Store.addNotice('_Goal cleared._'); return; }
    if (jobRefusal('goal') === 'loop') { Store.addNotice('_A loop is running — end it with /loop alone, then run /goal again._'); return; }   // as in the WebUI: between its runs nothing is busy
    if (isTurnBusy()) { Store.addNotice('_A reply is still running — wait for it or stop it (Ctrl+C or /stop), then run /goal again._'); return; }
    if (!(dom.window.getActiveMainModelList?.() ?? []).length) { Store.addNotice('_No model is configured. Choose one with `/model <provider>|<model>`, then run /goal again._'); return; }
    const release = claimJob('goal');
    if (!release) return;
    Store.syncRunning();
    try {
        const loop = cmd.op === 'resume' ? (await resumeGoal(host))?.done ?? null : startGoal(cmd.text, host);
        if (loop) await loop;
    } catch (e: any) { Store.addNotice(`Error: ${e?.message ?? String(e)}`); }
    finally {
        release(); Store.syncRunning();
        // What was typed during the goal and could not join it waited in the queue; nothing else would start it (as at the end of /compact, and of the WebUI's goal).
        setTimeout(() => { try { (dom.window as any)._processQueue?.(); } catch {} }, 0);
    }
}

/** `/loop …`: repeat a prompt after every turn (loop.ts; agent-core queues the runs). Alone, it ends the loop. */
export function runLoop(arg: string): void { (dom.window as any).runLoopCommand?.(arg); }
(dom.window as any)._loopNotice = (msg: string) => Store.addNotice(`_${msg}_`);

export function stopAgent(): void {
    try { dom.window.stopNow?.(); } catch {}
}

export function newSession(): void {
    try { dom.window.newChat?.(); } catch {}
}

/** Start a fresh session and clear the screen. Refused while a reply is running: the old turn would keep writing into the new chat, and
 *  the screen would show a conversation the model still carried (TUI report case 012). */
export function startNewSession(): boolean {
    if (isTurnBusy()) {
        Store.addNotice('_A reply is still running — wait for it or stop it (Ctrl+C or /stop) before starting a new session._');
        return false;
    }
    newSession();
    Store.replaceEntries([]);
    return true;
}

/** Send the last user message again in place of the last exchange (/retry, Alt+U). The WebUI's retry reads state that only a browser
 *  send sets, so in the TUI it never did anything, after a finished or a stopped turn alike (TUI report cases 009, 017). */
export async function retryLast(): Promise<void> {
    if (isTurnBusy()) { Store.addNotice('_A reply is still running — stop it (Ctrl+C or /stop) before retrying._'); return; }
    const history = getChatHistory();
    let idx = history.length - 1;
    // The message the person typed (typedText; ↑/↓ also read back the /goal command a goal-loop turn came from, which a retry does not resend): a text-format tool result,
    // a compaction note or a /goal turn is a "user" message in the history too, and /retry sent the tool result as if it were the request (codex N17).
    while (idx >= 0 && typedText(history[idx]) === null) idx--;
    const text = idx >= 0 ? (typedText(history[idx]) ?? '') : '';
    if (!text) { Store.addNotice('_Nothing to retry._'); return; }
    setChatHistory(history.slice(0, idx));   // the message and everything the model answered to it
    Store.dropFromLastUser();
    Store.addUserMessage(text);
    await sendMessage(text);
}

/** Show the conversation that is now the chat's history (after a resume), so the screen, /export and the model agree. */
export function showRestoredConversation(): void {
    try {
        Store.replaceEntries(Store.entriesFromHistory(getChatHistory(), { user: s => stripInjected(s), answer: s => _stripTerminal(s) }));
    } catch {}
}

export async function runCompact(): Promise<void> {
    // Compacting rewrites the history a running reply is appending to, and its end used to mark the TUI ready under it.
    if (isTurnBusy()) {
        Store.addNotice('_A reply is still running — wait for it or stop it (Ctrl+C or /stop) before /compact._');
        return;
    }
    Store.addUserMessage('/compact');
    Store.beginLocalOp();
    // Like the WebUI's /compact: its own stop signal (so Stop cancels it and the summary of a cancelled run is dropped), the streaming
    // flag (so queued messages wait for it), and the rebuilt history applied to the chat and saved. It used to discard the returned history:
    // the next ordinary send re-sent the old turns and overwrote the compacted generation (TUI report case 052).
    const ctrl = new AbortController();
    setActiveAbortController(ctrl);
    setAgentStreaming(true);
    const ph = makeTuiPlaceholder() as any;
    try {
        const rebuilt = await (dom.window as any).compactHistory?.(ph);
        if (ctrl.signal.aborted) ph.finalize?.('Compaction stopped.');
        else {
            if (Array.isArray(rebuilt)) setChatHistory(rebuilt);
            try { (dom.window as any).saveHistory?.(); } catch {}
            ph.finalize?.('Compacted.');
        }
    } catch (e: any) {
        Store.addNotice(`Compaction error: ${e?.message ?? String(e)}`);
    } finally {
        if (activeAbortController === ctrl) setActiveAbortController(null);
        setAgentStreaming(false);
        Store.endLocalOp();
        // Messages typed while it ran waited in the queue; nothing else would start them (case 053).
        setTimeout(() => { try { (dom.window as any)._processQueue?.(); } catch {} }, 0);
    }
}

// ── TUI warmup ────────────────────────────────────────────────────────────────
// Mirrors init.ts's _tryWarmupEndpoint / _doModelWarmup for the TUI context.
// Called non-blocking after setup() so it never delays first render.
// Only fires for endpoints isCacheCapable() knows cache the KV prefix — no point
// spending quota to prime a cache that doesn't exist.

async function _doTUIWarmup(): Promise<void> {
    const ep = oaiEndpoint();
    if (!ep?.url || !isCacheCapable(ep)) return;

    try {
        const systemPrompt: string = (dom.window as any).buildSystemPrompt?.() ?? '';
        const tools = (dom.window as any).buildOAITools?.(false) ?? null;
        const messages = [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: '.' },
        ];
        const payload = (dom.window as any).buildChatPayload?.(ep, {
            messages, tools,
            temperature: (dom.window as any).getTemperature?.() ?? 0.6,
            maxTokens: 1, stream: false, thinkingBudget: 0,
        }) ?? { model: ep.model, messages, tools, max_tokens: 1, stream: false };

        const headers: Record<string, string> = { 'Content-Type': 'application/json' };
        if (ep.key) headers['Authorization'] = `Bearer ${ep.key}`;

        const proxyUrl: string = ep.proxy ? ((dom.window as any).getLocalApiProxy?.() ?? '') : '';
        let resp: Response;
        if (proxyUrl) {
            resp = await fetch(proxyUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ url: ep.url, method: 'POST', headers, body: JSON.stringify(payload) }),
                signal: AbortSignal.timeout(20_000),
            });
        } else {
            resp = await fetch(ep.url, {
                method: 'POST', headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(20_000),
            });
        }
        if (!resp.ok) _markFlatCooldown(ep);
    } catch {
        // Non-fatal — warmup failures never block TUI startup
    }
}

// Boot the agent environment, then render the Ink app.
async function main() {
    // Redirect console output to log file immediately — before Ink or setup,
    // so nothing from module initialisation leaks to stdout/stderr.
    const appendFileSync = (p: string, line: string, _enc?: string) => { if (p) logAppend(p, line); };   // no path (safe-log: no directory of ours): no log   // never through a symlink, private to the user (hermes C10)
    rotateLog(opts.logFile);   // this run's log starts empty; the last five runs' stay beside it
    // Warnings and errors carry a level (the same field headless runs write), so they can be told from the rest without reading every line.
    const _log = (level?: 'warn' | 'error') => (...a: any[]) =>
        appendFileSync(opts.logFile, JSON.stringify({ ts: new Date().toISOString(), ...(level ? { level } : {}), msg: a.join(' ') }) + '\n', 'utf8');
    console.log   = _log();
    console.info  = _log();
    console.debug = _log();
    console.warn  = _log('warn');
    console.error = _log('error');
    // A crash or an unhandled rejection leaves its stack in the log (the monitor only observes: the process still ends as it did).
    process.on('uncaughtExceptionMonitor', (e: any, origin: string) => {
        try { appendFileSync(opts.logFile, JSON.stringify({ ts: new Date().toISOString(), level: 'error', origin, msg: String(e?.stack ?? e).slice(0, 4000) }) + '\n', 'utf8'); } catch {}
    });

    // Coarse wall-clock timer for the fg-tui.tsx side of startup.
    const _t0 = Date.now();
    const _t = (step: string) => {
        try { appendFileSync(opts.logFile, JSON.stringify({ timing: { step, ms: Date.now() - _t0 } }) + '\n', 'utf8'); } catch {}
    };
    _t('main:start');

    // setup() must run BEFORE render() — it contains synchronous blocking work
    // (DatabaseSync open, schema exec, history load) that stalls the Node.js
    // event loop and freezes Ink's stdin processing.  Running it here means the
    // user sees a brief blank alternate-screen pause instead of a visible-but-
    // frozen TUI; once the TUI appears it is immediately fully interactive.
    // (Previously render() came first to hide npm warnings, but a frozen UI is
    // worse UX.  console.log is already redirected above, so no agent output
    // leaks to stdout during setup.)
    // --detect-local asks before setup(), which then starts without the model and address it replaces. --model picks among the server's models, and --api-key goes
    // only to an address that was named (see findLocalModel). When nothing is found, the run starts as it would have without the flag.
    let _local: LocalSearch | null = null, _localKey = '';
    if (_detectLocal) {
        _localKey = opts.apiUrl ? _flag('--api-key') : '';
        let _level = _privacy;
        if (!_level) try { const p = JSON.parse(readFileSync(PROFILE_PATH, 'utf8')); _level = parsePrivacyLevel((p.settings ?? p)[KEYS.PRIVACY_LEVEL]) ?? ''; } catch {}
        _local = await findLocalModel({ apiUrl: opts.apiUrl, key: _localKey, wanted: opts.model, level: _level });
        // The key was for the address that was named: setup() would write it into the slot of the provider that was detected (a cloud key of the same name).
        if (_local.found) { opts.model = ''; opts.apiUrl = ''; if (_localKey) opts.apiKey = _detected?.apiKey || ''; }
        _t('main:after_detect_local');
    }
    await setup(opts);
    _t('main:after_setup');
    // ↑ reaches back into earlier sessions even when none is resumed: what was typed (the log written from now on), after what the earlier chats hold (older sessions, before the log existed).
    void recentWorkspaceInputs().catch(() => [] as string[]).then(chats => setPast([...chats, ...loadInputLog(inputLogPath(opts.workspaceRoot || process.cwd()))]));
    _applyRouting();
    if (_thinkingArg) dom.window.localStorage.setItem(KEYS.THINKING_LEVEL, _thinkingArg);
    if (_local) {
        const f = _local.found, w: any = dom.window;
        if (!f) Store.addNotice(`_\`--detect-local\`: ${_local.error}. ${opts.apiUrl ? 'The address you named is used as it is' : 'The usual models are used'}._`);
        else {
            _undoLocal = useLocalModel({ localStorage: w.localStorage, getMainModelList: w.getMainModelList, saveMainModelList: w.saveMainModelList,
                getPausedMainModels: w.getPausedMainModels, savePausedMainModels: w.savePausedMainModels, getDefaultMainModelList }, f, _localKey);
            Store.addNotice(`_Local model: \`custom|${f.model.id}\` on ${f.server} at ${f.baseUrl}${f.model.contextK ? `, ${f.model.contextK}K context` : ''}. It is first in the priority list for this run only.${_local.also.length ? ` Also answering: ${_local.also.join(', ')}.` : ''}${_undoLocal?.setAside.length ? ` Set aside for this run, as the same server: ${_undoLocal.setAside.map(s => `\`${s}\``).join(', ')}.` : ''}_`);
        }
    }
    if ((dom.window as any)._fgYolo) Store.addNotice('_Permissions are skipped for this run (`--yolo`): no tool asks first. `/approval high` or `/approval all` makes them ask again._');
    _t('main:after_routing');

    // Non-blocking warmup: prime the KV prefix cache for cache-capable endpoints.
    // Fires in the background — never awaited, never delays render or first user interaction.
    // Not with --prompt: the first message is sent at once and primes the cache itself; the warmup request went out beside it, outside the endpoint queue (codex N18).
    if (!initialPrompt) _doTUIWarmup().catch(() => {});

    // --resume <id> restored its history inside setup(); put it on the screen as well.
    if (_resumeId) showRestoredConversation();

    // Bare --resume: a list of this workspace's sessions to choose from (↑/↓, Enter; Esc keeps the new chat). Without the flag a launch
    // is a new chat. FREEWORKER_RESUME (scripted runs, no one to choose) still continues the most recent one.
    if (_resumeRequested && !_resumeId) {
        const sessions = await listWorkspaceSessions();
        if (!sessions.length) {
            Store.addNotice('_No previous sessions for this workspace: this is a new chat._');
        } else if (_resumeIdx >= 0) {
            Store.setActivePanel('resume');
        } else {
            if (await resumeSession(sessions[0].id)) showRestoredConversation();
            _t('main:resume_done');
        }
    }

    // Fresh session (no history loaded from SQLite): classify tools from project
    // context in the background, exactly as createNewChat() does for WebUI.
    if (!(dom.window as any).getChatHistory?.().length) {
        (dom.window as any).classifyTools?.()
            .then(() => _t('main:classifyTools:done'))
            .catch(() => {});
    }

    // Enable X10 mouse click tracking. alternateScreen makes terminal row 0
    // equal Ink's yoga row 0, so coordinate-to-component mapping is exact.
    process.stdout.write('\x1b[?1000h');

    const app = render(React.createElement(TuiApp, { opts }), {
        stdin:           stdinFilter as any,
        exitOnCtrlC:     false,
        alternateScreen: true,
    });
    // Quitting from the app (Ctrl+C when idle) only unmounts Ink; the heartbeat and the DOM's timers
    // would keep the process alive, so end it here.
    app.waitUntilExit().then(() => { _cleanup(); process.exit(0); }, () => { _cleanup(); process.exit(1); });
    _t('main:after_render');
    Store.setReady();
    _t('main:after_setReady');

    // Heartbeat: fires every 200 ms. A gap over 400 ms is logged (a freeze), and a line once a minute shows the process is alive; the
    // 5 lines a second it used to write grew the log by 50,000 lines in three hours, each one a synchronous disk write.
    let _hbLast = Date.now(), _hbTick = 0;
    _heartbeatInterval = setInterval(() => {
        const now = Date.now();
        const gap = now - _hbLast;
        _hbLast = now;
        if (gap <= 400 && ++_hbTick % 300 !== 0) return;   // a quiet beat once a minute; a late one (stall) is always logged
        try { appendFileSync(opts.logFile,
            JSON.stringify({ timing: { step: 'heartbeat', ms: now - _t0, gap } }) + '\n', 'utf8'); } catch {}
    }, 200);
    // A stall is a heartbeat gap with a cause: how long, whether the process was busy (synchronous work) or just not scheduled, and the
    // slow operations in flight. Repeated long ones also reach the screen: a frozen interface should say why.
    const announce = stallAnnouncer(text => Store.addNotice(`_${text}_`), { where: opts.logFile });
    // A development build of React (NODE_ENV set to something else by the caller) still records a measure per render: drop them.
    const _perfTimer = setInterval(() => { try { performance.clearMeasures(); performance.clearMarks(); } catch {} }, 15_000);
    _perfTimer.unref?.();
    // Heap: one line a minute in the event log (what grows: the Session's events, the store's entries), and one notice at 70% of the limit,
    // while a restart or /clear can still save the chat (a 21 h run died of "heap out of memory" with no trace of what had grown).
    let _heapWarned = false;
    const _heapTimer = setInterval(() => {
        try {
            const limit = getHeapStatistics().heap_size_limit, used = process.memoryUsage();
            const events = chatSession().events.length, entries = Store.getState().entries.length;
            try { appendFileSync(opts.logFile, JSON.stringify({ heap: { usedMB: Math.round(used.heapUsed / 1048576), rssMB: Math.round(used.rss / 1048576), limitMB: Math.round(limit / 1048576), events, entries } }) + '\n', 'utf8'); } catch {}   // an unwritable log must not cost the notice
            if (used.heapUsed < limit * 0.5) _heapWarned = false;   // freed again (/clear): warn the next time too
            if (!_heapWarned && used.heapUsed > limit * 0.7) {
                _heapWarned = true;
                Store.addNotice(`_Memory is at ${Math.round(used.heapUsed / 1048576)} MB of ${Math.round(limit / 1048576)} MB (${events} session events). Save the work and restart soon (\`freegent --resume\`), or run with NODE_OPTIONS=--max-old-space-size=8192._`);
            }
        } catch {}
    }, 60_000);
    _heapTimer.unref?.();
    _stopLoopWatch = startLoopWatch(s => {
        try { appendFileSync(opts.logFile, JSON.stringify({ timing: { step: 'stall', ms: s.ms, busy: s.busy, ops: s.ops } }) + '\n', 'utf8'); } catch {}
        announce(s);
    });

    // The same path as a typed message: the user entry appears, the status reads running, and a message typed meanwhile
    // waits in the queue instead of starting a second turn on the same session.
    if (initialPrompt) { Store.addUserMessage(initialPrompt); sendMessage(initialPrompt); }
}

// Save settings on exit, clear timers, and disable mouse protocol.
let _cleaned = false;   // SIGINT/SIGTERM call it and then process.exit(), whose 'exit' event calls it again
let _undoLocal: ((() => void) & { setAside: string[] }) | null = null;   // --detect-local: the model it put first is not part of the saved profile
const _cleanup = () => { if (_cleaned) return; _cleaned = true; try { clearInterval(_heartbeatInterval ?? undefined); _stopLoopWatch?.(); process.stdout.write('\x1b[?1000l\x1b[?1049l\x1b[?25h'); try { process.stdin.setRawMode?.(false); } catch {} /* a crash before Ink unmounts leaves raw mode and a hidden cursor behind */ try { _undoLocal?.(); } catch {} try { saveProfile(); } catch {} /* a full disk must not leave the checkpoints behind */ _dropCheckpoints(); } catch {} };
process.on('exit',    _cleanup);
// A signal ends the run: its commands are detached process groups that would outlive it (killRunningNative, as headless-runner's SIGTERM handler does), the buffered event log is
// written within 2 s (the sender follows SIGTERM with SIGKILL), and the log says which signal it was: a dying boot used to leave no trace (ZE13).
const _onSignal = (name: string, code: number) => process.on(name as NodeJS.Signals, () => {
    try { logAppend(opts.logFile, JSON.stringify({ timing: { step: `signal:${name}`, ms: Math.round(process.uptime() * 1000) } }) + '\n'); } catch {}
    try { killRunningNative(); } catch {}
    _cleanup();
    const _exit = () => process.exit(code);
    const _timer = setTimeout(_exit, 2000);
    registry.flush().catch(() => {}).then(() => { clearTimeout(_timer); _exit(); });
});
_onSignal('SIGTERM', 143); _onSignal('SIGINT', 130); _onSignal('SIGHUP', 129);   // SIGHUP: the terminal window closed

main().catch(e => { process.stderr.write(String(e?.stack ?? e) + '\n'); process.exit(1); });
