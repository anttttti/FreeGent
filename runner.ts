// runner.ts — FreeGent: task runner — autonomous task loop
// Depends on: config.js, qa.js, tasks.js, chat-state.js, agent-core.js, state.js
import { saveCheckpointSnapshot } from './workspace.js';
import { renderMarkdown } from './chat-render.js';
import { forgetGatePass, gatesPassedDone } from './qa.js';
import { clearMainAgentRole, setMainAgentRole } from './workers.js';
import { setWorkflowMode, _clearHistory, setAiJob, aiBusy } from './state.js';
import { claimJob, jobRefusal } from './job.js';
import { enabledTools, coworkEnabledTools, getMode, setMode, getRunnerMaxContinues, getQaEnabled } from './config.js';
import { canonTaskStatus, dependencyTasks } from './task-status.js';
import { workspaceEpoch } from './exec-limits.js';
import { tabDiedInToolCall, spendAutoRecovery } from './page-check-guard.js';
import * as MsgQueue from './msg-queue.js';
import { isStepLimitStop } from './loop-director.js';
import { sendTaskLog } from './dev-log.js';
import { playTurnSound } from './turn-sound.js';
import { buildRedactedChatJson } from './convo-log.js';
import { modelFailureRun } from './retry.js';

interface Task {
    path: string;
    fm: Record<string, string>;
    lastLog: string;
}

interface EpisodeResult {
    success: boolean;
    blocked: boolean;
    blockedReason: string;
    failReason: string;
}

let _runnerRunning: boolean  = false;
// true = Autopilot (keep taking the next task until none are left); false = Run (one task).
let _runnerAll: boolean      = false;
let _runnerPaused: boolean   = false;
let _runnerAbort: boolean    = false;
let _runnerPauseReason: string    = '';
let _runnerUnblockResolve: ((value: string) => void) | null = null;
let _runnerAsking = false;   // the pause waits for the user's answer to a task's question; a manual or failure pause takes none, so no reply box is offered for it
let _runnerSessionLog: { time: string; taskId: string; title: string; outcome: string; reason: string }[]     = [];
let _runnerConsecutiveFails: number = 0;
let _runnerPriorChatId: string | null    = null;
let _runnerChatId: string | null         = null;
// Set by a card's play button: the loop works on this one task only.
let _runnerOnlyPath: string | null       = null;
const _runnerPendingSteer: string[]      = [];

// ── Public API ─────────────────────────────────────────────────────────────

function isRunnerRunning(): boolean { return _runnerRunning; }
function getRunnerChatId(): string | null { return _runnerChatId; }
export function _setRunnerChatIdForTest(id: string | null): void { _runnerChatId = id; }

// One agent turn in the runner's chat, rendered into the chat view so opening the task's
// chat tab shows the prompt and the live steps. runAgentTurn alone would pick the NULL
// render adapter (workflowMode is on), leaving the tab blank.
async function _runnerTurn(prompt: string): Promise<any> {
    if (_runnerChatId && activeChatId !== _runnerChatId) await switchToChat(_runnerChatId);
    // runnerSteer's soft stop cut the previous step short; that stop is spent once the step has unwound. A real Stop
    // sets _runnerAbort, which every caller checks before reaching a turn.
    setSoftStopPending(false);
    appendMessage('user', renderMarkdown ? renderMarkdown(prompt) : esc(prompt).replace(/\n/g, '<br>'));
    try { return await runAgentTurn(prompt, null, undefined, { placeholder: createResponsePlaceholder() }); }
    finally { await _snapshotRunnerChat('end'); }   // whatever way the turn ended: the last snapshot is the chat's end state
}

