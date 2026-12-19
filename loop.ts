// loop.ts — FreeGent: /loop, a prompt that is sent again each time the message queue has run dry.
//
// Pure module (no DOM, no imports), shared by the WebUI, the TUI and the command line.
//
//     /loop <prompt>                 send the prompt, then again after every turn, until stopped (Stop, /stop, Ctrl+C or a bare /loop)
//     /loop 5x <prompt>              at most 5 runs in all (also "5 times", "x5")
//     /loop 30m <prompt>             no new run after 30 minutes (also 90s, 2h, 1h30m; "for 30m")
//     /loop until 17:30 <prompt>     no new run after that time of day, today or else tomorrow (also "until 5pm", "until 5:30pm")
//     /loop                          reset: end the loop that is running
//
// The limits are the FIRST words and may be combined, in either order ("/loop 10x for 2h <prompt>"): the loop ends at whichever comes first.
// A word that is not a limit starts the prompt, so "/loop 5 ways to sort" loops the prompt "5 ways to sort"; a bare number is not a count.
// A run in progress is never cut off by a time limit; the limit decides whether another one starts.
//
// The loop does not run turns itself. When the queue has nothing for the open chat, the host asks `nextLoopPrompt()` and puts the text it
// returns into the queue as the next message, so what the person typed meanwhile (queued messages, steering) runs first, in the normal way.

export interface LoopSpec { prompt: string; maxRuns: number | null; deadline: number | null }
export interface LoopState extends LoopSpec { chatId: string | null; runs: number; startedAt: number }
export type LoopCommand =
    | { op: 'reset' }
    | ({ op: 'start' } & LoopSpec)
    | { op: 'error'; message: string };

export const LOOP_USAGE = 'Usage: /loop [5x] [30m] [until 17:30] <prompt> — repeat the prompt after every turn; /loop alone ends the loop.';

const UNIT_MS: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
/** "90s", "30m", "2h", "1h30m": milliseconds, or null when the word is not a duration. */
export function parseDuration(word: string): number | null {
    const m = /^((?:\d+(?:\.\d+)?[smhd])+)$/i.exec(word);
    if (!m) return null;
    let ms = 0;
    for (const p of m[1].matchAll(/(\d+(?:\.\d+)?)([smhd])/gi)) ms += parseFloat(p[1]) * UNIT_MS[p[2].toLowerCase()];
    return ms > 0 ? ms : null;
}
/** The next moment the clock reads this time ("17:30", "5pm", "5:30pm"), strictly after `now`; null when it is not a time of day. */
export function parseTimeOfDay(word: string, now: Date): number | null {
    const m = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/i.exec(word);
    if (!m || (!m[2] && !m[3])) return null;   // "5" alone is a number, not a time
    let h = +m[1]; const min = m[2] ? +m[2] : 0, ap = m[3]?.toLowerCase();
    if (min > 59) return null;
    if (ap) { if (h < 1 || h > 12) return null; h = (h % 12) + (ap === 'pm' ? 12 : 0); } else if (h > 23) return null;
    const t = new Date(now); t.setHours(h, min, 0, 0);
    if (t.getTime() <= now.getTime()) t.setDate(t.getDate() + 1);
    return t.getTime();
}

/** Read what follows "/loop": the limits in the first words, then the prompt. */
export function parseLoopCommand(arg: string, now: Date = new Date()): LoopCommand {
    const words = arg.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return { op: 'reset' };
    let maxRuns: number | null = null, deadline: number | null = null, i = 0;
    const setRuns = (n: number) => { maxRuns = maxRuns === null ? n : Math.min(maxRuns, n); };
    const setTime = (t: number) => { deadline = deadline === null ? t : Math.min(deadline, t); };
    for (; i < words.length; i++) {
        const w = words[i], lw = w.toLowerCase(), next = words[i + 1]?.toLowerCase();
        let m: RegExpExecArray | null;
        if ((m = /^(\d+)x$/.exec(lw) ?? /^x(\d+)$/.exec(lw))) { if (+m[1] < 1) return { op: 'error', message: 'A loop needs at least one run.' }; setRuns(+m[1]); continue; }
        if (/^\d+$/.test(lw) && (next === 'times' || next === 'time')) { if (+lw < 1) return { op: 'error', message: 'A loop needs at least one run.' }; setRuns(+lw); i++; continue; }
        const d = parseDuration(lw);
        if (d !== null) { setTime(now.getTime() + d); continue; }
        if (/^(?:\d+(?:\.\d+)?[smhd])+$/i.test(lw)) return { op: 'error', message: `"${w}" is no time to loop for: use a duration above zero, like 30m.` };   // a zero duration was taken as the prompt, and the loop ran without end
        if (lw === 'until' && !words[i + 1]) return { op: 'error', message: '"until" needs a time of day (17:30, 5pm or 5:30pm).' };
        if (lw === 'until' && words[i + 1]) {
            const t = parseTimeOfDay(words[i + 1], now);
            if (t === null) return { op: 'error', message: `"${words[i + 1]}" is not a time of day (use 17:30, 5pm or 5:30pm).` };
            setTime(t); i++; continue;
        }
        if (lw === 'for' && next && (parseDuration(next) !== null || /^\d+x$/.test(next) || /^\d+$/.test(next) && /^times?$/.test(words[i + 2]?.toLowerCase() ?? ''))) continue;   // "for 30m", "for 3 times"
        break;
    }
    const prompt = i < words.length ? arg.trim().replace(new RegExp(`^(?:\\S+\\s+){${i}}`), '') : '';   // the request keeps its own line breaks
    if (!prompt) return { op: 'error', message: `The loop has no prompt. ${LOOP_USAGE}` };
    return { op: 'start', prompt, maxRuns, deadline };
}

/** "5 runs", "until 17:30", "until stopped": the limits in words. */
export function describeLimits(s: LoopSpec): string {
    const parts: string[] = [];
    if (s.maxRuns !== null) parts.push(`${s.maxRuns} run${s.maxRuns === 1 ? '' : 's'} at most`);
    if (s.deadline !== null) parts.push(`no new run after ${new Date(s.deadline).toLocaleString([], { hour: '2-digit', minute: '2-digit', ...(s.deadline - Date.now() > 20 * 3_600_000 ? { month: 'short', day: 'numeric' } : {}) })}`);
    return parts.length ? parts.join(', ') : 'until stopped';
}

// ── The running loop (one per process) ────────────────────────────────────────

let _loop: LoopState | null = null;
const _listeners = new Set<(s: LoopState | null, why: string) => void>();
const _notify = (why: string) => { for (const f of _listeners) { try { f(_loop, why); } catch (e: any) { console.warn('[loop] a listener threw:', e?.message); } } };   // one listener's error must not stop the others or the loop

export function onLoopChange(fn: (s: LoopState | null, why: string) => void): () => void { _listeners.add(fn); return () => { _listeners.delete(fn); }; }
export function activeLoop(): LoopState | null { return _loop; }

/** Begin a loop in a chat, replacing any other. The caller sends the first run (the returned prompt); that run is counted here. */
export function startLoop(spec: LoopSpec, chatId: string | null, now: number = Date.now()): LoopState {
    _loop = { ...spec, chatId, runs: 1, startedAt: now };
    _notify('started');
    return _loop;
}
/** End the loop. Returns false when none was running. */
export function stopLoop(why = 'stopped'): boolean {
    if (!_loop) return false;
    _loop = null; _notify(why);
    return true;
}
/**
 * Called when the queue has nothing for `chatId`. The text of the next run (counted), or null when the loop belongs to another chat,
 * or has reached a limit (the loop is then ended, and `onLoopChange` hears why).
 */
export function nextLoopPrompt(chatId: string | null, now: number = Date.now()): string | null {
    const l = _loop;
    if (!l || (l.chatId && l.chatId !== chatId)) return null;   // a loop bound to a chat does not fire where no chat is known (null)
    if (l.maxRuns !== null && l.runs >= l.maxRuns) { _loop = null; _notify(`finished: ${l.runs} run${l.runs === 1 ? '' : 's'}`); return null; }
    if (l.deadline !== null && now >= l.deadline) { _loop = null; _notify(`finished: time limit reached after ${l.runs} run${l.runs === 1 ? '' : 's'}`); return null; }
    l.runs++;
    _notify('run');
    return l.prompt;
}

export function describeLoop(l: LoopState | null = _loop): string {
    return l ? `Loop: run ${l.runs}${l.maxRuns !== null ? `/${l.maxRuns}` : ''} (${describeLimits(l)}) — ${l.prompt.length > 80 ? l.prompt.slice(0, 80) + '…' : l.prompt}` : 'No loop is running.';
}