// The workspace snapshots of an Autopilot task chat: one when the chat starts and one after every turn, the last of which is
// the end state. They back "Reset workspace to start / end" on the Chats tab. A chat started from the message box takes its
// snapshots when a message is sent (agent-core); the runner sends no such message, so its chats had none.
async function _snapshotRunnerChat(which: 'start' | 'end'): Promise<void> {
    const chatId = _runnerChatId;
    if (!chatId || typeof saveCheckpointSnapshot !== 'function') return;
    const ckptId = which === 'start' ? String(Date.now()) : `post_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    try { await saveCheckpointSnapshot(chatId, ckptId); }
    catch (e: any) { console.warn('[runner] workspace snapshot failed:', e?.message ?? e); }
}

// Run: try to complete the next task, then stop.
// Tasks whose start gate refused them this session (blocked dependency, rework limit): skipped by
// _selectNextTask so Autopilot moves on instead of picking the same task again.
const _runnerDeferred = new Set<string>();
// What the user answered when the run paused for input, for the tasks that follow (each task gets a
// fresh chat, so an answer given for one task is otherwise lost to the next). Cleared per run.
const _runnerUserNotes: { task: string; question: string; answer: string; epoch: number }[] = [];
// How many more episodes a task gets after the user answered a question and the task still was not done
// (a task can need several answers). The task stays blocked, with a message in the run log, once spent.
const MAX_ANSWER_EPISODES = 3;
const _runnerAnswerEpisodes = new Map<string, number>();

function runnerStart() { _startRunner(false); }

// Autopilot: keep completing tasks, one chat each, until none are left (or you stop it).
function runnerAutopilot() { _startRunner(true); }

// Manual start of one specific task (the play button on its card): one chat, then stop.
function runnerStartTask(path: string) { _startRunner(false, path); }

// Autopilot pressed while a chat/AI task is busy: wait for it to finish, then start.
let _runnerWaitPoll: ReturnType<typeof setInterval> | null = null;

function _cancelRunnerWait(): void {
    if (_runnerWaitPoll) { clearInterval(_runnerWaitPoll); _runnerWaitPoll = null; }
}

const _LOOP_REFUSAL = 'A /loop is running — end it with /loop alone (or Stop), then try again';

function _startRunner(all: boolean, onlyPath: string | null = null) {
    if (_runnerRunning) return;
    if (jobRefusal('runner') === 'loop') {
        const statusEl = document.getElementById('runner-status');
        if (statusEl) statusEl.textContent = _LOOP_REFUSAL;
        return;
    }
    if (agentStreaming || aiBusy()) {
        const statusEl = document.getElementById('runner-status');
        if (!all) {
            if (statusEl && !agentStreaming) statusEl.textContent = 'Another AI task is running — wait for it to finish';
            return;
        }
        if (_runnerWaitPoll) { _cancelRunnerWait(); if (statusEl) statusEl.textContent = 'Autopilot cancelled'; return; }
        if (statusEl) statusEl.textContent = 'Autopilot will start when the current chat finishes (press Autopilot again to cancel)';
        _runnerWaitPoll = setInterval(() => {
            if (_runnerRunning) { _cancelRunnerWait(); return; }
            if (agentStreaming || aiBusy()) return;
            _cancelRunnerWait();
            _startRunner(true, onlyPath);
        }, 500);
        return;
    }
    _cancelRunnerWait();
    _runnerAll         = all;
    _runnerOnlyPath    = onlyPath;
    _runnerPriorChatId = activeChatId;
    _runnerSessionLog  = [];
    _renderRunnerLog();
    // Task work needs the file tools, which Chat mode leaves off by default: started there, every task chat ended with the
    // model saying "write_file is disabled" and the run paused (Autopilot exploration 2026-10-27, AE-02).
    if (typeof getMode === 'function' && getMode() !== 'cowork' && typeof setMode === 'function') {
        setMode('cowork');
        _appendRunnerLog(null, 'Switched to Cowork mode', 'info', 'tasks need the file tools');
    }
    // The run state lives in this tab; a Web Lock held for the whole run is what tells a second tab that a run is active
    // (Autopilot exploration 2026-10-28, AE-16: two loops worked the same board). No Web Locks API: no check, as before.
    const locks = typeof navigator !== 'undefined' ? (navigator as any).locks : null;
    if (!locks?.request) { _runLoop().catch(console.error); return; }
    _runnerRunning = true;   // from now to the lock answer, a second press must not start another request
    let _lockAnswered = false;
    locks.request('fg-autopilot', { ifAvailable: true }, async (lock: any) => {
        _lockAnswered = true;
        if (!lock) {
            _runnerRunning = false;
            _updateRunnerUI();
            const statusEl = document.getElementById('runner-status');
            if (statusEl) statusEl.textContent = 'Autopilot is already running in another tab';
            return;
        }
        await _runLoop();
    }).catch((e: any) => {
        console.error(e);
        // A request that failed before its callback ran leaves nothing running: the buttons must work again (f8d6ed1#4).
        if (!_lockAnswered) { _runnerRunning = false; _updateRunnerUI(); const st = document.getElementById('runner-status'); if (st) st.textContent = `Autopilot could not start: ${e?.message ?? e}`; }
    });
}

function runnerPause() {
    if (!_runnerRunning || _runnerPaused) return;
    _runnerPaused      = true;
    _runnerPauseReason = 'User paused';
    _updateRunnerUI();
}

function runnerResume() {
    if (!_runnerPaused) return;
    _runnerPaused      = false;
    _runnerPauseReason = '';
    if (_runnerUnblockResolve) {
        _runnerUnblockResolve('');
        _runnerUnblockResolve = null;
    }
    _updateRunnerUI();
}

function _clearRunnerProcess(showEmpty: boolean = true): void {
    const el = document.getElementById('runner-process');
    if (el) el.innerHTML = showEmpty ? '<div class="runner-process-empty">No active process.</div>' : '';
}

// Flag the run as aborted (no stream abort). agent-core's stopNow calls this, so it must not
// call stopNow back.
function runnerAbort() {
    _runnerAbort  = true;
    _runnerPaused = false;
    _runnerPendingSteer.length = 0;
    if (_runnerUnblockResolve) {
        _runnerUnblockResolve('');
        _runnerUnblockResolve = null;
    }
}

function runnerStop() {
    _cancelRunnerWait();
    runnerAbort();
    // Abort any in-flight LLM stream so the stop takes effect immediately.
    if (typeof agentStreaming !== 'undefined' && agentStreaming) stopNow?.();
}

// Steer the running task: the message is delivered as its own turn once the current step ends.
// The step in flight is cut short (soft stop) so the message is not stuck behind a long turn.
function runnerSteer(text: string) {
    const msg = String(text || '').trim();
    if (!msg || !_runnerRunning) return;
    if (_runnerPaused && _runnerUnblockResolve && _runnerAsking) { runnerSendUnblockWith(msg); return; }
    _runnerPendingSteer.push(msg);
    if (typeof agentStreaming !== 'undefined' && agentStreaming) {
        setSoftStopPending(true);
        activeAbortController?.abort();
    }
}


function runnerRestart() {
    const all = _runnerAll;
    if (_runnerRunning) {
        runnerStop();
        let waited = 0;
        const poll = setInterval(() => {
            if (!_runnerRunning) { clearInterval(poll); _startRunner(all); }
            else if ((waited += 100) > 30_000) clearInterval(poll);   // a runner that never stops is not waited for for ever
        }, 100);
    } else {
        _startRunner(all);
    }
}

// ── Loop core ──────────────────────────────────────────────────────────────

async function _runLoop() {
    const release = claimJob('runner');
    if (!release) {   // a goal, project init or a /loop started while the Web Lock was asked for
        _runnerRunning = false;
        _updateRunnerUI();
        const statusEl = document.getElementById('runner-status');
        if (statusEl) statusEl.textContent = jobRefusal('runner') === 'loop' ? _LOOP_REFUSAL : 'Another AI task is running — wait for it to finish';
        return;
    }
    _runnerRunning       = true;
    _interruptedNote     = '';
    _runnerStartedPaths.clear();
    _runnerPaused        = false;
    _runnerAbort         = false;
    setSoftStopPending(false);   // a stop left from an earlier run must not cancel this one's first turn
    _runnerConsecutiveFails = 0;
    _runnerPendingSteer.length = 0;
    _runnerDeferred.clear();
    _runnerUserNotes.length = 0;
    _runnerAnswerEpisodes.clear();
    _updateRunnerUI();

    try {
        while (!_runnerAbort) {
            await _waitWhilePaused();
            if (_runnerAbort) break;

            await _waitUntilQuiet();
            if (_runnerAbort) break;
            const tasks = await _loadTasksForRun();
            if (!tasks) break;   // stopped while the task files could not be read
            refreshTasks?.();   // keep kanban in sync with task-file state

            const task = _selectNextTask(tasks);
            if (!task) {
                const left = _leftOpen(tasks);
                const unverified = _unverifiedDone(tasks);
                _appendRunnerLog(null, left ? `Finished: ${left}` : !tasks.length ? 'No tasks on the board to run' : unverified ? `All tasks done, ${unverified}` : 'All tasks complete', 'info', '');
                break;
            }

            _updateRunnerCurrentTask(task);
            // An episode that throws (unwritable task file, gate error) fails that task; it must not
            // end Autopilot silently with the remaining tasks untouched.
            const result: EpisodeResult = await _runEpisode(task).catch((e: any) => {
                console.error('[runner] episode failed:', e);
                _runnerDeferred.add(task.path);
                return { success: false, blocked: false, blockedReason: '', failReason: String(e?.message ?? e).slice(0, 200) };
            });
            // Developer key set: the task's chat goes to the Worker whenever work on it stops (not awaited).
            void sendTaskLog({ id: task.fm.id || '', title: task.fm.title || task.path, path: task.path },
                _runnerAbort ? 'stopped' : result.success ? 'done' : result.blocked ? 'blocked' : 'failed',
                result.blockedReason || result.failReason || '', _runnerChatId, buildRedactedChatJson);
            if (_runnerAbort) break;
            playTurnSound();   // Autopilot finished a task's chat (done, failed or blocked); plain chat turns are silent

            _runnerSessionLog.push({
                time:    new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
                taskId:  task.fm.id    || '',
                title:   task.fm.title || task.path,
                outcome: result.success ? 'done' : 'failed',
                reason:  result.blockedReason || result.failReason || '',
            });
            _renderRunnerLog();

            if (result.blocked) {
                _runnerPaused      = true;
                _runnerPauseReason = result.blockedReason || 'Worker blocked — needs input';
                const _asked = _runnerPauseReason;
                _runnerAsking = true; _updateRunnerUI();
                let userReply: string;
                try { userReply = await _waitForUnblock(); } finally { _runnerAsking = false; }
                if (_runnerAbort) break;
                // Deleted while it waited for the answer (the card's delete): it is not continued, so its file is not written again (AE-15).
                if (!(await agentReadFile(task.path).then(() => true, () => false))) {
                    const last = _runnerSessionLog[_runnerSessionLog.length - 1];
                    if (last) { last.outcome = 'failed'; last.reason = 'Deleted while it waited for an answer; not continued.'; }
                    _renderRunnerLog();
                    _appendRunnerLog(task.fm.id || '', `${task.fm.title || task.path}`, 'info', 'task deleted while paused: not continued');
                    if (!_runnerAll) break;
                    await refreshTasks();
                    continue;
                }
                if (userReply) {
                    _runnerUserNotes.push({ task: String(task.fm.title || task.path), question: _asked.slice(0, 300), answer: userReply.slice(0, 500), epoch: workspaceEpoch() });
                    await _runnerTurn(userReply);
                }
                _runnerConsecutiveFails = 0;
                // The follow-up may have finished the task the block was about: record that, then
                // let the Run / Autopilot rule decide whether another task starts.
                try {
                    const fm = parseFrontmatter(await agentReadFile(task.path));
                    if (canonTaskStatus(fm.status) === 'done') {
                        const last = _runnerSessionLog[_runnerSessionLog.length - 1];
                        if (last) { last.outcome = 'done'; last.reason = ''; }
                        _renderRunnerLog();
                    } else if (userReply && !_declinesTask(userReply)) {
                        // The answer may have been only part of what the task needed: give the task another
                        // episode, with the answers so far in its prompt, before later tasks run without it
                        // (a blocked task is otherwise never picked again).
                        const used = _runnerAnswerEpisodes.get(task.path) ?? 0;
                        if (used < MAX_ANSWER_EPISODES) {
                            _runnerAnswerEpisodes.set(task.path, used + 1);
                            await setTaskStatus(task.path, 'todo');
                        } else {
                            const last = _runnerSessionLog[_runnerSessionLog.length - 1];
                            if (last) { last.outcome = 'blocked'; last.reason = `Still needs input after ${MAX_ANSWER_EPISODES} answers; left blocked. Answer in its chat or edit the task, then run it again.`; }
                            _renderRunnerLog();
                        }
                    }
                } catch {}
                if (!_runnerAll) break;
                await refreshTasks();
                continue;
            }

            // Run: one task attempted (done or failed) is the whole job.
            if (!_runnerAll) break;

            if (result.success) {
                _runnerConsecutiveFails = 0;
            } else {
                _runnerConsecutiveFails++;
                const maxFails = getRunnerMaxConsecutiveFails();
                if (_runnerConsecutiveFails >= maxFails) {
                    _runnerPaused      = true;
                    _runnerPauseReason = `${maxFails} consecutive failures — review tasks before continuing`;
                    await _waitForUnblock();
                    _runnerConsecutiveFails = 0;
                    if (_runnerAbort) break;
                }
            }

            await refreshTasks();
        }
    } finally {
        _runnerRunning = false;
        _runnerOnlyPath = null;
        release();
        setTimeout(() => (window as any)._processQueue?.(), 0);   // messages queued while the run owned the chat (codex R112)
        _runnerPaused  = false;
        _runnerAbort   = false;
        _runnerChatId  = null;
        // Leave autonomous mode: left on, every later chat turn ran with the NULL render
        // adapter (nothing shown) and skipped the chat-view snapshot.
        if (typeof setWorkflowMode === 'function') setWorkflowMode(false);
        if (typeof clearMainAgentRole === 'function') clearMainAgentRole();
        _clearRunnerProcess();
        _updateRunnerCurrentTask(null);
        _updateRunnerUI();
        if (_runnerPriorChatId) switchToChat(_runnerPriorChatId).catch(() => {});
    }
}

// A reply that says the task should be skipped or that the user cannot supply what it needs: the
// blocked task stays as it is instead of getting another episode.
function _declinesTask(reply: string): boolean {
    return /\b(skip|ignore|drop|forget|never ?mind|cancel|abandon|don'?t have|do not have|can'?t|cannot|unable|not available|no access)\b/i.test(reply);
}

// The user's answers given earlier in this run, as a prompt block ('' when there are none).
function _userNotesBlock(): string {
    if (!_runnerUserNotes.length) return '';
    return 'The user replied to questions earlier in this run. Use any values they gave and do not ask for them again or invent others. ' +
        'If a reply tells you to skip or drop a task, do not do it: mark that task failed with "skipped by the user". ' +
        'Never mark a task done unless its work exists.\n' +
        _runnerUserNotes.map(n => `- Asked while on "${n.task}": ${n.question}\n  User: ${n.answer}`).join('\n') + '\n\n';
}

// The task list the run picks from. A storage error read as an empty list ended Autopilot with "All tasks complete" while
// tasks were still open (IndexedDB failing mid-run, live logs 2026-10-26; a one-second hiccup was enough). Retry, then pause
// with the error so the user can Resume once storage is back. null: the run was stopped meanwhile.
export const TASK_LOAD_RETRY_MS = [1000, 3000, 8000];
async function _loadTasksForRun(): Promise<Task[] | null> {
    for (let attempt = 0; !_runnerAbort; attempt++) {
        try { return await loadTaskFiles({ strict: true }); }
        catch (e: any) {
            if (_runnerAbort) break;
            if (attempt < TASK_LOAD_RETRY_MS.length) { await _sleepMs(TASK_LOAD_RETRY_MS[attempt]); continue; }
            const msg = String(e?.message ?? e).slice(0, 160);
            console.warn('[runner] cannot read the task files:', msg);
            _runnerPaused      = true;
            _runnerPauseReason = `Cannot read the task files (${msg}). Press Resume to try again, or reload the page`;
            await _waitForUnblock();
            attempt = -1;
        }
    }
    return null;
}

// Tasks the run leaves without finishing them: blocked (often waiting for an answer), failed, or refused by a start gate.
// "All tasks complete" was shown with a task still waiting for the user (Autopilot exploration 2026-10-27, AE-06).
function _leftOpen(tasks: Task[]): string {
    const scope = _runnerOnlyPath ? tasks.filter(t => t.path === _runnerOnlyPath) : tasks;
    const label = (t: Task) => `#${t.fm.id || t.path.split('/').pop()}`;
    const by = (st: string[]) => scope.filter(t => st.includes(canonTaskStatus(t.fm.status)));
    const blocked = by(['blocked']), failed = by(['failed']);
    const deferred = scope.filter(t => _runnerDeferred.has(t.path) && !blocked.includes(t) && !failed.includes(t) && canonTaskStatus(t.fm.status) !== 'done');
    // Open tasks whose dependencies did not finish (failed, blocked, missing): never started, named so the user sees why.
    const waiting = scope.filter(t => ['todo', 'open', 'in-progress', 'in-review', 'review'].includes(canonTaskStatus(t.fm.status)) && !_runnerDeferred.has(t.path) && _unmetDeps(t, tasks).length);
    const parts = [
        blocked.length  ? `${blocked.length} blocked (${blocked.map(label).join(', ')}): answer in the task's chat or edit it, then run it again` : '',
        failed.length   ? `${failed.length} failed (${failed.map(label).join(', ')})` : '',
        waiting.length  ? `${waiting.length} waiting on a task that is not done (${waiting.map(t => `${label(t)} needs ${_unmetDeps(t, tasks).map(d => '#' + d.replace(/^#/, '')).join(', ')}`).join('; ')})` : '',
        deferred.length ? `${deferred.length} not started (${deferred.map(label).join(', ')}): a start gate refused ${deferred.length > 1 ? 'them' : 'it'}` : '',
    ].filter(Boolean);
    return parts.join('; ');
}

// Done on a second attempt or with a gate that could not decide (qa: unverified, qa.ts): the run is not "complete" without saying so
// (kanbanflow 2026-11-08: 004 was accepted with test_words.mjs still failing and the log read "All tasks complete").
function _unverifiedDone(tasks: Task[]): string {
    const scope = _runnerOnlyPath ? tasks.filter(t => t.path === _runnerOnlyPath) : tasks;
    const bad = scope.filter(t => canonTaskStatus(t.fm.status) === 'done' && String(t.fm.qa).trim() === 'unverified');
    return bad.length ? `${bad.length} not verified (${bad.map(t => `#${t.fm.id || t.path.split('/').pop()}`).join(', ')}): a check was still failing or could not run; see its QA notes` : '';
}

// The dependencies (`depends: 003, 005` in the task file) that are not done yet. The selector took the lowest id and the start gate then refused a task
// whose dependency had a higher id; it was deferred for the whole run, never retried when the dependency finished, and the tasks behind it were refused
// in turn until "5 consecutive failures" paused the run with six of ten tasks open (kanbanflow set 2, depends10).
export function _unmetDeps(t: Task, tasks: Task[]): string[] {
    const deps = String(t.fm.depends ?? '').split(/[\s,]+/).filter(Boolean);
    if (!deps.length) return [];
    // The same lookup as the start gate (qa.ts): the task's own root first, and every file that shares the id must be done.
    return deps.filter(d => { const dts = dependencyTasks(d, t, tasks); return !dts.length || dts.some(dt => canonTaskStatus(dt.fm.status) !== 'done'); });
}

const _MISSING_FILE_RE = /\b(?:not found|missing|does not exist|doesn't exist|no such file|cannot find|can't find|could not find|not present|absent)\b/i;

function _selectNextTask(tasks: Task[]): Task | null {
    if (_runnerOnlyPath) return tasks.find(t => t.path === _runnerOnlyPath && !_runnerDeferred.has(t.path)) ?? null;
    const groups = [
        ['in-review', 'review'],
        ['in-progress'],
        ['todo', 'open'],
    ];
    for (const group of groups) {
        const matched = tasks.filter(t => !_runnerDeferred.has(t.path) && group.includes(canonTaskStatus(t.fm.status)) && !_unmetDeps(t, tasks).length);
        if (matched.length) {
            matched.sort((a, b) => parseInt(a.fm.id || '9999', 10) - parseInt(b.fm.id || '9999', 10));
            return matched[0];
        }
    }
    return null;
}

// ── Task execution ─────────────────────────────────────────────────────────

// Wait until the previous task's chat has really finished before another starts: no stream, no
// queued message about to be sent, and that stays true for a moment. A task file reading "done" is
// not that — the agent may still be writing its summary, and the turn's teardown (history save,
// queue processing) runs after it. Without this, a new task's chat began while the old one was live.
const _sleepMs = (ms: number) => new Promise(r => setTimeout(r, ms));
// Resolves true once quiet, false if the chat is still busy after maxMs (callers must not treat that as quiet).
export async function _waitUntilQuiet(settleMs = 0, maxMs = 300_000): Promise<boolean> {
    const t0 = Date.now();
    let quietSince = 0;
    while (!_runnerAbort && Date.now() - t0 < maxMs) {
        // turnsInFlight covers a dequeued turn's preparation, before agentStreaming is set; the settle delay is no boundary.
        const busy = agentStreaming || (typeof turnsInFlight === 'function' && turnsInFlight() > 0) || (MsgQueue.getAll?.().length ?? 0) > 0;
        if (busy) quietSince = 0;
        else if (!quietSince) { quietSince = Date.now(); if (settleMs <= 0) return true; }
        else if (Date.now() - quietSince >= settleMs) return true;
        await _sleepMs(80);
    }
    return _runnerAbort;
}

const _MAX_TURNS_PER_EPISODE = 5;

// A turn that reaches its step limit is stopped as BLOCKED, which pauses Autopilot for the user. Work that merely ran out of
// steps is not blocked: the next turn is a plain "Continue" (a fresh step budget, the chat history kept) until the task is
// marked done or failed. Such turns do not count toward _MAX_TURNS_PER_EPISODE. The cap bounds a task that never converges
// (this many full step budgets); past it the stop is handled as before, as a block.
const STEP_LIMIT_CONTINUE_PROMPT = 'Continue';
export const MAX_STEP_LIMIT_CONTINUES = 25;
function shouldContinueAfterStepLimit(result: any, continuesSoFar: number): boolean {
    return !!result && typeof result === 'object' && isStepLimitStop(result.stop?.reason) && continuesSoFar < Math.min(MAX_STEP_LIMIT_CONTINUES, getRunnerMaxContinues());
}

async function _runEpisode(task: Task): Promise<EpisodeResult> {
    // Something is still streaming (a previous chat winding down, a message the user sent): wait for
    // it instead of failing this task for it.
    const _quiet = await _waitUntilQuiet();
    if (_runnerAbort) return { success: false, blocked: false, blockedReason: '', failReason: 'Stopped' };
    if (!_quiet) return { success: false, blocked: false, blockedReason: '', failReason: 'The previous chat is still busy' };
    if (agentStreaming) return { success: false, blocked: false, blockedReason: '', failReason: 'Already streaming' };

    // Start through the lifecycle engine, so the dependency, enrichment and rework-limit gates
    // apply to the runner as they do to a card dragged on the board. A refusal ends the episode
    // before any agent work (or a new chat) begins.
    const _startStatus = canonTaskStatus((parseFrontmatter(await agentReadFile(task.path).catch(() => '')).status));
    forgetGatePass(task.path);
    _runnerStartedPaths.add(task.path);
    if (getRunnerQa()) {
        const start = await transitionTask(task.path, 'in-progress');
        if (!start.transitioned) {
            _runnerDeferred.add(task.path);
            await refreshTasks();
            return { success: false, blocked: false, blockedReason: '', failReason: start.reason || 'Start gate refused the task' };
        }
    } else {
        await setTaskStatus(task.path, 'in-progress');
    }
    await refreshTasks();

    // createNewChat does not persist the chat it replaces — save it first.
    saveHistory();
    createNewChat();
    _runnerChatId = activeChatId;
    // Name the chat after the task so the rail entry is identifiable.
    const _taskLabel = `${task.fm.id ? '#' + task.fm.id + ' ' : ''}${task.fm.title || task.path}`;
    const _shortLabel = _taskLabel.length > 50 ? _taskLabel.slice(0, 50) + '…' : _taskLabel;
    if (typeof setChatName === 'function') setChatName(_runnerChatId, _shortLabel);
    await _snapshotRunnerChat('start');   // the state this chat starts from, for "Reset workspace to start"
    _clearRunnerProcess(false);
    _clearHistory();

    // Activate the director role for the main agent — injects Kanban instructions into the
    // system prompt without polluting general chat sessions.
    if (typeof setMainAgentRole === 'function') setMainAgentRole('director');
    if (typeof setWorkflowMode === 'function') setWorkflowMode(true);

    // The runner prompts end with "call update_task_status", so the agent must have it whatever the
    // saved Settings → Tools selection says (a saved disabled list from before the tool existed, or
    // one that turned it off, left a run-task agent with no way to finish: chat 6f25, 2026-10-06).
    // In-memory only — the persisted selection is untouched and applies again after a reload.
    coworkEnabledTools.add('update_task_status');
    enabledTools.add('update_task_status');

    // The agent sees the task as the start gates left it (enrichment may have added to it) but
    // with its original status, not the in-progress mark the runner just set.
    // If the runner crashes before the cleanup block runs, the task stays in-progress
    // and will be retried on the next runner start — preferable to a silent stuck state.
    let _initialTaskContent: string = '';
    try { _initialTaskContent = (await agentReadFile(task.path)).replace(/^status:.*$/m, `status: ${_startStatus}`); } catch {}

    let success: boolean       = false;
    let blocked: boolean       = false;
    let blockedReason: string = '';
    let failReason: string    = '';
    let turn: number          = 0;
    let stepLimitContinues: number = 0;
    let continueNext: boolean = false;   // the last turn stopped at its step limit: the next one is "Continue"
    let challengeNext: string | null = null;   // a BLOCKED that only says a file is missing is challenged once before the board stops for the user
    let challenged = false;

    // The task file's own verdict, read after any turn (the agent, or a steer, may have called update_task_status).
    const _endStatus = async (): Promise<'done' | 'failed' | null> => {
        try {
            const s = (parseFrontmatter(await agentReadFile(task.path)).status || '').toLowerCase();
            if (s === 'done' || s === 'completed') return 'done';
            if (s === 'failed' || s === 'impossible') return 'failed';
        } catch {}
        return null;
    };

    let historyCleared = false;
    while (_runnerRunning && !_runnerAbort && !blocked && turn < _MAX_TURNS_PER_EPISODE) {
        turn++;
        await _waitWhilePaused();
        if (_runnerAbort) break;

        // Turn 1: use the pre-read content (original status, before we set in-progress).
        // Subsequent turns: re-read so the agent sees what it wrote in the previous turn.
        const taskContent = turn === 1 ? _initialTaskContent
            : await agentReadFile(task.path).catch(() => _initialTaskContent);

        // Messages the user sent while the task ran: each is its own turn, then the task prompt resumes.
        let _steered = false;
        while (_runnerPendingSteer.length && !_runnerAbort) {
            await _runnerTurn(_runnerPendingSteer.shift()!);
            _steered = true;
        }
        if (_runnerAbort) break;
        // A steer can finish or fail the task itself: stop here instead of sending the task prompt for finished work (codex R371).
        if (_steered) {
            const ended = await _endStatus();
            if (ended === 'done') { success = true; break; }
            if (ended === 'failed') { failReason = 'Task marked failed/impossible'; break; }
        }

        const taskName = task.fm.title || task.path;
        const isContinuation = continueNext;
        continueNext = false;
        // A step-limit continuation is not a re-prompt of an unfinished task: it leaves the turn count where it was.
        if (isContinuation) turn--;
        const challenge = challengeNext; challengeNext = null;
        const prompt = challenge ? challenge
            : isContinuation ? STEP_LIMIT_CONTINUE_PROMPT
            : turn === 1 || historyCleared
            ? `Process this task file completely.\n\nFile: ${task.path}\n\n${taskContent}\n\n${_userNotesBlock()}${/^- \[ \]/m.test(taskContent) ? 'Tick each acceptance criterion in the file ("- [ ]" to "- [x]") as it holds. ' : ''}When done, call update_task_status("${task.path}", "done", "<one-line summary>").\nIf impossible, call update_task_status("${task.path}", "failed", "<reason>").\nIf you need a value or decision only the user can give (a credential, a choice, a missing fact), do not guess or invent it: finish your reply with a line "BLOCKED: <your question for the user, one sentence>" — the user sees that text and can answer.`
            : `The task "${taskName}" (${task.path}) is not yet marked as done. Do NOT describe what needs to be done — call the tool now. Call update_task_status("${task.path}", "done", "<summary>") immediately, or update_task_status("${task.path}", "failed", "<reason>") if it cannot be done. No text response — tool call only.`;

        if (!challenge && !isContinuation) historyCleared = false;
        const _lastResult: any = await _runnerTurn(prompt);
        const lastMsg: string = typeof _lastResult === 'string' ? _lastResult : (_lastResult?.text ?? '');

        if (!_runnerRunning || _runnerAbort) break;

        // A turn that died on an error (network lost while the tablet slept) came back at once;
        // re-prompting immediately burned the episode's turns in seconds and moved on to the next
        // task. Wait for the network and back off before the next attempt.
        if (typeof _lastResult === 'object' && _lastResult?.finishSignal === 'error') {
            const t0 = Date.now();
            while (!_runnerAbort && typeof navigator !== 'undefined' && navigator.onLine === false && Date.now() - t0 < 600_000) await _sleepMs(1000);
            await _sleepMs(Math.min(30_000, 3_000 * turn));
            if (_runnerAbort) break;
        }

        // The runner's agent (director) declares "BLOCKED: <reason>", which _stripTerminal removes
        // from the returned text — so a text match for "STATUS: blocked" (the worker footer) never
        // saw it and blocked tasks were retried/replanned instead of pausing for the user.
        // runAgentTurn reports the declaration as finishSignal 'blocked'; the text is the reason.
        const _signal = typeof _lastResult === 'object' ? _lastResult?.finishSignal : null;
        const _statusBlocked = lastMsg.match(/STATUS:\s*blocked(?:[:\s-]+([^\n]+))?/i);
        // Out of steps, not blocked: keep going (the status check below still ends the episode if the task got marked).
        const _stepLimited = shouldContinueAfterStepLimit(_lastResult, stepLimitContinues);
        if (!_stepLimited && (_signal === 'blocked' || _statusBlocked)) {
            blocked       = true;
            // The question: the BLOCKED line if it is still there, else the reply's last line (the prompt asks for it last). The first line
            // was a preamble ("I need to know one thing.") and the user saw no question (found while checking AE-22, 2026-10-30).
            const _blockedLine = /^\s*\**BLOCKED\**:?\s*(.+)$/im.exec(lastMsg)?.[1];
            blockedReason = (_statusBlocked?.[1] ?? _blockedLine ?? lastMsg.trim().split('\n').filter(l => l.trim()).pop() ?? '').trim().slice(0, 200)
                || 'Task blocked — needs user input';
            // "logtool.py is missing": the task says what to write, so a file that is not there is the task's to create; the question stopped the board for the
            // user in 5 of 8 kanbanflow set 3 `datapipe` runs and in 4 `vague` runs (a conditional "if there is an app.js"). Asked once, with the way out, and only while a turn is left to carry it (on the last turn the question is the user's: review of dde5141).
            if (!challenged && turn < _MAX_TURNS_PER_EPISODE && _MISSING_FILE_RE.test(blockedReason) && /\bfiles?\b|\b[\w-]+\.[A-Za-z]{1,5}\b|\b(?:Dockerfile|Makefile|Procfile|Gemfile|Jenkinsfile|Vagrantfile)\b/i.test(blockedReason)) {   // names a file: "the API key is missing" is not this
                challenged = true; blocked = false; blockedReason = '';
                challengeNext = `You stopped to ask about a missing file: a file that the task tells you to write is yours to create, so create it and carry on. If the task only applies when that file exists, it has nothing to do: set it to done and say so. Stop for the user only for a value or decision that nothing in the workspace can give, and then end with "BLOCKED: <the one thing you need>".`;
                continue;
            }
            break;
        }

        if (typeof _lastResult === 'object' && _lastResult?.finishSignal === 'error' && _isRateLimit(lastMsg, oaiEndpoint()) && _switchToFreeModel()) {
            _clearHistory(); historyCleared = true;   // the next model has no history: it gets the whole task prompt, not the reminder that follows a first turn
            continue;
        }

        const _ended = await _endStatus();
        if (_ended === 'done')   { success    = true;                          break; }
        if (_ended === 'failed') { failReason = 'Task marked failed/impossible'; break; }

        if (_stepLimited) {
            stepLimitContinues++;
            continueNext = true;
            _appendRunnerLog(task.fm.id || '', `${task.fm.title || task.path}`, 'info', `step limit reached: continuing (${stepLimitContinues})`);
        }
    }

    if (!success && !blocked && !failReason && turn >= _MAX_TURNS_PER_EPISODE) {
        // One replan attempt before giving up
        let taskContent: string = '';
        try { taskContent = await agentReadFile(task.path); } catch {}
        const replanPrompt =
            `You have used ${turn} turns on "${task.fm.title || task.path}" without marking it done. ` +
            `Briefly assess what is blocking completion, then complete the remaining work in a single focused action. ` +
            `Call update_task_status("${task.path}", "done", "<summary>") when finished, or ` +
            `update_task_status("${task.path}", "failed", "<reason>") if it cannot be done.\n\n` +
            `Current task file:\n${taskContent.slice(0, 1200)}`;
        await _runnerTurn(replanPrompt);
        await _waitUntilQuiet();
        try {
            const content = await agentReadFile(task.path);
            const fm = parseFrontmatter(content);
            const s  = (fm.status || '').toLowerCase();
            if (s === 'done' || s === 'completed')    success    = true;
            else if (s === 'failed' || s === 'impossible') failReason = 'Task marked failed/impossible after replan';
            else failReason = 'Max turns reached without completion';
        } catch { failReason = 'Max turns reached without completion'; }
    }

    // success means the task file reads "done". When that came through update_task_status the QA gates
    // already ran in transitionTask, and re-running them demoted the finished task to in-progress (a second
    // acceptance review that failed left it out of Done). But an agent can also write "status: done" straight
    // into the file (write_file, replace_in_file, the shell), which skips every gate: only that case is
    // reviewed here, through the same in-progress -> done transition.
    if (success && !_runnerAbort && getQaEnabled() && !gatesPassedDone(task.path)) {
        _appendRunnerLog(task.fm.id || '', `${task.fm.title || task.path}`, 'info', 'task file was marked done without update_task_status: running the completion gates');
        await setTaskStatus(task.path, 'in-progress');
        const r = await transitionTask(task.path, 'done');
        if (!r.transitioned) { success = false; failReason = r.reason || 'QA blocked at done gate'; }
    }

    // Ensure task file always ends in a terminal status — catches all exit paths
    // (max turns, STATUS:blocked text signal, QA gate, narration-without-action).
    if (!_runnerAbort) {
        try {
            const content = await agentReadFile(task.path);
            const fm = parseFrontmatter(content);
            const s  = (fm.status || '').toLowerCase();
            const terminal = ['done', 'completed', 'failed', 'impossible', 'blocked'];
            if (!terminal.includes(s)) {
                // Agent didn't reach a terminal status — set one now.
                await setTaskStatus(task.path, success ? 'done' : 'blocked');
            }
            // Always append a runner note when the task ends non-successfully so there
            // is always an audit trail — even when the agent already called
            // update_task_status('blocked') and the status was already terminal above.
            if (!success) {
                const updated = await agentReadFile(task.path);
                const date    = new Date().toISOString().slice(0, 10);
                const note    = failReason || blockedReason || 'runner ended without completion';
                await agentWriteFile(task.path, updated.trimEnd() + `\n### ${date} — runner: ${note}\n`);
            }
        } catch (e: any) { console.warn('[runner] could not record the outcome:', e?.message ?? e); }
    }

    // Restore Director role for any follow-up (e.g. post-task chat).
    if (typeof clearMainAgentRole === 'function') clearMainAgentRole();

    // A steer that arrived after the last turn belongs to this task: the next one must not receive it (codex R372).
    if (_runnerPendingSteer.length) {
        _appendRunnerLog(task.fm.id || '', `${task.fm.title || task.path}`, 'info', `${_runnerPendingSteer.length} steering message(s) arrived after the task ended and were not delivered`);
        _runnerPendingSteer.length = 0;
    }

    // The episode is over when its chat is, not when the task file says done.
    if (!blocked) await _waitUntilQuiet(250);   // a blocked task pauses for the user at once
    await refreshTasks();

    return { success, blocked, blockedReason, failReason };
}

// ── Pause helpers ──────────────────────────────────────────────────────────

async function _waitWhilePaused(): Promise<void> {
    while (_runnerPaused && !_runnerAbort) {
        await new Promise(r => setTimeout(r, 300));
    }
}

function _waitForUnblock(): Promise<string> {
    _updateRunnerUI();
    return new Promise<string>(resolve => { _runnerUnblockResolve = resolve; });
}

function runnerSendUnblock() {
    const inp = document.getElementById('runner-unblock-input') as HTMLInputElement | null;
    const val = inp ? inp.value.trim() : '';
    if (inp) inp.value = '';
    runnerSendUnblockWith(val);
}

function runnerSendUnblockWith(val: string) {
    _runnerPaused      = false;
    _runnerPauseReason = '';
    if (_runnerUnblockResolve) {
        _runnerUnblockResolve(val);
        _runnerUnblockResolve = null;
    }
    _updateRunnerUI();
}

async function runnerInterrupt() {
    const inp = document.getElementById('runner-interrupt-input') as HTMLInputElement | null;
    const val = inp ? inp.value.trim() : '';
    if (inp) inp.value = '';
    if (!val) return;
    runnerSteer(val);
}

// ── UI ─────────────────────────────────────────────────────────────────────

// A page reload ends the run (its state lives in this module), and the page came back Idle with nothing said: the task in
// flight stayed In Progress and the rest open (Autopilot exploration 2026-10-27, AE-03; Safari reloads background tabs). What
// the run was doing is kept in sessionStorage, which survives a reload of this tab only, and the reloaded page says so. It does
// not restart by itself: a run that crashed the tab would crash it again.
const _RUN_STATE_KEY = 'fg_runner_active';
let _runnerTaskLabel = '';
let _autoResuming = false;   // the interrupted run is started again by checkInterruptedRun (the tab died in a tool call)
let _interruptedNote = '';   // shown as the idle status until a run starts
function _persistRunState(): void {
    try {
        if (!_runnerRunning) { sessionStorage.removeItem(_RUN_STATE_KEY); return; }
        sessionStorage.setItem(_RUN_STATE_KEY, JSON.stringify({ all: _runnerAll, task: _runnerTaskLabel, paused: _runnerPaused ? _runnerPauseReason : '', t: Date.now() }));
    } catch {}
}

async function _reportInterruptedRun(st: any): Promise<void> {
    if (!st || _runnerRunning) return;
    let open = 0;
    try { open = (await loadTaskFiles()).filter((t: Task) => ['todo', 'open', 'in-progress', 'in-review'].includes(canonTaskStatus(t.fm.status))).length; } catch {}
    if (_runnerRunning) return;
    const what = st.all ? 'Autopilot' : 'The task run';
    const on = st.task ? ` while on ${st.task}` : '';
    const asked = st.paused ? ` It was paused: ${String(st.paused).slice(0, 200)}` : '';
    if (_autoResuming) {
        _appendRunnerLog(null, `${what} was interrupted when the browser tab crashed in a tool call${on}.${asked}`, 'info', open ? `${open} task${open > 1 ? 's' : ''} open: starting again` : '');
        return;
    }
    const msg = `${what} was interrupted by a page reload${on}.${asked}`;
    _appendRunnerLog(null, msg, 'info', open ? `${open} task${open > 1 ? 's' : ''} open: press ${st.all ? 'Autopilot' : 'Run'} to continue` : '');
    _interruptedNote = open ? `Interrupted by a reload: ${open} task${open > 1 ? 's' : ''} open. Press ${st.all ? 'Autopilot' : 'Run'} to continue` : 'Interrupted by a reload';
    _updateRunnerUI();
    toggleRunnerZone(true);
}

// At page load: a run this tab had going when it reloaded is reported on the Tasks tab, which is opened for it.
// An Autopilot run whose tab died inside a tool call (a test run, a worker, a completion gate; 3 of 3 uploaded sessions) is started again, up to 3 times an hour:
// the user was away and the board stood still with tasks open. The agent of the first turn is told what crashed (turn-context takeCrashNote) and not to repeat it.
// A reload the user made, or a tab that died with nothing running, still waits for the Autopilot button.
function _mayAutoResume(): boolean { return spendAutoRecovery('fg_runner_autoresume'); }
function checkInterruptedRun(): void {
    let state: any = null;
    try { state = JSON.parse(sessionStorage.getItem(_RUN_STATE_KEY) || 'null'); } catch {}
    if (!state) return;
    const crashed = state.all && !state.paused && tabDiedInToolCall();
    _autoResuming = !!crashed && _mayAutoResume();
    if (typeof activateTab === 'function') activateTab('tasks');   // runs initRunner
    else initRunner();
    if (_autoResuming) setTimeout(() => {
        if (_runnerRunning) return;
        runnerAutopilot();   // a new run starts a new log
        _appendRunnerLog(null, `Autopilot was interrupted when the browser tab crashed in a tool call${state.task ? ` while on ${state.task}` : ''}: started again`, 'info', '');
    }, 1500);
}

// "Running…" while the model answers; after three failed requests in a row, that it does not, for how long and why (AE-13).
function _renderRunnerStatus() {
    const statusEl = document.getElementById('runner-status');
    if (!statusEl) return;
    const running = _runnerRunning && !_runnerPaused;
    const fails = running ? (modelFailureRun?.() ?? { n: 0, since: 0, message: '' }) : { n: 0, since: 0, message: '' };
    const down = fails.n >= 3;
    if (!_runnerRunning)     statusEl.textContent = _interruptedNote || 'Idle';
    else if (_runnerPaused)  statusEl.textContent = `Paused: ${_runnerPauseReason}`;
    else if (down) {
        const sec = Math.round((Date.now() - fails.since) / 1000);
        const span = sec < 90 ? `${Math.max(sec, 1)} s` : `${Math.round(sec / 60)} min`;
        statusEl.textContent = `Running… the model is not answering: ${fails.n} failed requests in ${span} (${fails.message}); retrying`;
    }
    else                     statusEl.textContent = 'Running…';
    statusEl.classList.toggle('runner-running', running);
    statusEl.classList.toggle('runner-model-down', down);
}
try { window.addEventListener('fg-model-failures', () => _renderRunnerStatus()); } catch {}

function _updateRunnerUI() {
    _persistRunState();
    const runBtn      = document.getElementById('runner-run-btn');
    const autoBtn     = document.getElementById('autopilot-btn') as HTMLButtonElement | null;
    const pauseBtn    = document.getElementById('runner-pause-btn');
    const resumeBtn   = document.getElementById('runner-resume-btn');
    const restartBtn  = document.getElementById('runner-restart-btn');
    const stopBtn     = document.getElementById('runner-stop-btn');
    const inputBar    = document.getElementById('runner-input-bar');
    const interruptBar = document.getElementById('runner-interrupt-bar');

    const idle    = !_runnerRunning;
    const running = _runnerRunning && !_runnerPaused;
    const paused  = _runnerRunning && _runnerPaused;

    if (runBtn)      runBtn.style.display      = idle    ? 'inline-block' : 'none';
    // Hidden while anything runs, like Run; the runner's Stop button stops either mode.
    if (autoBtn)     autoBtn.style.display     = idle    ? 'inline-block' : 'none';
    if (pauseBtn)    pauseBtn.style.display    = running  ? 'inline-block' : 'none';
    if (resumeBtn)   resumeBtn.style.display   = paused   ? 'inline-block' : 'none';
    if (restartBtn)  restartBtn.style.display  = _runnerRunning ? 'inline-block' : 'none';
    if (stopBtn)     stopBtn.style.display     = _runnerRunning ? 'inline-block' : 'none';
    const asking = paused && _runnerAsking;
    if (inputBar)    inputBar.style.display    = asking   ? 'flex' : 'none';
    if (interruptBar) interruptBar.style.display = running ? 'flex' : 'none';

    _renderRunnerStatus();

    // Glow the Tasks rail nav button and the Runner label while the loop is active.
    const tasksRailBtn = document.querySelector('.left-rail .rail-nav-btn[data-tab="tasks"]');
    if (tasksRailBtn) tasksRailBtn.classList.toggle('runner-glow', _runnerRunning);
    // Per-card play buttons are only offered while the runner is idle.
    document.querySelector('.tab-panel[data-panel="tasks"]')?.classList.toggle('runner-active', _runnerRunning);
    const runnerLabel  = document.querySelector('.runner-label');
    if (runnerLabel)  runnerLabel.classList.toggle('runner-running', running);

    // Auto-expand runner zone when loop becomes active; don't auto-collapse on idle
    // so the session log stays visible after a run.
    if (_runnerRunning) toggleRunnerZone(true);
    // A user viewing another chat on the Chat tab gets the question and a reply box there (AE-22).
    try { (window as any).chatViewerShowQuestion?.(asking ? _runnerPauseReason || 'it asked a question' : null); } catch {}
    // Paused for the user: the answer goes in the reply box, so put the cursor there.
    if (asking && !document.body.classList.contains('fg-viewing-other')) { try { (document.getElementById('runner-unblock-input') as HTMLTextAreaElement | null)?.focus(); } catch {} }
}

export function _updateRunnerCurrentTask(task: Task | null): void {
    const id = task?.fm.id ? `#${task.fm.id} ` : '';
    const label = task ? `${id}${task.fm.title || task.path}` : '';
    _runnerTaskLabel = label;
    _persistRunState();
    const el = document.getElementById('runner-current-task');
    if (!el) return;
    if (!task) { el.textContent = '—'; return; }
    const chatId = _runnerChatId;
    if (chatId) {
        // Clickable link that switches to the runner's chat; stopPropagation
        // prevents the runner-header onclick (toggleRunnerZone) from firing too.
        // Built with DOM methods: the label comes from task files, which agents write and
        // projects import, so it must never be parsed as HTML.
        const a = document.createElement('a');
        a.className = 'runner-chat-link';
        a.href = '#';
        a.title = 'Open chat';
        a.textContent = label;
        a.onclick = (e) => {
            e.preventDefault(); e.stopPropagation();
            if (typeof switchToChat === 'function') switchToChat(chatId).catch(() => {});
            if (typeof activateTab  === 'function') activateTab('chat');
        };
        el.replaceChildren(a);
    } else {
        el.textContent = label;
    }
}

function _renderRunnerLog() {
    const el = document.getElementById('runner-session-log');
    if (!el) return;
    if (!_runnerSessionLog.length) {
        el.innerHTML = '<span class="runner-log-empty">No tasks completed this session.</span>';
        return;
    }
    // Built with DOM methods: titles, ids and reasons come from task files and model output, so they
    // must never be parsed as HTML (same rule as _updateRunnerCurrentTask).
    const span = (cls: string, text: string) => {
        const s = document.createElement('span');
        s.className = cls;
        s.textContent = text;
        return s;
    };
    el.replaceChildren(..._runnerSessionLog.slice().reverse().map(e => {
        const icon = e.outcome === 'done' ? '\u2713' : e.outcome === 'info' ? '\u25CF' : '\u2717';
        const cls  = e.outcome === 'done' ? 'runner-log-done' : e.outcome === 'info' ? 'runner-log-info' : 'runner-log-fail';
        const id   = e.taskId ? `#${e.taskId} ` : '';
        const row  = document.createElement('div');
        row.className = `runner-log-entry ${cls}`;
        row.append(span('runner-log-icon', icon), ' ', span('runner-log-time', String(e.time ?? '')), ' ',
                   span('runner-log-title', `${id}${e.title ?? ''}`));
        if (e.reason) row.append(' ', span('runner-log-reason', `— ${e.reason}`));
        return row;
    }));
}

export function _appendRunnerLog(taskId: string | null, title: string, outcome: string, reason: string): void {
    _runnerSessionLog.push({
        time:    new Date().toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }),
        taskId:  taskId || '',
        title:   title  || '',
        outcome,
        reason:  reason || '',
    });
    _renderRunnerLog();
}

function toggleRunnerZone(forceExpand?: boolean): void {
    const zone = document.getElementById('runner-zone');
    const btn  = document.getElementById('runner-zone-toggle');
    if (!zone) return;
    // true = open, false = close, omitted = flip. (The forced branches were inverted: the call that
    // auto-opens the zone while the loop runs collapsed it, hiding the reply box at a pause.)
    const expand = forceExpand ?? zone.classList.contains('collapsed');
    zone.classList.toggle('collapsed', !expand);
    if (btn) btn.innerHTML = expand ? '&#9650;' : '&#9660;';
}

function initRunner() {
    let interrupted: any = null;
    try { interrupted = JSON.parse(sessionStorage.getItem(_RUN_STATE_KEY) || 'null'); } catch {}
    _updateRunnerUI();   // not running: clears the record, read above
    _renderRunnerLog();
    if (interrupted) _reportInterruptedRun(interrupted).catch(() => {});
}

// Window bridge for classic scripts and inline handlers (ESM migration).
// Task files this run has started: a later update_task_status on one that is gone means it was deleted, not that it is new (AE-15).
const _runnerStartedPaths = new Set<string>();
function runnerStartedTask(path: string): boolean { return _runnerRunning && _runnerStartedPaths.has(path); }

/** What the paused run waits for, or null when it is not paused. */
function getRunnerPauseReason(): string | null { return _runnerRunning && _runnerPaused && _runnerAsking ? (_runnerPauseReason || 'it asked a question') : null; }

/** What the user answered while the run was on `title`: the acceptance review cannot see the chat, only the code. */
function getRunnerUserAnswers(title: string): { question: string; answer: string }[] {
    return _runnerUserNotes.filter(n => n.task === title && n.epoch === workspaceEpoch()).map(n => ({ question: n.question, answer: n.answer }));   // answers given in a project that was since replaced are not this task's (review of 0e6582a)
}
Object.assign(window, { getRunnerUserAnswers, getRunnerPauseReason, runnerSendUnblockWith, runnerStartedTask, runnerStart, runnerAutopilot, runnerPause, runnerResume, runnerStartTask, runnerStop, runnerAbort, runnerSteer, runnerRestart, runnerSendUnblock, runnerInterrupt, initRunner, checkInterruptedRun, isRunnerRunning, getRunnerChatId, toggleRunnerZone });
