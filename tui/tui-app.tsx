// tui-app.tsx — Ink component tree for the FreeGent TUI.
// Layout (full-width, Claude Code style):
//
//   ┌──────────────────────────────────────────────────────────────┐
//   │  openai|gpt-4o  ● ready  ctx 3.4K/1050.0K        Alt+H help  │ ← status bar
//   ├──────────────────────────────────────────────────────────────┤
//   │                                                              │
//   │  Event log  (scrollable, fills all available rows)           │
//   │                                                              │
//   ├──────────────────────────────────────────────────────────────┤
//   │  Panel (12 rows when open — dismiss with Esc or same Alt+key)│
//   ├──────────────────────────────────────────────────────────────┤
//   │  > user input_                                               │ ← always visible
//   └──────────────────────────────────────────────────────────────┘

import { fmtDelay } from '../retry.js';
import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Box, Text, useInput, useWindowSize, useApp } from 'ink';
import * as Store from './tui-store.js';
import { sendMessage, stopAgent, startNewSession, showRestoredConversation, retryLast, rewindLast, rewindToTurn, rerunTurn, rerunFromStep, setMouseHandler, setScrollHandler, runCompact, runGoal, runLoop, listWorkspaceSessions, resumeSession, isTurnBusy } from '../fg-tui.js';
import { goalRunning } from '../goal.js';
import { activeLoop } from '../loop.js';
import { forceSkillsNextTurn } from '../turn-context.js';
import { dom } from '../headless-runner.js';
import { KEYS } from '../storage-keys.js';
import { addableMainModelSpecs, addMainModel, getActiveMainModelList, getMainModelList, getPausedMainModels, loadCfWorkerKeys,
    moveMainModels, removeMainModel, resetModelSelections, setMainModelPaused, specBlockedByPrivacy, specHasKey, getToolApproval, getThinkingLevel } from '../config.js';
import { getCooldownRemaining, modelFriendlyName } from '../models/model-router.js';
import { layoutWindow, lazyHeights, wrapRows, cursorWindow, stripControls } from '../log-layout.js';
import { prevBoundary, nextBoundary, deleteBackward, deleteForward } from '../input-edit.js';
import { SETTINGS_DEF, keyedFields, numberFieldError, expandCount, RAW_COUNT_KEYS, type FieldDef } from '../panel-defs.js';
import { THINKING_LEVELS, isThinkingLevel } from '../settings-defs.js';
import { _stripTerminal } from '../turn-protocol.js';
import * as InputHistory from './tui-input-history.js';
import { inputLogPath, appendInputLog } from './tui-input-log.js';
import { getChatHistory } from '../chat-history.js';
import { activeChatId } from '../state.js';
import { friendlyLabel } from '../step-label.js';

// ── Click registry ─────────────────────────────────────────────────────────────
// Maps "row:colFrom:colTo" → action. SectionLabel components populate this after
// each render using yoga node absolute positions. alternateScreen ensures that
// yoga row 0 == terminal row 0, so click coordinates map directly.

const _clickTargets = new Map<string, () => void>();

function _registerClick(row: number, colFrom: number, colTo: number, action: () => void) {
    _clickTargets.set(`${row}:${colFrom}:${colTo}`, action);
}

function _handleMouseClick(row: number, col: number) {
    // The narrowest target under the pointer: a button inside a row that toggles as a whole (the turn header's Rewind and Rerun).
    let best: { width: number; action: () => void } | null = null;
    for (const [key, action] of _clickTargets) {
        const [r, cf, ct] = key.split(':').map(Number);
        if (r === row && col >= cf && col <= ct && (!best || ct - cf < best.width)) best = { width: ct - cf, action };
    }
    best?.action();
}

// A clickable piece of text (a button): registers the screen cells it covers after each render, like the section labels.
function ClickText({ label, onClick, color, truncate = false, mnemonic = false }: {
    label: string; onClick: () => void; color?: string; truncate?: boolean; mnemonic?: boolean;
}) {
    const ref = useRef<any>(null);
    const prevKey = useRef<string | null>(null);
    useEffect(() => {
        if (prevKey.current) { _clickTargets.delete(prevKey.current); prevKey.current = null; }
        const node = ref.current;
        if (!node?.yogaNode) return;
        const w = node.yogaNode.getComputedWidth();
        if (w === 0) return;
        const row = _absTop(node), col = _absLeft(node);
        const key = `${row}:${col}:${col + w - 1}`;
        _registerClick(row, col, col + w - 1, onClick);
        prevKey.current = key;
        return () => { _clickTargets.delete(key); prevKey.current = null; };
    });
    return (
        <Box ref={ref} marginRight={1}>
            <Text color={color ?? 'cyan'} wrap={truncate ? 'truncate-end' : undefined}>
                {mnemonic ? <>[<Text underline>{label[0]}</Text>{label.slice(1)}]</> : label}
            </Text>
        </Box>
    );
}

// Rewind asks first (it removes the later messages and restores the files, and neither can be undone); Rerun of a turn does not, as in the WebUI.
function _askRewind(turn: Store.TurnState) {
    Store.askConfirm({
        text: 'Rewind to before this message? The messages after it are removed and the workspace is restored to how it was then. This cannot be undone.',
        choices: [{ key: 'y', label: 'Rewind', run: () => { void rewindToTurn(turn); } }, { key: 'n', label: 'Cancel', run: () => {} }],
    });
}
function _askRerunStep(turn: Store.TurnState, step: Store.StepState) {
    const canReset = !!turn.origin;
    Store.askConfirm({
        text: 'Rerun the turn from this step? This step and everything after it are removed.' + (canReset ? '' : ' (The workspace cannot be reset: the start of this turn was not copied.)'),
        choices: [
            { key: 'y', label: 'Rerun', run: () => { void rerunFromStep(turn, step, { resetWorkspace: false }); } },
            ...(canReset ? [{ key: 'w', label: 'Rerun and reset the workspace to the start of the turn', run: () => { void rerunFromStep(turn, step, { resetWorkspace: true }); } }] : []),
            { key: 'n', label: 'Cancel', run: () => {} },
        ],
    });
}

// Scroll-target registry: "rowFrom:rowTo" → (dir: 1|-1) => void.
// SectionContent boxes register themselves here; scroll events are dispatched by row.
const _scrollTargets = new Map<string, (dir: 1 | -1) => void>();

function _handleMouseScroll(row: number, _col: number, dir: 1 | -1) {
    for (const [key, action] of _scrollTargets) {
        const [rf, rt] = key.split(':').map(Number);
        if (row >= rf && row <= rt) { action(dir); return; }
    }
    // Default: scroll the event log (dir +1 = up = older, -1 = down = newer)
    Store.scroll(dir);
}

function _absTop(node: any): number {
    let v = 0, n = node;
    while (n) { v += n.yogaNode?.getComputedTop() ?? 0; n = n.parentNode; }
    return v;
}
function _absLeft(node: any): number {
    let v = 0, n = node;
    while (n) { v += n.yogaNode?.getComputedLeft() ?? 0; n = n.parentNode; }
    return v;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const PANEL_HEIGHT      = 12;  // rows used by any open panel
const STATUS_HEIGHT     = 1;   // top status bar
const INPUT_HEIGHT      = 1;   // input line (may render 1–3 rows; use min for EventLog sizing)
const MAX_SECTION_LINES = 10;  // max visible lines per expanded section; rest is mouse-scrollable

// ── Store hook ────────────────────────────────────────────────────────────────

function useStore(): Store.AppState {
    const [, forceUpdate] = useState(0);
    useEffect(() => {
        return Store.subscribe(() => forceUpdate(n => n + 1));
    }, []);
    return Store.getState();
}

// ── Turn header (clickable to collapse) ───────────────────────────────────────

function TurnHeader({ turn, turnIndex }: { turn: Store.TurnState; turnIndex: number }) {
    const ref = useRef<any>(null);
    const prevKey = useRef<string | null>(null);

    useEffect(() => {
        if (prevKey.current) { _clickTargets.delete(prevKey.current); prevKey.current = null; }
        const node = ref.current;
        if (!node?.yogaNode) return;
        const w = node.yogaNode.getComputedWidth();
        if (w === 0) return;
        const row = _absTop(node);
        const col = _absLeft(node);
        const key = `${row}:${col}:${col + w - 1}`;
        _registerClick(row, col, col + w - 1, () => Store.toggleTurnCollapse(turn));
        prevKey.current = key;
        return () => { _clickTargets.delete(key); prevKey.current = null; };
    });

    const elapsed = turn.done && turn.steps.length
        ? ` ${((turn.steps.at(-1)!.startTime + turn.steps.at(-1)!.elapsed * 1000 - turn.startTime) / 1000).toFixed(1)}s`
        : '';
    // Rewind and Rerun, as on the WebUI's turns: only for a turn started by a message, and not while a reply is running or a question is open.
    const st = Store.getState();
    const canAct = !!turn.origin && !turn.local && turn.done && !st.agentRunning && !st.confirm;

    return (
        <Box ref={ref}>
            <Text dimColor bold>
                {turn.collapsed ? '▶' : '▼'}{` Turn ${turnIndex}${elapsed}${turn.done && turn.endTime ? ` ${Store.clockTime(turn.endTime)}` : ''}`}
            </Text>
            {!turn.done && <Text color="yellow"> (running)</Text>}
            {canAct && (
                <Box marginLeft={2}>
                    <ClickText label="[⏮ Rewind]" onClick={() => _askRewind(turn)} />
                    <ClickText label="[↺ Rerun]" onClick={() => { void rerunTurn(turn); }} />
                    {turn.origin!.model ? <Text dimColor>{turn.origin!.model}</Text> : null}
                </Box>
            )}
        </Box>
    );
}

// ── Step display ──────────────────────────────────────────────────────────────

const STATUS_SYMBOL: Record<Store.StepStatus, string> = {
    running:   '●',
    done:      '✓',
    aborted:   '✗',
    compact:   '⊟',
    truncated: '⚠',
};
const STATUS_COLOR: Record<Store.StepStatus, string> = {
    running:   'yellow',
    done:      'green',
    aborted:   'red',
    compact:   'cyan',
    truncated: 'magenta',
};

// ── Step animation ticker ─────────────────────────────────────────────────────
// One shared 200 ms interval drives all running-step animations (2 s / full cycle).
// Components subscribe only while `enabled`; the timer stops when all unsubscribe.

const _SPIN     = ['⠋','⠙','⠹','⠸','⠼','⠴','⠦','⠧','⠇','⠏'] as const;
const _TICK_MOD = _SPIN.length;  // 10

// Brightness triangle wave: dim → normal → bold → normal → dim  (2 ticks each level).
// Mapped onto Ink's dimColor / bold props so the glow stays a single yellow hue.
const _GLOW: Array<{ dimColor: boolean; bold: boolean }> = [
    { dimColor: true,  bold: false },  // 0 ╮ dim
    { dimColor: true,  bold: false },  // 1 ╯
    { dimColor: false, bold: false },  // 2 ╮ normal
    { dimColor: false, bold: false },  // 3 ╯
    { dimColor: false, bold: true  },  // 4 ╮ bright
    { dimColor: false, bold: true  },  // 5 ╯
    { dimColor: false, bold: false },  // 6 ╮ normal
    { dimColor: false, bold: false },  // 7 ╯
    { dimColor: true,  bold: false },  // 8 ╮ dim
    { dimColor: true,  bold: false },  // 9 ╯
];

let _animTick  = 0;
let _animTimer: ReturnType<typeof setInterval> | null = null;
const _animSubs = new Set<() => void>();

function _tickAnim() {
    _animTick = (_animTick + 1) % _TICK_MOD;
    for (const fn of _animSubs) fn();
}
function _animSub(fn: () => void)   { _animSubs.add(fn);    if (!_animTimer) _animTimer = setInterval(_tickAnim, 200); }
function _animUnsub(fn: () => void) { _animSubs.delete(fn); if (_animSubs.size === 0 && _animTimer) { clearInterval(_animTimer); _animTimer = null; } }

/** Returns the shared animation tick (0–9), updated every 200 ms, only while `enabled`. */
function useAnimTick(enabled: boolean): number {
    const [, bump] = useState(0);
    useEffect(() => {
        if (!enabled) return;
        const fn = () => bump(n => n + 1);
        _animSub(fn);
        return () => _animUnsub(fn);
    }, [enabled]);
    return _animTick;
}

// The TUI shows the role of a role-tagged thinking step ("Thinking:code_reviewer" → "Code Reviewer").
function _friendlyLabel(raw: string): string {
    const s = raw?.trim() ?? '';
    const ci = s.indexOf(':');
    if (/^Thinking:/i.test(s)) return s.slice(ci + 1).replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    return friendlyLabel(raw);
}

// Sections in display order: Prompt (sent context), Thinking, Output, raw Request
const SECTION_ORDER: Store.StepSection[] = ['Prompt', 'Thinking', 'Output', 'Request'];

function _hasSection(step: Store.StepState, s: Store.StepSection): boolean {
    return s === 'Output' ? !!step.output : s === 'Thinking' ? !!step.thinking
         : s === 'Prompt' ? !!step.prompt : !!step.request;
}

// The section a step shows open, if it has anything to show (see Store.shownSection for the default).
function _openSection(step: Store.StepState): Store.StepSection | null {
    const s = Store.shownSection(step);
    return s && _hasSection(step, s) ? s : null;
}

function SectionLabel({ step, section }: { step: Store.StepState; section: Store.StepSection }) {
    const ref = useRef<any>(null);
    const prevKey = useRef<string | null>(null);

    // "Glowing" = this section is actively streaming right now
    const streaming = step.status === 'running' && (
        section === 'Thinking' ? !!(step.thinking || step._buf.thinking) :
        section === 'Output'   ? !step._buf.thinking :
        false
    );
    const open = _openSection(step) === section;
    const tick = useAnimTick(streaming);
    // Glow applies when streaming but not open (open sections show cyan, no pulse)
    const glow = streaming && !open ? _GLOW[tick] : null;

    useEffect(() => {
        // Remove stale registration before setting new one
        if (prevKey.current) { _clickTargets.delete(prevKey.current); prevKey.current = null; }
        const node = ref.current;
        if (!node?.yogaNode) return;
        const w = node.yogaNode.getComputedWidth();
        if (w === 0) return;
        const row = _absTop(node);
        const col = _absLeft(node);
        const key = `${row}:${col}:${col + w - 1}`;
        _registerClick(row, col, col + w - 1, () => Store.toggleStepSection(step, section));
        prevKey.current = key;
        return () => { _clickTargets.delete(key); prevKey.current = null; };
    });

    return (
        <Box ref={ref} marginRight={1}>
            <Text
                color={open ? 'cyan' : streaming ? 'yellow' : undefined}
                bold={glow ? glow.bold : false}
                dimColor={glow ? glow.dimColor : (!open && !streaming)}
                underline={open}
            >
                {`[${section}]`}
            </Text>
        </Box>
    );
}

function StepView({ step, turn, width }: { step: Store.StepState; turn: Store.TurnState; width: number }) {
    const isRunning = step.status === 'running';
    const tick      = useAnimTick(isRunning);
    // Running: slow braille spinner + yellow glow (dim → normal → bold → normal → dim, 2 s/cycle)
    const sym   = isRunning ? _SPIN[tick]              : STATUS_SYMBOL[step.status];
    const glow  = isRunning ? _GLOW[tick]              : null;
    const color = isRunning ? 'yellow'                 : STATUS_COLOR[step.status];
    const label = _friendlyLabel(step.label);
    // provider:model in full, as the WebUI step header shows it. Cutting at the last '/' dropped the provider (nous:meituan/longcat-… showed as longcat-…).
    const model = step.model ? ` [${step.model}]` : '';
    const tokIn  = step.tokens.inp != null ? `↑${step.tokens.inp}` : '';
    const tokOut = step.tokens.out != null ? `↓${step.tokens.out}` : '';
    const tok = (tokIn || tokOut) ? ' ' + [tokIn, tokOut].filter(Boolean).join(' ') : '';
    const secs  = ` ${(step.elapsed ?? 0).toFixed(1)}s`;
    const why = step.status === 'truncated' && step.truncatedReason ? ` (${step.truncatedReason})` : '';
    const header = stripControls(`  ${sym} ${label}${model}${tok}${secs}${why}`);   // the label can carry text the model wrote (N028)
    const visibleSections = SECTION_ORDER.filter(s => _hasSection(step, s));
    const shown = _openSection(step);
    // ↺ Rerun: the turn goes on from this step's model call (a tool step reruns the model call that made it), as the WebUI's step button does.
    const st = Store.getState();
    const canRerun = step.histLen !== null && step.status !== 'running' && !st.agentRunning && !st.confirm;

    return (
        <Box flexDirection="column">
            <Box>
                <Text color={color} bold={!!glow?.bold} dimColor={!!glow?.dimColor}>{header}</Text>
                {(visibleSections.length > 0 || canRerun) && !step.collapsed && (
                    <Box marginLeft={2} flexDirection="row">
                        {visibleSections.map(s => (
                            <SectionLabel key={s} step={step} section={s} />
                        ))}
                        {canRerun && <ClickText label="[↺ Rerun]" onClick={() => _askRerunStep(turn, step)} />}
                    </Box>
                )}
            </Box>
            {!step.collapsed && shown && (
                <SectionContent step={step} section={shown} width={width - 4} />
            )}
        </Box>
    );
}

function SectionContent({ step, section, width }: { step: Store.StepState; section: Store.StepSection; width: number }) {
    const raw = stripControls(section === 'Output'   ? _cleanOutput(step.output)   // model and tool text: no terminal control strings (N028)
              : section === 'Thinking' ? step.thinking
              : section === 'Prompt'   ? step.prompt ?? ''
              :                          step.request ?? '');

    // scrollOffset 0 = anchored to bottom (newest); +N = N lines above bottom.
    const [scrollOffset, setScrollOffset] = useState(0);
    const boxRef = useRef<any>(null);
    const prevScrollKey = useRef<string | null>(null);

    const lines    = raw.split('\n');
    const total    = lines.length;
    const maxOffset = Math.max(0, total - MAX_SECTION_LINES);
    const clamped  = Math.max(0, Math.min(scrollOffset, maxOffset));
    const endIdx   = total - clamped;
    const startIdx = Math.max(0, endIdx - MAX_SECTION_LINES);
    const visible  = lines.slice(startIdx, endIdx);
    const aboveCnt = startIdx;
    const belowCnt = total - endIdx;

    // Register this box as a scroll target so mouse wheel scrolls its content.
    useEffect(() => {
        const node = boxRef.current;
        if (!node?.yogaNode) return;
        const h = node.yogaNode.getComputedHeight();
        if (h === 0) return;
        const top = _absTop(node);
        const key = `${top}:${top + h - 1}`;
        if (key === prevScrollKey.current) return;              // position unchanged — skip
        if (prevScrollKey.current) _scrollTargets.delete(prevScrollKey.current);
        // dir +1 = wheel up = show older lines (increase offset); -1 = wheel down = newer
        // Clamped at both ends: an offset beyond the oldest line only stored wheel events that moved nothing (case 069).
        _scrollTargets.set(key, (dir: 1 | -1) => setScrollOffset(o => Math.max(0, Math.min(maxOffset, o + dir * 3))));
        prevScrollKey.current = key;
        return () => {
            if (prevScrollKey.current) { _scrollTargets.delete(prevScrollKey.current); prevScrollKey.current = null; }
        };
    });

    return (
        <Box ref={boxRef} paddingLeft={4} flexDirection="column">
            <Text dimColor>{'─'.repeat(Math.max(0, width - 4))}</Text>
            {aboveCnt > 0 && (
                <Text dimColor>{`  ↑ ${aboveCnt} line${aboveCnt > 1 ? 's' : ''} above  (scroll ↑)`}</Text>
            )}
            <Text wrap="wrap">{visible.join('\n')}</Text>
            {belowCnt > 0 && (
                <Text dimColor>{`  ↓ ${belowCnt} line${belowCnt > 1 ? 's' : ''} below  (scroll ↓)`}</Text>
            )}
        </Box>
    );
}

// The log is drawn again on every change of the store (about 20 times a second while a step streams), and it used to clean and wrap the text of
// every finished turn each time: the work grew with the length of the conversation (a profile of a streaming reply over 100 earlier turns: half
// of the busy time in wrapRows and _cleanFinalText; CPU 33% over 5 turns, 63% over 100). A finished turn's text does not change, so
// what is made from it is kept (bounded: a long conversation does not keep every copy).
function _memo<K, V>(cache: Map<K, V>, key: K, make: () => V, limit = 400): V {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const v = make();
    if (cache.size >= limit) cache.delete(cache.keys().next().value as K);   // oldest first
    cache.set(key, v);
    return v;
}
const _cleanedFinal = new Map<string, string>();
const _finalRows = new Map<string, { width: number; rows: string[] }>();
const _userRows = new Map<string, { width: number; rows: string[] }>();
function _rowsOf(cache: Map<string, { width: number; rows: string[] }>, text: string, width: number, prefix = ''): string[] {
    const hit = cache.get(text);
    if (hit && hit.width === width) return hit.rows;
    const rows = wrapRows(prefix + text, width);
    if (cache.size >= 400) cache.delete(cache.keys().next().value as string);
    cache.set(text, { width, rows });
    return rows;
}

function _cleanFinalText(text: string): string {
    return _memo(_cleanedFinal, text, () => {
        try {
            const stripped = _stripTerminal(text);
            return (dom.window as any).cleanResponse?.(stripped) ?? stripped;
        } catch { return text; }
    });
}

function _cleanOutput(raw: string): string {
    try {
        const stripped = _stripTerminal(raw);
        return (dom.window as any).cleanResponse?.(stripped) ?? stripped;
    } catch { return raw; }
}

// ── Event log ─────────────────────────────────────────────────────────────────

type FlatItem =
    | { kind: 'user';        id: number; text: string }
    | { kind: 'turn-header'; turn: Store.TurnState; turnIndex: number }
    | { kind: 'step';        step: Store.StepState; turn: Store.TurnState }
    | { kind: 'final-text';  turn: Store.TurnState };

function _buildFlatItems(entries: Store.Entry[]): FlatItem[] {
    const out: FlatItem[] = [];
    // turnIndex counts real agent turns in display order (not entity IDs),
    // so "Turn 1 / Turn 2 …" matches the user's mental model.
    let turnIndex = 0;
    for (const e of entries) {
        if (e.type === 'user') {
            out.push({ kind: 'user', id: e.id, text: e.text });
        } else if (e.turn.local && !e.turn.steps.length) {
            // A notice (stall warning, "nothing to rerun") is not a turn of the agent: no header, no number.
            if (e.turn.done && e.turn.finalText?.trim()) out.push({ kind: 'final-text', turn: e.turn });
        } else {
            turnIndex++;
            out.push({ kind: 'turn-header', turn: e.turn, turnIndex });
            if (!e.turn.collapsed) {
                for (const step of e.turn.steps)
                    out.push({ kind: 'step', step, turn: e.turn });
                // Only show final-text when there's something non-trivial to display
                // (protocol-only responses like bare "COMPLETED" clean to empty).
                if (e.turn.done && e.turn.finalText?.trim())
                    out.push({ kind: 'final-text', turn: e.turn });
            }
        }
    }
    return out;
}

function EventLog({ height, width, entries, scrollOffset }: { height: number; width: number; entries: Store.Entry[]; scrollOffset: number }) {
    const items    = _buildFlatItems(entries);
    // Items are as tall as their content (a final answer can be dozens of rows): choose by rows, not by count.
    const finalRows = (it: Extract<FlatItem, { kind: 'final-text' }>) => _rowsOf(_finalRows, _cleanFinalText(it.turn.finalText!), width - 2);
    // Only the items the window reaches are measured (see lazyHeights); the rest of a long conversation costs nothing per redraw.
    const heights  = lazyHeights(items.length, i => {
        const it = items[i];
        return it.kind === 'user'       ? _rowsOf(_userRows, it.text, width, '> ').length
             : it.kind === 'final-text' ? 1 + finalRows(it).length
             // An open section is a rule, up to MAX_SECTION_LINES lines and the two lines saying how many are above and below it.
             : it.kind === 'step'       ? 1 + (_openSection(it.step) && !it.step.collapsed ? 3 + MAX_SECTION_LINES : 0)
             : 1;
    });
    const win      = layoutWindow(heights, height, scrollOffset);
    const visible  = items.slice(win.start, win.end);
    const tailRows = win.tailRows;
    useEffect(() => { Store.setScrollLimit(win.maxOffset); }, [win.maxOffset]);
    if (height <= 0) return null;
    scrollOffset = Math.min(scrollOffset, win.maxOffset);

    return (
        <Box flexDirection="column" height={height} overflow="hidden">
            {scrollOffset > 0 && (
                <Text dimColor>{`  ↑ scrolled up ${scrollOffset} (↓ to return)`}</Text>
            )}
            {visible.map((item, i) => {
                const isLast = i === visible.length - 1;
                if (item.kind === 'user') {
                    // A message taller than the window shows its end, like a long answer.
                    const rows = isLast && tailRows != null ? _rowsOf(_userRows, item.text, width, '> ').slice(-tailRows) : null;
                    return (
                        <Box key={item.id}>
                            <Text color="cyan" bold>{rows ? rows.join('\n') : stripControls(`> ${item.text}`)}</Text>
                        </Box>
                    );
                }
                if (item.kind === 'turn-header') {
                    return <TurnHeader key={`th-${item.turn.id}`} turn={item.turn} turnIndex={item.turnIndex} />;
                }
                if (item.kind === 'step') {
                    return <StepView key={item.step.id} step={item.step} turn={item.turn} width={width} />;
                }
                if (item.kind === 'final-text') {
                    const all = _rowsOf(_finalRows, _cleanFinalText(item.turn.finalText!), width - 2);
                    // Taller than the window: the last rows that fit, and a line saying how much is above (/export has all of it).
                    const clipped = isLast && tailRows != null;
                    const shown = clipped ? all.slice(-Math.max(1, tailRows! - 2)) : all;
                    return (
                        <Box key={`ft-${item.turn.id}`} paddingLeft={2} paddingTop={1} flexDirection="column">
                            {clipped && <Text dimColor>{`↑ ${all.length - shown.length} earlier lines (not shown; /export saves the whole answer)`}</Text>}
                            <Text bold>{shown.join('\n')}</Text>
                        </Box>
                    );
                }
                return null;
            })}
        </Box>
    );
}

// ── Panel ─────────────────────────────────────────────────────────────────────

function ModelPanel({ height }: { height: number }) {
    const { panelCursor, confirm } = useStore();
    const [, refresh] = useState(0);
    const [marked, setMarked] = useState<Set<string>>(new Set());
    const [adding, setAdding] = useState(false);
    const [query, setQuery] = useState('');
    const [addCursor, setAddCursor] = useState(0);

    useEffect(() => {
        const timer = setInterval(() => refresh(n => n + 1), 2000);
        return () => clearInterval(timer);
    }, []);

    const models: string[] = getMainModelList();
    const paused = new Set(getPausedMainModels());
    const active = getActiveMainModelList()[0];
    const cursor = Math.min(panelCursor, Math.max(0, models.length - 1));
    const spec = models[cursor];
    const term = query.trim().toLowerCase();
    const candidates = adding ? addableMainModelSpecs(models).filter(item =>
        !term || item.toLowerCase().includes(term) || modelFriendlyName(item).toLowerCase().includes(term)) : [];
    const candidateIndex = Math.min(addCursor, Math.max(0, candidates.length - 1));

    function moveToEnd(direction: -1 | 1) {
        if (!spec || Store.getState().confirm) return;
        moveMainModels(marked.has(spec) ? marked : new Set([spec]), direction);
        const updated = getMainModelList();
        Store.movePanelCursor(updated.indexOf(spec) - Store.getState().panelCursor, updated.length);
    }

    function removeSelected() {
        if (!spec || Store.getState().confirm) return;
        const target = spec;
        // Asked first: the panel opens on a bare `m` in Settings, and the letters of a message typed there ('more') are its row keys (codex review of acd0295).
        Store.askConfirm({
            text: `Remove ${target} from the priority list?`,
            choices: [
                { key: 'r', label: 'Remove', run: () => {
                    removeMainModel(target);
                    setMarked(previous => new Set([...previous].filter(item => item !== target)));
                    Store.movePanelCursor(0, models.length - 1);
                } },
                { key: 'c', label: 'Cancel', run: () => {} },
            ],
        });
    }

    function togglePause() {
        if (!spec || Store.getState().confirm) return;
        setMainModelPaused(spec, !paused.has(spec));
        Store.movePanelCursor(0, models.length);
    }

    function askDefaults() {
        if (Store.getState().confirm) return;
        Store.askConfirm({
            text: 'Reset ranking, pauses, Worker Model and Utility Model?',
            choices: [
                { key: 'r', label: 'Restore defaults', run: () => {
                    resetModelSelections();
                    setMarked(new Set());
                    Store.movePanelCursor(-Store.getState().panelCursor, getMainModelList().length);
                } },
                { key: 'c', label: 'Cancel', run: () => {} },
            ],
        });
    }

    function openAdd() {
        if (Store.getState().confirm) return;
        setQuery('');
        setAddCursor(0);
        setAdding(true);
    }

    function addCandidate(candidate: string | undefined) {
        if (!candidate || Store.getState().confirm) return;
        addMainModel(candidate);
        const updated = getMainModelList();
        Store.movePanelCursor(updated.indexOf(candidate) - Store.getState().panelCursor, updated.length);
    }

    const listActions = [{ label: 'Add', run: openAdd }, { label: 'Default', run: askDefaults }];
    const rowActions = spec ? [
        { label: 'Top', run: () => moveToEnd(-1) },
        { label: 'Bottom', run: () => moveToEnd(1) },
        { label: paused.has(spec) ? 'Unpause' : 'Pause', run: togglePause },
        { label: 'Remove', run: removeSelected },
    ] : [];
    const buttonActions = [...listActions, ...rowActions];
    // Each row of buttons carries the keys of its own buttons: one line for all of them was cut at the right edge of an 80-column terminal.
    const keyHint = (actions: Array<{ label: string }>) => <>Keys: {actions.map((action, index) => <React.Fragment key={action.label}>{index > 0 && ' · '}<Text underline>{action.label[0].toUpperCase()}</Text> {action.label}</React.Fragment>)}</>;

    useInput((input, key) => {
        if (confirm || Store.getState().confirm || key.ctrl || key.meta || Store.getState().activePanel !== 'model') return;
        if (key.escape) {
            if (adding) setAdding(false);
            else Store.setActivePanel('model');
            return;
        }
        if (key.upArrow || key.downArrow) {
            const direction = key.upArrow ? -1 : 1;
            if (adding) setAddCursor(Math.max(0, Math.min(candidates.length - 1, candidateIndex + direction)));
            else Store.movePanelCursor(direction, models.length);
            return;
        }
        if (adding) return; // The search field owns its text and Enter.
        const action = buttonActions.find(item => item.label[0].toLowerCase() === input.toLowerCase());
        if (action) action.run();
        else if (key.delete) removeSelected();
        else if (key.return && spec) { _setModel(spec); Store.setActivePanel('model'); }
        else if (input === ' ' && spec) setMarked(previous => {
            const next = new Set(previous);
            if (next.has(spec)) next.delete(spec); else next.add(spec);
            return next;
        });
    });

    if (adding) {
        const visible = cursorWindow(candidates.length, candidateIndex, height - 5);
        return (
            <Box flexDirection="column">
                <Text bold wrap="truncate-end">{`Add models (${candidates.length})`}</Text>
                <Box>
                    <Text>Search: </Text>
                    <Box flexGrow={1}>
                        <PromptInput modelSearch value={query} placeholder="provider or model…"
                            onChange={value => { setQuery(value); setAddCursor(0); }} onSubmit={() => addCandidate(candidates[candidateIndex])} />
                    </Box>
                </Box>
                <Text dimColor wrap="truncate-end">↑/↓ select · Enter add · Esc back</Text>
                {candidates.length === 0 && <Text dimColor wrap="truncate-end">No matching models available to add.</Text>}
                {candidates.slice(visible.start, visible.end).map((item, i) => (
                    <ClickText key={item} truncate color={visible.start + i === candidateIndex ? 'yellow' : undefined}
                        label={`${visible.start + i === candidateIndex ? '▸ ' : '  '}${stripControls(item)}`} onClick={() => addCandidate(item)} />
                ))}
            </Box>
        );
    }

    const visible = cursorWindow(models.length, cursor, height - 6);
    return (
        <Box flexDirection="column">
            <Text bold wrap="truncate-end">{models.length ? `Model Priority  (${visible.start + 1}–${visible.end} of ${models.length})` : 'Model Priority'}</Text>
            <Box>
                {listActions.map(action => <ClickText key={action.label} label={action.label} onClick={action.run} mnemonic />)}
                <Text dimColor wrap="truncate-end">{keyHint(listActions)}</Text>
            </Box>
            {rowActions.length > 0 && <Box>{rowActions.map(action => <ClickText key={action.label} label={action.label} onClick={action.run} mnemonic />)}<Text dimColor wrap="truncate-end">{keyHint(rowActions)}</Text></Box>}
            <Text dimColor wrap="truncate-end">↑/↓ select · Enter use · Space mark · Esc close</Text>
            {models.length === 0 && <Text dimColor wrap="truncate-end">No models in the ranking. Add a model or restore defaults.</Text>}
            {models.slice(visible.start, visible.end).map((item, index) => {
                const rank = visible.start + index;
                const cooldown = getCooldownRemaining(item);
                const status = paused.has(item) ? 'paused' : specBlockedByPrivacy(item) ? 'blocked by Privacy' :
                    !specHasKey(item) ? 'no key' : cooldown ? `cooldown ${fmtDelay(cooldown * 1000)}` : active === item ? 'active' : '';
                const label = `${rank === cursor ? '▸' : ' '}${marked.has(item) ? '*' : ' '} ${rank + 1}. ${stripControls(item)}${status ? ` [${status}]` : ''}`;
                return (
                    <ClickText key={item} label={label} truncate color={rank === cursor ? 'yellow' : status === 'active' ? 'green' : undefined}
                        onClick={() => { if (!Store.getState().confirm) Store.movePanelCursor(rank - Store.getState().panelCursor, models.length); }} />
                );
            })}
        </Box>
    );
}

function RolePanel({ height }: { height: number }) {
    const [currentRole, setCurrentRole] = useState<any>(null);
    const [roles, setRoles] = useState<any[]>([]);
    const cursor = useStore().panelCursor;

    useEffect(() => {
        const refresh = () => {
            try {
                setCurrentRole((globalThis as any).mainAgentRole ?? null);
                const reg: Map<string, any> | undefined = (globalThis as any).rolesRegistry;
                if (reg) { const list = [...reg.values()]; setRoles(list); _panelItems = { kind: 'role', items: list.map(r => r.name) }; }
            } catch {}
        };
        refresh();
        const t = setInterval(refresh, 2000);
        return () => { clearInterval(t); _panelItems = { kind: null, items: [] }; };
    }, []);

    const activeName = currentRole?.name ?? 'none';
    const roleWin = cursorWindow(roles.length, cursor, Math.max(1, height - 5));

    return (
        <Box flexDirection="column">
            <Text bold>
                {'Active role: '}
                <Text color="cyan">{activeName}</Text>
                {currentRole?.description ? <Text dimColor>{stripControls(`  — ${currentRole.description}`)}</Text> : null}
            </Text>
            <Text dimColor>{'  ↑/↓ choose, Enter to use it, Esc to close  •  /role <name>  •  Reset to default: /role director'}</Text>
            {roles.map((r, i) => ({ r, i })).slice(roleWin.start, roleWin.end).map(({ r, i }) => (
                <Text key={r.name}>
                    <Text color="yellow">{i === cursor ? '▸' : ' '}</Text>
                    <Text color={r.name === activeName ? 'cyan' : undefined} dimColor={r.name !== activeName}>
                        {stripControls(` ${r.name}`)}
                    </Text>
                    {r.description
                        ? <Text dimColor>{stripControls(`  — ${r.description}`)}</Text>
                        : null}
                </Text>
            ))}
        </Box>
    );
}

function TasksPanel() {
    const [tasks, setTasks] = useState<any[]>([]);
    const [loading, setLoading] = useState(true);

    const refresh = useCallback(async () => {
        setLoading(true);
        try {
            const result = await (dom.window as any).loadTaskFiles?.();
            setTasks(result ?? []);
        } catch {
            setTasks([]);
        } finally {
            setLoading(false);
        }
    }, []);

    useEffect(() => {
        refresh();
        const t = setInterval(refresh, 5000);
        return () => clearInterval(t);
    }, []);

    const byStatus = (s: string) => tasks.filter(t => (t.fm?.status ?? 'todo').toLowerCase() === s.toLowerCase());
    const todo       = byStatus('todo').length + byStatus('open').length;
    const inProgress = byStatus('in-progress').length;
    const inReview   = byStatus('in-review').length;
    const done       = byStatus('done').length;

    const recent = tasks
        .filter(t => (t.fm?.status ?? 'todo').toLowerCase() !== 'done')
        .slice(0, 6);

    return (
        <Box flexDirection="column">
            <Box flexDirection="row" gap={3}>
                <Text bold>Tasks</Text>
                {loading && <Text dimColor>loading…</Text>}
                <Text dimColor>{'  /tasks to refresh'}</Text>
            </Box>
            <Box flexDirection="row" gap={4} marginTop={0}>
                <Text>{`Todo `}<Text color="yellow">{todo}</Text></Text>
                <Text>{'›'}</Text>
                <Text>{`In Progress `}<Text color="cyan">{inProgress}</Text></Text>
                <Text>{'›'}</Text>
                <Text>{`In Review `}<Text color="magenta">{inReview}</Text></Text>
                <Text>{'›'}</Text>
                <Text>{`Done `}<Text color="green">{done}</Text></Text>
            </Box>
            {tasks.length === 0 && !loading && (
                <Text dimColor>  No tasks found. Create task files in fg-tasks/ directory.</Text>
            )}
            {recent.map((task: any) => {
                const status = (task.fm?.status ?? 'todo').toLowerCase();
                const color = status === 'in-progress' ? 'cyan' : status === 'in-review' ? 'magenta' : 'white';
                const title = task.fm?.title ?? task.path?.replace(/^.*\//, '').replace('.md', '') ?? '?';
                return (
                    <Text key={task.path}>
                        <Text dimColor>{'  '}</Text>
                        <Text color={color}>{`[${status}]`}</Text>
                        <Text>{`  ${title}`}</Text>
                    </Text>
                );
            })}
        </Box>
    );
}

function AgentPanel() {
    const [uptime, setUptime] = useState(0);
    const _startRef = useRef(Date.now());

    useEffect(() => {
        const t = setInterval(() => setUptime(Math.floor((Date.now() - _startRef.current) / 1000)), 1000);
        return () => clearInterval(t);
    }, []);

    const mm  = String(Math.floor(uptime / 60)).padStart(2, '0');
    const ss  = String(uptime % 60).padStart(2, '0');

    return (
        <Box flexDirection="column">
            <Text bold>Agent Session</Text>
            <Text>{`  Uptime: ${mm}:${ss}`}</Text>
            <Text dimColor>{'  Keys: Alt+B break-after-step  •  Alt+X stop  •  Alt+N new chat'}</Text>
            <Text dimColor>{'  Autonomous loop: use browser UI (fg-tasks/ + Agent tab) to run autopilot'}</Text>
            <Text dimColor>{'  /role director — switch to director role for autonomous task execution'}</Text>
            <Text dimColor>{'  /role researcher — read-only research worker'}</Text>
            <Text dimColor>{'  Convergence nudge fires every 20 steps without a file edit'}</Text>
            <Text dimColor>{'  Role step cap at 60 steps (emits BLOCKED rather than silent stop)'}</Text>
        </Box>
    );
}

function _lsGet(key: string, fallback = ''): string {
    try { return dom.window.localStorage?.getItem(key) ?? fallback; } catch { return fallback; }
}
function _lsSet(key: string, value: string): void {
    try { dom.window.localStorage?.setItem(key, value); } catch {}
}

// ── TUI renderer for panel-defs.ts schema ────────────────────────────────────
// Reads localStorage values and renders each FieldDef as Ink Text.
// Edits are made via the /set slash command (same localStorage key space as WebUI).

function renderTuiField(field: FieldDef, val: string): React.ReactNode {
    if (field.kind === 'heading') {
        return <Text key={field.text} bold dimColor wrap="truncate-end">{`  ${field.text}`}</Text>;
    }
    if (field.kind === 'hint') {
        return <Text key={field.text} dimColor wrap="truncate-end">{`    ${field.text}`}</Text>;
    }
    if (field.kind === 'toggle') {
        const on = val === 'true';
        return (
            <Text key={field.key} wrap="truncate-end">
                <Text dimColor>{`  ${field.label.padEnd(36)}`}</Text>
                <Text color={on ? 'green' : 'red'}>{on ? '✓ on' : '✗ off'}</Text>
                <Text dimColor>{`   ${field.key}`}</Text>
            </Text>
        );
    }
    if (field.kind === 'select') {
        const opt = field.options.find(o => o.value === val);
        const display = opt?.label ?? (val || '');
        const hint = field.options.map(o => o.value).filter(Boolean).join(' | ');
        return (
            <Text key={field.key} wrap="truncate-end">
                <Text dimColor>{`  ${field.label.padEnd(36)}`}</Text>
                <Text color={val ? 'cyan' : undefined} dimColor={!val}>{val ? display : 'default'}</Text>
                <Text dimColor>{`  ${field.key} (${hint})`}</Text>
            </Text>
        );
    }
    // number / text
    const masked = field.kind === 'text' && field.secret && val;
    const display = masked ? '••••••••' : val;
    const placeholder = 'placeholder' in field ? field.placeholder : undefined;
    return (
        <Text key={field.key} wrap="truncate-end">
            <Text dimColor>{`  ${field.label.padEnd(36)}`}</Text>
            <Text color={val ? 'cyan' : undefined} dimColor={!val}>
                {val ? display : 'default'}
            </Text>
            {placeholder && !val && <Text dimColor>{`  (${placeholder})`}</Text>}
            <Text dimColor>{`  ${field.key}`}</Text>
        </Text>
    );
}

function settingsRows(vals: Record<string, string>): React.ReactNode[] {
    const rows: React.ReactNode[] = [];
    SETTINGS_DEF.sections.forEach((section, i) => {
        rows.push(<Text key={`gap${i}`}> </Text>);
        if (section.title) rows.push(<Text key={`t${i}`} bold wrap="truncate-end">{`  ${section.title}`}</Text>);
        if (section.hint)  rows.push(<Text key={`h${i}`} dimColor wrap="truncate-end">{`    ${section.hint}`}</Text>);
        section.fields.forEach((field, j) => rows.push(
            <React.Fragment key={`f${i}.${j}`}>{renderTuiField(field, 'key' in field ? (vals[field.key] ?? '') : '')}</React.Fragment>));
    });
    return rows;
}

function SettingsPanel({ height }: { height: number }) {
    const keys = keyedFields(SETTINGS_DEF).map(f => f.key);
    const [vals, setVals] = useState<Record<string, string>>({});
    const cursor = useStore().panelCursor;

    useEffect(() => {
        const refresh = () => {
            const v: Record<string, string> = {};
            for (const k of keys) v[k] = _lsGet(k, '');
            setVals(v);
        };
        refresh();
        const t = setInterval(refresh, 3000);
        return () => clearInterval(t);
    }, []);

    // The panel is a few rows high and the settings are many: ↑/↓ scroll them.
    const rows = settingsRows(vals);
    const visible = Math.max(1, height - 6);
    _panelItems = { kind: 'settings', items: rows.map((_, i) => String(i)) };
    useEffect(() => () => { _panelItems = { kind: null, items: [] }; }, []);
    return (
        <Box flexDirection="column">
            <Text bold wrap="truncate-end">{`Settings  (${Math.min(cursor + 1, rows.length)}–${Math.min(rows.length, cursor + visible)} of ${rows.length}, ↑/↓ scroll)`}</Text>
            <ClickText label="Model Priority" onClick={() => Store.setActivePanel('model')} mnemonic />
            <Text dimColor wrap="truncate-end">{'  /set <key> <value> to change  •  e.g. /set fg_temperature 0.8'}</Text>
            {rows.slice(cursor, cursor + visible)}
        </Box>
    );
}

// ── Project panel ─────────────────────────────────────────────────────────────

function ProjectPanel({ workspaceRoot, height }: { workspaceRoot: string; height: number }) {
    const [files, setFiles] = useState<string[]>([]);
    const [loading, setLoading] = useState(true);
    const cursor = useStore().panelCursor;

    useEffect(() => {
        const refresh = async () => {
            setLoading(true);
            try {
                // The workspace adapter's listing: the TUI works on disk, the browser's IndexedDB store is empty here.
                const list = await (dom.window as any).agentListFilesNoStat?.() ?? [];
                const names = list.map((f: any) => f.name).sort();
                setFiles(names);
                _panelItems = { kind: 'project', items: names };
            } catch {
                setFiles([]);
            } finally {
                setLoading(false);
            }
        };
        refresh();
        const t = setInterval(refresh, 8000);
        return () => { clearInterval(t); _panelItems = { kind: null, items: [] }; };
    }, [height]);

    return (
        <Box flexDirection="column">
            <Box flexDirection="row" gap={2}>
                <Text bold>Project</Text>
                {loading && <Text dimColor>loading…</Text>}
            </Box>
            <Text dimColor>{`  root: ${workspaceRoot}`}</Text>
            <Text dimColor>{'  /project again to close  •  files shown below'}</Text>
            <Text> </Text>
            {files.length === 0 && !loading && (
                <Text dimColor>  No files found in workspace root.</Text>
            )}
            {files.slice(cursor, cursor + Math.max(1, height - 7)).map((f: string) => (
                <Text key={f} dimColor wrap="truncate-end">{'  '}<Text>{f}</Text></Text>
            ))}
            {files.length > height - 7 && <Text dimColor>{`  ${cursor + 1}–${Math.min(files.length, cursor + height - 7)} of ${files.length} files  •  ↑/↓ scroll`}</Text>}
        </Box>
    );
}

// ── Panel wrapper — fills the full main area ──────────────────────────────────

const HELP_LINES = [
    'Keyboard shortcuts (Alt + key):',
    '  Alt+N  new chat        Alt+M  model priority',
    '  Alt+T  tasks           Alt+A  agent info',
    '  Alt+S  settings        Alt+R  role',
    '  Alt+P  project files   Alt+H  this help',
    '  Esc    close panel      ↑/↓   earlier / later messages (n/total shown); in a list: move',
    '  PgUp/PgDn scroll the log (mouse wheel too)',
    '',
    'While agent runs:',
    '  Ctrl+C  break after step (exit when idle)',
    '  Alt+X   hard stop    Alt+B  soft break',
    '  Alt+U   retry last turn',
    '',
    'Slash commands:',
    '  /clear /compact /rewind /rerun   (also the [Rewind] [Rerun] buttons on a turn; click a step\'s [Rerun] to go on from it)',
    '  /quit /exit  — leave the TUI',
    '  /export  — save chat as markdown file',
    '  /resume  — choose a previous session from a list  (/resume N: by number)',
    '  /goal <text> — keep working until the goal is met',
    '  /goal resume · stop · clear · (alone: show it)',
    '  /loop [5x] [30m] [until 17:30] <prompt> — send the prompt again after every turn; /loop alone ends it',
    '  /<skill> [text] — run a skill (see /skills)',
    '  /model [prov|model]    /role [name]',
    '  /set <key> <value>     /tasks /help',
    '  /project /agent /settings /skills   open that panel',
    '  /stop  /break  /retry   hard stop · stop after the step · send the last message again',
    '  /approval [off|high|all|default]   when a tool asks first',
    '  /thinking [level]      reasoning: default off minimal low medium high xhigh max',
    '  /steer N  /queue N  /cancel N   (/steer <text> steers the running turn with it)',
    '  Ctrl+X Ctrl+S — steer: send the next waiting message now',
];

// Help is longer than its panel: ↑/↓ scroll it (the arrows scroll the conversation otherwise, so the slash-command part was out of reach).
function HelpPanel({ height }: { height: number }) {
    const cursor = useStore().panelCursor;
    const visible = Math.max(1, height - 4);   // padding (2), the heading, and one line for the scroll hint
    const start = Math.min(cursor, Math.max(0, HELP_LINES.length - visible));
    _panelItems = { kind: 'help', items: HELP_LINES.map((_, i) => String(i)) };
    useEffect(() => () => { _panelItems = { kind: null, items: [] }; }, []);
    return (
        <Box flexDirection="column">
            <Text bold>{HELP_LINES.length > visible ? `Help  (${start + 1}–${Math.min(HELP_LINES.length, start + visible)} of ${HELP_LINES.length}, ↑/↓ scroll)` : 'Help'}</Text>
            <Text wrap="truncate">{HELP_LINES.slice(start, start + visible).join('\n')}</Text>
        </Box>
    );
}

// The sessions of this workspace, most recent first, to choose one to continue (--resume and /resume). ↑/↓ move, Enter on an empty
// composer opens the highlighted one, Esc closes. Starting without --resume is a new chat as always.
type SessionRow = { id: string; name: string; lastAt: number; messages: number; firstMessage: string };
let _resumeRows = new Map<string, SessionRow>();
const _sessionDate = (ts: number) => Store.localDateTime(ts);
function ResumePanel({ height }: { height: number }) {
    const [rows, setRows] = useState<SessionRow[] | null>(null);
    const cursor = useStore().panelCursor;
    useEffect(() => {
        let alive = true;
        listWorkspaceSessions().then(list => {
            if (!alive) return;
            _resumeRows = new Map(list.map(s => [s.id, s]));
            setRows(list);
            _panelItems = { kind: 'resume', items: list.map(s => s.id) };
        }).catch(() => { if (alive) setRows([]); });
        return () => { alive = false; _panelItems = { kind: null, items: [] }; };
    }, []);
    const win = cursorWindow(rows?.length ?? 0, cursor, Math.max(1, height - 5));
    return (
        <Box flexDirection="column">
            <Text bold>{rows && rows.length > win.end - win.start ? `Resume a session  (${win.start + 1}–${win.end} of ${rows.length})` : 'Resume a session'}</Text>
            <Text dimColor>{'  ↑/↓ choose, Enter to open it, Esc to cancel (and stay in the new chat)'}</Text>
            {rows === null ? <Text dimColor>  Loading…</Text>
                : rows.length === 0 ? <Text dimColor>  No previous sessions for this workspace.</Text>
                : rows.map((s, i) => ({ s, i })).slice(win.start, win.end).map(({ s, i }) => {
                    const generic = !s.name || /^new chat$/i.test(s.name);
                    const title = generic ? (s.firstMessage || s.name) : s.name;
                    return (
                        <Text key={s.id} wrap="truncate">
                            <Text color="yellow">{i === cursor ? '▸' : ' '}</Text>
                            <Text dimColor>{` ${i + 1}. `}</Text>
                            <Text color={i === cursor ? 'cyan' : undefined}>{title}</Text>
                            <Text dimColor>{`  ${s.messages} message${s.messages === 1 ? '' : 's'} · ${_sessionDate(s.lastAt)}`}</Text>
                        </Text>
                    );
                })}
        </Box>
    );
}

function Panel({ name, height, workspaceRoot }: {
    name: string;
    height: number;
    workspaceRoot: string;
}) {
    const inner = (
        name === 'project'  ? <ProjectPanel workspaceRoot={workspaceRoot} height={height} /> :
        name === 'model'    ? <ModelPanel height={height} /> :
        name === 'role'     ? <RolePanel height={height} /> :
        name === 'resume'   ? <ResumePanel height={height} /> :
        name === 'tasks'    ? <TasksPanel /> :
        name === 'agent'    ? <AgentPanel /> :
        name === 'settings' ? <SettingsPanel height={height} /> :
        name === 'help'     ? <HelpPanel height={height} /> :
        (() => {
            const content: Record<string, string> = {};
            return (
                <>
                    <Text bold>{name.charAt(0).toUpperCase() + name.slice(1)}</Text>
                    <Text wrap="wrap">{content[name] ?? ''}</Text>
                </>
            );
        })()
    );

    return (
        <Box flexDirection="column" height={height} overflow="hidden" paddingX={2} paddingY={1}>
            {inner}
        </Box>
    );
}

// ── Status bar (top, 1 row) ───────────────────────────────────────────────────
// Shows active model, running state, context usage, and a key hint.

function StatusBar({ agentRunning, ready }: {
    agentRunning: boolean;
    ready:        boolean;
}) {
    const [model,  setModel]  = useState('');
    const [ctxUsed, setCtxUsed]   = useState(0);
    const [ctxLimit, setCtxLimit] = useState(0);
    const [thinking, setThinking] = useState('default');

    useEffect(() => {
        const refresh = () => {
            try { setThinking(getThinkingLevel()); } catch {}
            // The model that will answer: the first of the list that is not paused (a paused first entry was shown while the second
            // one served the turn, TUI report case 077).
            let first = '';
            try { const active = dom.window.getActiveMainModelList?.() ?? []; first = (active.length ? active : (dom.window.getMainModelList?.() ?? []))[0] ?? ''; setModel(first); } catch {}
            try {
                const u = (dom.window as any).getContextUsage?.() as { used: number; limit: number } | undefined;
                if (u) {
                    // A custom endpoint's own window (probed at start, or set) is the limit that counts; the catalog's 128K was assumed for
                    // a model it never heard of (case 076: the status said /128.0K for a 12K or 60K server).
                    const endpointCtx = parseInt(_lsGet('fg_openai_context', ''), 10);
                    const custom = first.startsWith('custom|') && Number.isFinite(endpointCtx) && endpointCtx > 0;
                    setCtxUsed(u.used); setCtxLimit(custom ? endpointCtx : u.limit);
                }
            } catch {}
        };
        refresh();
        const t = setInterval(refresh, 2000);
        return () => clearInterval(t);
    }, []);

    const fmtK = (n: number) => n >= 1000 ? `${(n / 1000).toFixed(1)}K` : n > 0 ? String(n) : '';

    // Context window fill fraction — colour-coded like the web UI (warn ≥70%, danger ≥90%)
    const ctxPct   = ctxLimit > 0 ? ctxUsed / ctxLimit : 0;
    const ctxColor = ctxPct >= 0.9 ? 'red' : ctxPct >= 0.7 ? 'yellow' : undefined;
    const ctxLabel = ctxUsed > 100
        ? `ctx ${fmtK(ctxUsed)}/${fmtK(ctxLimit)}`
        : '';

    if (!ready) {
        return (
            <Box paddingX={1}>
                <Text color="yellow" dimColor>{'⟳ starting…'}</Text>
            </Box>
        );
    }

    return (
        <Box paddingX={1} gap={2}>
            <Text color="cyan" dimColor>{model || '—'}</Text>
            <Text color={agentRunning ? 'yellow' : 'green'} dimColor>
                {agentRunning ? '⟳ running' : '● ready  '}
            </Text>
            {ctxLabel ? <Text color={ctxColor} dimColor={!ctxColor}>{ctxLabel}</Text> : null}
            {thinking !== 'default' ? <Text dimColor>{`think ${thinking}`}</Text> : null}
            <Box flexGrow={1} />
            <Text dimColor>{'Alt+H help'}</Text>
        </Box>
    );
}

// ── Message queue panel ───────────────────────────────────────────────────────

function QueueItemRow({ item, index, total }: { item: Store.QueuedMsg; index: number; total: number }) {
    const badgeRef  = useRef<any>(null);
    const cancelRef = useRef<any>(null);
    const upRef     = useRef<any>(null);
    const downRef   = useRef<any>(null);
    const prevKeys  = useRef<string[]>([]);

    useEffect(() => {
        for (const k of prevKeys.current) _clickTargets.delete(k);
        prevKeys.current = [];

        const reg = (ref: React.RefObject<any>, action: () => void) => {
            const node = ref.current;
            if (!node?.yogaNode) return;
            const w = node.yogaNode.getComputedWidth();
            if (w === 0) return;
            const row = _absTop(node);
            const col = _absLeft(node);
            const key = `${row}:${col}:${col + w - 1}`;
            _registerClick(row, col, col + w - 1, action);
            prevKeys.current.push(key);
        };

        const q = dom.window.msgQueue as any;
        reg(badgeRef,  () => q?.setMode(item.id, item.mode === 'steering' ? 'queued' : 'steering'));
        reg(cancelRef, () => q?.cancel(item.id));
        if (index > 0)           reg(upRef,   () => q?.move(item.id, -1));
        if (index < total - 1)   reg(downRef, () => q?.move(item.id,  1));
        // Gone with the row: a queue item that is sent or cancelled left its hit boxes behind, answering clicks on whatever is drawn there now.
        return () => { for (const k of prevKeys.current) _clickTargets.delete(k); prevKeys.current = []; };
    });

    const isSteering = item.mode === 'steering';
    const preview    = item.text.length > 52 ? item.text.slice(0, 49) + '…' : item.text;

    return (
        <Box gap={1}>
            <Box ref={badgeRef}>
                <Text color={isSteering ? 'yellow' : 'cyan'} bold>
                    {isSteering ? '[⚡Steer]' : '[⏎Queue]'}
                </Text>
            </Box>
            <Text dimColor>{preview}</Text>
            {index > 0 && (
                <Box ref={upRef}><Text dimColor>[↑]</Text></Box>
            )}
            {index < total - 1 && (
                <Box ref={downRef}><Text dimColor>[↓]</Text></Box>
            )}
            <Box ref={cancelRef}><Text color="red">[✕]</Text></Box>
        </Box>
    );
}

/** Rows the queue panel may take: a third of the terminal, so many queued messages never push the composer off screen. */
const queueShown = (n: number, rows: number) => Math.min(n, Math.max(1, Math.floor(rows / 3) - 2));

function QueuePanel({ queue, rows }: { queue: Store.QueuedMsg[]; rows: number }) {
    if (!queue.length) return null;
    const shown = queueShown(queue.length, rows);
    const hidden = queue.length - shown;
    return (
        <Box flexDirection="column" paddingLeft={1} borderStyle="single" borderColor="gray">
            {queue.slice(0, shown).map((item, i) => (
                <QueueItemRow key={item.id} item={item} index={i} total={queue.length} />
            ))}
            {hidden > 0 && <Text dimColor>{`… ${hidden} more queued`}</Text>}
        </Box>
    );
}

// ── Input line ────────────────────────────────────────────────────────────────

const SLASH_COMMANDS = [
    '/clear', '/quit', '/exit', '/stop', '/break', '/retry', '/rerun', '/rewind', '/compact',
    '/export', '/resume', '/goal', '/loop',
    '/project', '/tasks', '/agent', '/model', '/role',
    '/set', '/approval', '/thinking', '/skills', '/settings', '/help',
    '/steer', '/queue', '/cancel',
];

// /model <provider>|<model> — set the active model and register it as a custom model if needed.
// Use `spec` ("provider|model") from now on. The chosen model goes first and the rest of the priority list stays, so
// rotation still has somewhere to go when it is rate-limited (this used to replace the whole list with the one model).
// A model the catalog does not know is registered as a custom one; one that was paused is resumed.
function _setModel(spec: string): void {
    const parts = spec.split('|');
    if (parts.length < 2) return;
    const [provider, ...rest] = parts;
    const model = rest.join('|');
    try {
        const w: any = dom.window;
        const known = (w.getAllModels?.() ?? []).some((m: any) => `${m.provider}|${m.model}` === spec);
        if (!known) {
            const reg: any[] = JSON.parse(w.localStorage?.getItem?.(KEYS.CUSTOM_MODELS) || '[]');
            if (!reg.find(m => `${m.provider}|${m.model}` === spec)) {
                reg.push({ provider, model, label: model, released: '', contextK: 128,
                           params: 0, media: ['text'], tools: true, thinking: false, note: 'tui' });
                w.localStorage?.setItem?.(KEYS.CUSTOM_MODELS, JSON.stringify(reg));
            }
        }
        const list: string[] = w.getMainModelList?.() ?? [];
        w.saveMainModelList?.([spec, ...list.filter(s => s !== spec)]);
        const paused: string[] = w.getPausedMainModels?.() ?? [];
        if (paused.includes(spec)) w.savePausedMainModels?.(paused.filter(s => s !== spec));
    } catch {}
}

// The rows of the panel that is open and selectable, published by the panel so the key handler and the
// composer know how many there are. ↑/↓ move the highlight, Enter on an empty composer chooses the highlighted row.
// Settings and Project are not selectable; for them the cursor is the first visible row (↑/↓ scroll).
let _panelItems: { kind: 'role' | 'resume' | 'settings' | 'project' | 'help' | null; items: string[] } = { kind: null, items: [] };
function _selectFromPanel(): boolean {
    const st = Store.getState();
    if (!st.activePanel || _panelItems.kind !== st.activePanel || (_panelItems.kind !== 'role' && _panelItems.kind !== 'resume')) return false;
    const item = _panelItems.items[st.panelCursor];
    if (!item) return false;
    if (_panelItems.kind === 'resume') void resumeChosen(item);
    else { try { if ((globalThis as any).setMainAgentRole(item) === false) Store.addNotice(`_Unknown role \`${item}\`._`); } catch {} }
    Store.setActivePanel(st.activePanel);   // choosing closes the list (the same call that Esc and Alt+M use)
    return true;
}

// The composer's text field. ink-text-input inserts whatever letter arrives, so every Alt+key shortcut (Alt+P, Alt+T, …)
// opened its panel and also typed its letter into the message. This one ignores Alt and Ctrl combinations (the app's own
// key handler takes those) and edits with the arrows, backspace/delete and Ctrl+A (start), Ctrl+E (end), Ctrl+U / Ctrl+K (cut to start / end into a clip), Ctrl+Y (paste the clip).
function PromptInput({ value, onChange, onSubmit, onSteer, placeholder = '', modelSearch = false, suspended = false }: {
    value: string; onChange: (v: string) => void; onSubmit: (v: string) => void; onSteer?: (v: string) => void;
    placeholder?: string; modelSearch?: boolean; suspended?: boolean;
}) {
    // Ctrl+X then Ctrl+S (within 2 s) sends the next waiting message into the running work now (steerNextQueued).
    const chordAt = useRef(0);
    // Ctrl+K cuts to the end of the line, Ctrl+U to its start; cuts in a row (no other key between) add to the same clip, Ctrl+Y pastes it.
    const clip = useRef(''), killing = useRef(false);
    const cut = (piece: string, atEnd: boolean) => { if (!piece) return; clip.current = killing.current ? (atEnd ? clip.current + piece : piece + clip.current) : piece; killing.current = true; };
    const [cursor, setCursorState] = useState(value.length);
    // The latest text and cursor, updated at once: keys that arrive faster than the screen is redrawn (typing ahead,
    // a paste, Enter right after the last letter) would otherwise each be applied to a stale copy and lose characters.
    const text = useRef(value);
    const cur  = useRef(value.length);
    const setCursor = (n: number) => { cur.current = n; setCursorState(n); };
    const edit = (v: string, c: number) => { text.current = v; onChange(v); setCursor(c); };
    // Text changed from outside (cleared after a send, filled by Tab): put the cursor at its end.
    useEffect(() => {
        if (value !== text.current) { text.current = value; setCursor(value.length); }
        else if (cur.current > value.length) setCursor(value.length);
    }, [value]);

    useInput((input, key) => {
        const { activePanel, confirm } = Store.getState();
        if (suspended || confirm || (activePanel === 'model') !== modelSearch) return;
        if (key.upArrow || key.downArrow || key.tab || key.escape) return;   // the app's handler (scroll, panels, suggestion, Esc)
        const v = text.current, c = cur.current;
        // Home / End (and Ctrl+Home / Ctrl+End): start and end of the message, as Ctrl+A / Ctrl+E.
        if (key.home) { setCursor(0); return; }
        if (key.end)  { setCursor(v.length); return; }
        const wasKilling = killing.current; killing.current = false;
        if (key.ctrl) {
            killing.current = wasKilling && (input === 'k' || input === 'u');
            if (input === 'a') setCursor(0);
            else if (input === 'e') setCursor(v.length);
            else if (input === 'u') { cut(v.slice(0, c), false); edit(v.slice(c), 0); }
            else if (input === 'k') { cut(v.slice(c), true); edit(v.slice(0, c), c); }
            else if (input === 'y') { if (clip.current) edit(v.slice(0, c) + clip.current + v.slice(c), c + clip.current.length); }
            else if (input === 'x') chordAt.current = Date.now();
            else if (input === 's' && Date.now() - chordAt.current < 2000) { chordAt.current = 0; onSteer?.(v); }
            return;                                   // Ctrl+C and the rest belong to the app
        }
        if (key.meta) return;                         // Alt+key shortcuts: not text
        if (activePanel === 'settings' && !v && input.toLowerCase() === 'm') {
            Store.setActivePanel('model');
            return;
        }
        if (key.return) { chordAt.current = 0; onSubmit(v); return; }   // a Ctrl+X before Enter must not turn a Ctrl+S after the submit into a steer
        if (key.leftArrow)  { setCursor(prevBoundary(v, c)); return; }
        if (key.rightArrow) { setCursor(nextBoundary(v, c)); return; }
        // Whole characters: an emoji is two UTF-16 units, and half of one must never reach the model (case 019, 023). Delete is its own key
        // (case 020: it deleted backwards).
        if (key.backspace) { const r = deleteBackward(v, c); edit(r.text, r.cursor); return; }
        if (key.delete)    { const r = deleteForward(v, c);  edit(r.text, r.cursor); return; }
        if (!input) return;
        // Keys that arrive in one read (typing ahead, a pasted macro) reach Ink as one string. Ctrl+A / Ctrl+E / Ctrl+U inside it still act, in
        // order with the text around them (TUI report case 079: Ctrl+E Ctrl+U sent together left the draft in place).
        let tv = v, tc = c;
        killing.current = wasKilling;
        for (const part of input.split(/([\x01\x05\x15\x0b\x19\x18\x13]|\x1b(?:\[[0-9;]*[HF~]|O[HF]))/)) {
            if (/^\x1b(?:\[(?:1|7)?(?:;[0-9]+)?[H~]|OH)$/.test(part)) { tc = 0; continue; }
            if (/^\x1b(?:\[(?:4|8)?(?:;[0-9]+)?[F~]|OF)$/.test(part)) { tc = tv.length; continue; }
            if (part.length > 1 && part.startsWith('\x1b') && /^\x1b(?:\[[0-9;]*[A-Za-z~]|O[A-Za-z])$/.test(part)) continue;   // another key's sequence (Delete, Insert …): never typed as text
            if (part === '\x18') chordAt.current = Date.now();
            else if (part === '\x13') { if (Date.now() - chordAt.current < 2000) { chordAt.current = 0; onSteer?.(tv); } }
            else if (part === '\x01') { tc = 0; killing.current = false; }
            else if (part === '\x05') { tc = tv.length; killing.current = false; }
            else if (part === '\x15') { cut(tv.slice(0, tc), false); tv = tv.slice(tc); tc = 0; }
            else if (part === '\x0b') { cut(tv.slice(tc), true); tv = tv.slice(0, tc); }
            else if (part === '\x19') { tv = tv.slice(0, tc) + clip.current + tv.slice(tc); tc += clip.current.length; killing.current = false; }
            else if (part) {
                killing.current = false;
                // Pasted text arrives as one chunk, line breaks included: they become spaces, and a paste never sends by itself.
                const add = stripControls(part.replace(/\s*[\r\n]+\s*/g, ' '));   // whole escape sequences go, not just their ESC byte: a terminal's reply (\x1b[?62;c) was typed as "[?62;c" (R105-F4)
                if (add) { tv = tv.slice(0, tc) + add + tv.slice(tc); tc += add.length; }
            }
        }
        if (tv !== v) edit(tv, tc); else if (tc !== c) setCursor(tc);
    });

    if (!value) {
        return placeholder
            ? <Text><Text inverse>{placeholder[0]}</Text><Text dimColor>{placeholder.slice(1)}</Text></Text>
            : <Text inverse>{' '}</Text>;
    }
    const after = cursor < value.length ? nextBoundary(value, cursor) : cursor;
    return <Text wrap={modelSearch ? 'truncate-start' : undefined}>{value.slice(0, cursor)}<Text inverse>{cursor < value.length ? value.slice(cursor, after) : ' '}</Text>{value.slice(after)}</Text>;
}

// ↑/↓ in the composer: the open chat's earlier messages (tui-input-history.ts). One list per chat, made the first time it is needed from the
// chat's history (a resumed chat has its past) and added to by what is submitted after that, slash commands included.
const _histories = new Map<string, string[]>();
function _historyList(): string[] {
    const chat = String(activeChatId ?? '');
    let list = _histories.get(chat);
    if (!list) { list = InputHistory.userMessages(getChatHistory()); _histories.set(chat, list); }
    return list;
}
/** /clear and Alt+N: the model starts a new chat, but ↑ still recalls what was typed: the new chat's list starts as a copy of the old one's. */
function clearSession(): void {
    const kept = [..._historyList()];
    if (startNewSession()) _histories.set(String(activeChatId ?? ''), kept);
}

function InputLine({ ready, running, promptSuggestion, activePanel }: {
    ready:           boolean;
    running:         boolean;
    promptSuggestion: string;
    activePanel: string | null;
}) {
    const [value, setValueState] = useState('');
    // The text as of the latest key, updated at once (the state follows after a redraw): the arrows read it for the draft.
    const valueRef = useRef('');
    const setValue = useCallback((v: string) => { valueRef.current = v; setValueState(v); }, []);
    // ↑/↓ browsing of earlier messages; null when not browsing.
    const [browse, setBrowse] = useState<InputHistory.Browse | null>(null);
    const browseRef = useRef<InputHistory.Browse | null>(null);
    const setBrowsing = (b: InputHistory.Browse | null) => { browseRef.current = b; setBrowse(b); };
    const [suggestions, setSuggestions] = useState<string[]>([]);
    // Message typed and submitted before startup finished — fired once ready.
    const pendingRef = useRef<string[]>([]);
    // A message typed while no model was configured (see onSubmit): given back once one is.
    const unsentRef = useRef<string>('');
    const restoreDraftSoon = () => setTimeout(() => {
        if (!unsentRef.current || !(dom.window.getActiveMainModelList?.() ?? []).length) return;
        setValue(unsentRef.current); unsentRef.current = '';
    }, 0);
    useEffect(() => {
        if (activePanel || !unsentRef.current || !getActiveMainModelList().length) return;
        setValue(unsentRef.current);
        unsentRef.current = '';
    }, [activePanel, setValue]);

    // As soon as startup completes, dispatch any message the user sent early.
    useEffect(() => {
        if (!ready || !pendingRef.current.length) return;
        const early = pendingRef.current;
        pendingRef.current = [];
        (async () => {
            // Every early message is delivered in order (a second Enter before startup ended used to replace the first).
            for (const t of early) {
                if (t.startsWith('/')) { await handleSlash(t); continue; }   // commands need no model: /model is how one is chosen
                const activeModels = dom.window.getActiveMainModelList?.() ?? [];
                if (activeModels.length === 0) continue;
                Store.addUserMessage(t);
                await sendMessage(t);
            }
        })();
    }, [ready]);

    const onChange = useCallback((v: string) => {
        setValue(v);
        // Typing into a recalled message makes it the draft: browsing ends (the next ↑ starts again from the newest).
        if (browseRef.current) setBrowsing(null);
        if (v) Store.setPromptSuggestion('');
        if (v.startsWith('/')) {
            setSuggestions(SLASH_COMMANDS.filter(c => c.startsWith(v)));
        } else {
            setSuggestions([]);
        }
    }, []);

    // Ctrl+X Ctrl+S: the first waiting message (or, with none, the text in the box) is sent into the running work now.
    const onSteer = useCallback((text: string) => {
        const r = (dom.window as any).steerNextQueued?.(text);
        if (!r || r.did === 'none') { Store.addNotice('_Nothing waiting to steer. Type a message while the agent works, then press Ctrl+X Ctrl+S._'); return; }
        if (r.did === 'composer' || r.did === 'goal') { setValue(''); setSuggestions([]); }
        Store.addNotice(`_Steering now: ${r.text.length > 80 ? r.text.slice(0, 77) + '…' : r.text}_`);
    }, []);

    const onSubmit = useCallback(async (text: string) => {
        const t = text.trim();
        if (!t) { _selectFromPanel(); restoreDraftSoon(); return; }
        // With no model to send to, the message used to be dropped without a word (TUI report case 008). Now it is kept aside, named in a
        // note, and put back in the box as soon as a model is available (see below), so choosing one does not mean typing it again. It is
        // kept out of the box meanwhile: typing "/model …" after it would have sent both as one message.
        const accept = () => { setValue(''); setSuggestions([]); Store.setPromptSuggestion(''); setBrowsing(null); InputHistory.record(_historyList(), t); appendInputLog(inputLogPath(_workspaceRoot), t); };
        const restoreDraft = () => {
            if (!unsentRef.current || !(dom.window.getActiveMainModelList?.() ?? []).length) return;
            setValue(unsentRef.current); unsentRef.current = '';
        };

        if (!ready) {
            accept();
            // Startup still in progress — buffer the message; useEffect fires it once ready.
            pendingRef.current.push(t);
            return;
        }

        // Slash commands first: with no usable model the placeholder says "/model <provider|id> to configure", and
        // dropping every input here made that, and /help and /settings, impossible.
        if (t.startsWith('/')) {
            accept();
            await handleSlash(t);
            restoreDraft();
            return;
        }

        const activeModels = dom.window.getActiveMainModelList?.() ?? [];
        if (activeModels.length === 0) {
            unsentRef.current = t;
            accept();
            Store.addNotice(`_No model is configured, so nothing was sent. Your message is saved: ${t.length > 80 ? t.slice(0, 80) + '…' : t}. Choose a model with \`/model <provider>|<model>\` (or Alt+M) and it comes back into the box._`);
            return;
        }
        accept();

        // A message while a /goal runs waits in the queue panel like any other (Ctrl+X Ctrl+S or the badge steers it into the running turn);
        // the goal takes it into its next turn, or it runs when the goal lets go.
        if (running || goalRunning()) {
            // Agent busy — enqueue; the message appears in the queue panel, not the chat log yet.
            (dom.window.msgQueue as any)?.enqueue(t, 'queued');
            return;
        }

        Store.addUserMessage(t);
        await sendMessage(t);
    }, [running, ready]);

    // Tab with empty input accepts the prompt suggestion.
    useInput((_, key) => {
        if (Store.getState().activePanel === 'model' || Store.getState().confirm) return;   // a pending question owns the keys
        if (key.tab && !value && promptSuggestion) {
            setValue(promptSuggestion);
            Store.setPromptSuggestion('');
        }
        // ↑/↓ recall earlier messages. A panel with a list owns the arrows while it is open.
        if ((key.upArrow || key.downArrow) && !Store.getState().activePanel && !Store.getState().confirm) {
            const r = InputHistory.step(browseRef.current, key.upArrow ? 'older' : 'newer', InputHistory.entries(_historyList()), valueRef.current);
            if (!r) return;
            setBrowsing(r.browse);
            setSuggestions([]);
            setValue(r.text);
        }
    });


    const showSuggestion = ready && promptSuggestion && !value && !running;
    // Show pending indicator while startup finishes and the user has queued a message.
    const [_tick, _setTick] = useState(0);
    const hasPending = !ready && pendingRef.current.length > 0;
    useEffect(() => {
        if (!hasPending) return;
        const t = setInterval(() => _setTick(n => n + 1), 400);
        return () => clearInterval(t);
    }, [hasPending]);

    return (
        <Box flexDirection="column">
            {Store.getState().confirm && (
                <Box flexDirection="column" paddingLeft={2}>
                    <Text color="yellow">{Store.getState().confirm!.text}</Text>
                    <Box>
                        {Store.getState().confirm!.choices.map(c => {
                            const mnemonic = c.key === c.label[0]?.toLowerCase();
                            return <ClickText key={c.key} label={mnemonic ? c.label : `[${c.key}] ${c.label}`} mnemonic={mnemonic}
                                onClick={() => { Store.askConfirm(null); c.run(); }} color={c.label === 'Cancel' ? undefined : 'green'} />;
                        })}
                    </Box>
                </Box>
            )}
            {browse && (
                <Box paddingLeft={2}>
                    <Text color="cyan">{`message ${InputHistory.position(browse, InputHistory.entries(_historyList()).length)}`}</Text>
                    <Text dimColor>{'  ↑ older · ↓ newer · past the newest: back to your draft · typing edits it'}</Text>
                </Box>
            )}
            {suggestions.length > 0 && (
                <Box paddingLeft={2}>
                    <Text dimColor>{suggestions.join('  ')}</Text>
                </Box>
            )}
            {showSuggestion && (
                <Box paddingLeft={2}>
                    <Text dimColor italic>{promptSuggestion}</Text>
                    <Text dimColor> ↹</Text>
                </Box>
            )}
            {hasPending && (
                <Box paddingLeft={2}>
                    <Text color="yellow" dimColor>{`⟳ queued: ${pendingRef.current.join(" · ")}`}</Text>
                </Box>
            )}
            <Box>
                <Text color={!ready ? 'yellow' : running ? 'yellow' : 'green'}>
                    {!ready ? '⟳ ' : running ? '⟳ ' : '> '}
                </Text>
                <Box flexGrow={1}>
                    {(() => {
                        const activeModels = dom.window.getActiveMainModelList?.() ?? [];
                        const noModel = activeModels.length === 0;
                        return (
                            <PromptInput
                                value={value}
                                onChange={onChange}
                                onSubmit={onSubmit}
                                onSteer={onSteer}
                                suspended={activePanel === 'model'}
                                placeholder={
                                    !ready      ? 'starting… (you can type now)' :
                                    running     ? 'agent running…' :
                                    noModel     ? 'no model — /model <provider|id> to configure…' :
                                    'message…'
                                }
                            />
                        );
                    })()}
                </Box>
            </Box>
        </Box>
    );
}

// ── /resume ───────────────────────────────────────────────────────────────────
// `/resume`    — list sessions for this workspace (most recent first).
// `/resume N`  — restore session N from that list (1-based).
async function runResume(arg?: string): Promise<void> {
    const sessions = await listWorkspaceSessions();

    // No arg — a list to choose from (↑/↓, Enter).
    if (!arg) {
        if (!sessions.length) {
            Store.addNotice('_No previous sessions found for this workspace._');
            return;
        }
        if (Store.getState().activePanel !== 'resume') Store.setActivePanel('resume');
        return;
    }

    // Numeric arg — pick by index.
    const idx = parseInt(arg, 10) - 1;
    if (isNaN(idx) || idx < 0 || idx >= sessions.length) {
        Store.addNotice(`_Invalid session number. Use \`/resume\` to see the list._`);
        return;
    }

    await restoreSession(sessions[idx]);
}

/** Open a session chosen from the list. */
async function resumeChosen(id: string): Promise<void> {
    const row = _resumeRows.get(id);
    await restoreSession({ id, name: row?.name || row?.firstMessage || id });
}

async function restoreSession(session: { id: string; name: string }): Promise<void> {
    // A reply that is still running writes into whichever session is open when it ends: resuming now put session B's
    // late answer into session A and dropped B's pending question (TUI report case 084). Switch only when idle.
    if (isTurnBusy()) {
        Store.addNotice('_A reply is still running — wait for it or stop it (Ctrl+C or /stop), then run /resume again._');
        return;
    }
    // Messages queued behind a finished turn were written for the conversation that is being replaced.
    try { (dom.window.msgQueue as any)?.clear?.(); } catch {}
    const ok = await resumeSession(session.id);
    if (ok) { _histories.delete(String(activeChatId ?? '')); showRestoredConversation(); }   // the screen and /export now show the conversation the model has; ↑ recalls what that conversation was asked, not a list cached earlier
    Store.addNotice(ok
        ? `Resumed session: **${session.name}**`
        : `_Could not restore session (no messages saved)._`);
}

// ── /export ───────────────────────────────────────────────────────────────────
// Workspace root captured from opts when TuiApp mounts — used by runExport()
// which is module-level (no access to React props).
let _workspaceRoot = process.cwd();

// Writes the current conversation to a dated markdown file in the workspace root.
// Format: alternating ## User / ## Assistant sections, same text shown in the TUI.
async function runExport(workspaceRoot: string): Promise<void> {
    const { writeFile } = await import('node:fs/promises');
    const { join }      = await import('node:path');

    const entries = Store.getState().entries;
    if (!entries.some(e => e.type === 'user' || !e.turn.local)) {
        Store.addNotice('_Nothing to export — conversation is empty._');
        return;
    }

    const lines: string[] = [];
    const now = new Date();
    const dateStr = now.toISOString().slice(0, 10);                    // YYYY-MM-DD
    const timeStr = now.toISOString().slice(11, 16).replace(':', ''); // HHmm

    lines.push(`# Chat Export`);
    lines.push(`**Date**: ${now.toLocaleString()}`);
    lines.push(`**Workspace**: ${workspaceRoot}`);
    lines.push('');

    for (const entry of entries) {
        if (entry.type === 'user') {
            lines.push('---', '', `## User`, '', entry.text, '');
        } else if (entry.turn.local) {
            continue;   // a notice from the TUI (resumed, refused, exported), not part of the conversation
        } else {
            const text = entry.turn.finalText?.trim();
            if (text) {
                lines.push(`## Assistant`, '', text, '');
            }
        }
    }

    // Exclusive create ('wx'): an existing file, or a symlink at the name (which a plain write follows to its target outside the workspace), is never overwritten;
    // the next free "-2", "-3" … name is used instead (codex R1083).
    let filename = '';
    for (let n = 1; ; n++) {
        filename = `chat-export-${dateStr}-${timeStr}${n > 1 ? `-${n}` : ''}.md`;
        try { await writeFile(join(workspaceRoot, filename), lines.join('\n'), { encoding: 'utf8', flag: 'wx' }); break; }
        catch (e: any) { if (e?.code !== 'EEXIST' || n >= 50) throw e; }
    }

    Store.addNotice(`Exported to \`${filename}\``);
}

// Set by TuiApp (useApp's exit lives in the component); /quit and /exit call it.
let _exitApp: () => void = () => {};

// A command that throws (a failed /export, a write error) is a notice, not an unhandled rejection that ends the TUI (harness review 5.6).
async function handleSlash(cmd: string) {
    try { await _handleSlashInner(cmd); }
    catch (e: any) { try { Store.addNotice(`_${cmd.split(' ')[0]} failed: ${String(e?.message ?? e).slice(0, 300)}_`); } catch {} }
}
async function _handleSlashInner(cmd: string) {
    const parts = cmd.split(' ');
    const base  = parts[0];
    switch (base) {
        case '/clear':    clearSession(); break;
        case '/quit':
        case '/exit':     stopAgent(); _exitApp(); break;   // stops a running reply first, like /stop: the running flag lags real work by a moment, so not gated on it
        case '/stop':     stopAgent(); break;
        case '/break':    try { dom.window.stopAfterStep?.(); } catch {} break;
        case '/retry':    await retryLast(); break;
        case '/rewind':   await rewindLast(); break;
        case '/rerun':    { const t = Store.lastOriginTurn(); if (t) await rerunTurn(t); else Store.addNotice('_Nothing to rerun._'); break; }
        case '/compact':  await runCompact(); break;
        case '/export':   await runExport(_workspaceRoot); break;
        case '/resume':   await runResume(parts[1]); break;
        case '/goal':     await runGoal(cmd.slice(base.length).trim()); break;
        case '/loop':     runLoop(cmd.slice(base.length).trim()); break;
        case '/project':  Store.setActivePanel('project'); break;
        case '/tasks':    Store.setActivePanel('tasks'); break;
        case '/agent':    Store.setActivePanel('agent'); break;
        case '/model': {
            const spec = parts[1];
            if (spec) _setModel(spec);
            else Store.setActivePanel('model');
            break;
        }
        case '/role': {
            const roleName = parts[1];
            const say = (msg: string) => Store.addNotice(msg);
            if (roleName) {
                try { if ((globalThis as any).setMainAgentRole(roleName) === false) say(`_Unknown role \`${roleName}\`. \`/role\` lists the roles._`); } catch {}
            }
            else Store.setActivePanel('role');
            break;
        }
        case '/set': {
            const [key, ...valParts] = parts.slice(1);
            const say = (msg: string) => Store.addNotice(msg);
            if (!key) { Store.openPanel('settings'); break; }
            const field = keyedFields(SETTINGS_DEF).find(f => f.key === key);
            if (!field && !(Object.values(KEYS) as string[]).includes(key)) { say(`_Unknown setting \`${key}\`. \`/settings\` lists the common ones with their keys._`); break; }
            // 256k / 1.5m for a number field and for the raw keys that hold a token count; not for any raw key (5m is five minutes to a cooldown): stored as "256k" it read as 256.
            const _raw = valParts.join(' ');
            const val = field?.kind === 'number' || (!field && RAW_COUNT_KEYS.has(key!)) ? expandCount(_raw) : _raw;
            if (field?.kind === 'select' && val && !field.options.some(o => o.value === val)) {
                say(`_\`${key}\` takes one of: ${field.options.map(o => o.value || '(default)').join(', ')}._`); break;
            }
            if (field?.kind === 'toggle' && val && val !== 'true' && val !== 'false') {   // `off` was stored, shown as off, and ran as on (codex R1160)
                say(`_\`${key}\` takes true or false._`); break;
            }
            if (field?.kind === 'number' && val) {
                const why = numberFieldError(field, val);
                if (why) { say(`_\`${key}\` ${why}${field.min != null && field.max != null ? ` (${field.min}–${field.max})` : ''}; the setting is unchanged._`); break; }
            }
            // Without a value the setting goes back to its default.
            if (val) _lsSet(key, val); else { try { dom.window.localStorage?.removeItem(key); } catch {} }
            if (key === KEYS.PRIVACY_LEVEL || key === KEYS.DEV_KEY) loadCfWorkerKeys().catch(() => {});   // which Worker keys this session may use depends on both
            Store.openPanel('settings');
            break;
        }
        case '/approval': {   // the Tool approval level: off, high (host commands and deletes), all (every write)
            const level = (parts[1] ?? '').toLowerCase();
            if (level && !['off', 'high', 'all', 'default'].includes(level)) { Store.addNotice('_`/approval` takes off, high, all or default._'); break; }
            if (level) (dom.window as any)._fgYolo = false;   // an explicit level ends --yolo
            if (level === 'default') { try { dom.window.localStorage?.removeItem(KEYS.TOOL_APPROVAL); } catch {} }
            else if (level) _lsSet(KEYS.TOOL_APPROVAL, level);
            const now = (dom.window as any)._fgYolo ? 'skipped' : getToolApproval();
            Store.addNotice(`_Tool approval: **${now}**${level ? '' : ' (`/approval off|high|all|default` changes it)'}. ${now === 'skipped' ? 'No tool asks first (`--yolo`).' : now === 'off' ? 'No tool asks first.' : now === 'high' ? 'Host commands, deletes and code runs ask first.' : 'Every write, host command and browser action asks first.'} At a question: y once, s for the session, n or Esc denies._`);
            break;
        }
        case '/thinking': {   // the thinking level of the WebUI's toolbar: default (nothing is sent), off, or an effort level
            const level = (parts[1] ?? '').toLowerCase();
            if (level && !isThinkingLevel(level)) { Store.addNotice(`_\`/thinking\` takes ${THINKING_LEVELS.join(', ')}._`); break; }
            if (level) _lsSet(KEYS.THINKING_LEVEL, level);
            const now = getThinkingLevel();
            Store.addNotice(`_Thinking: **${now}**${level ? '' : ` (\`/thinking ${THINKING_LEVELS.join('|')}\` changes it)`}. ${now === 'default' ? "No thinking setting is sent: the endpoint's own default applies." : now === 'off' ? 'Thinking is turned off where the endpoint allows it.' : 'Mapped to each provider\'s own budget or effort; the next request uses it.'} Worker thinking: \`/set fg_worker_thinking_budget <tokens>\`._`);
            break;
        }
        case '/skills': {   // the skills `/<skill>` can run, with their descriptions
            const list = [...((dom.window as any).skillsRegistry?.values?.() ?? [])] as any[];
            Store.addNotice(list.length
                ? `_Skills: run one with \`/<name> [text]\`._\n${list.filter(k => !SLASH_COMMANDS.includes(`/${k.name}`)).map(k => `- \`/${k.name}\` — ${k.description ?? ''}`).join('\n')}`
                : '_No skills are loaded._');
            break;
        }
        case '/settings': Store.setActivePanel(parts[1] === 'models' ? 'model' : 'settings'); break;
        case '/help':     Store.setActivePanel('help'); break;
        // Queue management: /steer N  /queue N  /cancel N  (1-based index)
        case '/steer': case '/queue': case '/cancel': {
            // `/steer <text>` (not a number) steers the running turn with that text, as Ctrl+X Ctrl+S does with the composer's; it did nothing at all.
            const _rest = parts.slice(1).join(' ').trim();
            if (base === '/steer' && _rest && !/^\d+$/.test(_rest)) {
                const r = (dom.window as any).steerWithText?.(_rest);
                Store.addNotice(r && r.did !== 'none' ? `_Steering now: ${String(r.text ?? _rest).slice(0, 80)}_` : '_Nothing is running to steer; send the message instead._');
                break;
            }
            const idx = parseInt(_rest || '1', 10) - 1;   // the number alone (extra spaces between the command and it do not matter)
            const q   = Store.getState().queue;
            const item = q[idx];
            if (item) {
                const mq = dom.window.msgQueue as any;
                if (base === '/cancel') mq?.cancel(item.id);
                else mq?.setMode(item.id, base === '/steer' ? 'steering' : 'queued');
            } else Store.addNotice(`_No queued message${Number.isFinite(idx + 1) ? ' #' + (idx + 1) : ''}. Type a message while the agent works to queue one._`);
            break;
        }
        default: {
            // /<skill> [text]: the skill's guidance is added to that turn, as in the browser. Anything else is named, not dropped.
            const name = base.slice(1).toLowerCase();
            if (name && (dom.window as any).skillsRegistry?.has?.(name)) {
                if (isTurnBusy()) { Store.addNotice('_A reply is still running — wait for it or stop it (Ctrl+C or /stop), then run the skill again._'); break; }
                forceSkillsNextTurn([name]);
                const rest = cmd.slice(base.length).trim();
                const text = rest || `Invoke the /${name} skill.`;
                Store.addUserMessage(text);
                await sendMessage(text);
            } else {
                Store.addNotice(`_Unknown command \`${base}\`. \`/help\` lists the commands._`);
            }
        }
    }
}

// ── Root app ──────────────────────────────────────────────────────────────────

export function TuiApp({ opts }: { opts: Record<string, any> }) {
    const state = useStore();
    const { columns, rows } = useWindowSize();
    const { exit } = useApp();

    useEffect(() => { _exitApp = exit; return () => { _exitApp = () => {}; }; }, [exit]);
    useEffect(() => {
        setMouseHandler(_handleMouseClick);
        setScrollHandler(_handleMouseScroll);
        return () => { setMouseHandler(() => {}); setScrollHandler(() => {}); };
    }, []);

    // Height partitioning (all rows accounted for):
    //   STATUS_HEIGHT + logH + panelH + queueH + INPUT_HEIGHT = rows
    const queueH  = state.queue.length ? queueShown(state.queue.length, rows) + (state.queue.length > queueShown(state.queue.length, rows) ? 1 : 0) + 2 : 0;
    const panelH  = state.activePanel ? PANEL_HEIGHT : 0;
    const confirmH = state.confirm ? 2 : 0;   // the question and its choices, above the input line
    const logH    = Math.max(1, rows - STATUS_HEIGHT - INPUT_HEIGHT - panelH - queueH - confirmH);
    const modelPanelOpen = state.activePanel === 'model';

    useInput((input, key) => {
        // Ctrl-C: soft break if running, hard exit if idle
        if (key.ctrl && input === 'c') {
            const asking = Store.getState().confirm;
            if (asking?.onCancel) { Store.askConfirm(null); asking.onCancel(); }   // a tool waiting for approval is denied, so the step can end
            // A /loop between two runs is not idle: Ctrl+C ends the loop (and a run being prepared) instead of leaving the app with the loop going.
            if (state.agentRunning || activeLoop()) { try { dom.window.stopAfterStep?.(); } catch {} }
            else exit();
            return;
        }
        // A question is open (Rewind, Rerun from a step): its keys answer it, everything else waits.
        const pending = Store.getState().confirm;
        if (pending) {
            if (key.meta && input === 'x') { Store.askConfirm(null); pending.onCancel?.(); stopAgent(); return; }   // the documented hard stop also answers an approval
            if (key.ctrl || key.meta) return;
            const choice = pending.choices.find(c => c.key === input.toLowerCase());
            // Let the other input handlers see the pending question for this keypress as well.
            if (key.escape || choice) queueMicrotask(() => {
                if (Store.getState().confirm !== pending) return;
                Store.askConfirm(null);
                if (choice) choice.run(); else pending.onCancel?.();
            });
            return;
        }
        // Esc: close open panel, or stop generation if none open
        if (key.escape) {
            if (modelPanelOpen) return; // the model panel can go back from its search
            if (state.activePanel) Store.setActivePanel(state.activePanel); // toggle = close
            else if (state.agentRunning) stopAgent();
            return;
        }
        // Alt+key panel toggles and agent controls
        if (key.meta) {
            if (input === 'n') { Store.setActivePanel(null); clearSession(); return; }
            if (input === 'p') { Store.setActivePanel('project');  return; }
            if (input === 't') { Store.setActivePanel('tasks');    return; }
            if (input === 'a') { Store.setActivePanel('agent');    return; }
            // Alt+S, not Alt+,: a terminal sends Alt+punctuation in a form Ink reports as the bare character (no Alt),
            // so a shortcut on a punctuation key can never be recognised, and typed its character instead.
            if (input === 's') { Store.setActivePanel('settings'); return; }
            if (input === 'm') { Store.setActivePanel('model');    return; }
            if (input === 'r') { Store.setActivePanel('role');     return; }
            if (input === 'h') { Store.setActivePanel('help');     return; }
            if (input === 'x') { stopAgent(); return; }
            if (input === 'b') { try { dom.window.stopAfterStep?.(); } catch {} return; }
            if (input === 'u') { void retryLast(); return; }
        }
        if (modelPanelOpen) return;
        // A selectable panel list that is open: the arrows move its highlight.
        if ((key.upArrow || key.downArrow) && state.activePanel && _panelItems.kind === state.activePanel && _panelItems.items.length) {
            Store.movePanelCursor(key.upArrow ? -1 : 1, _panelItems.items.length);
            return;
        }
        // Scroll the event log: PgUp/PgDn by a page; the arrows only while a panel without a list is open (they recall messages otherwise,
        // in the composer).
        if (key.pageUp)   Store.scroll(Math.max(1, logH - 2));
        if (key.pageDown) Store.scroll(-Math.max(1, logH - 2));
        if (state.activePanel) {
            if (key.upArrow)   Store.scroll(1);
            if (key.downArrow) Store.scroll(-1);
        }
    });

    const workspaceRoot: string = opts?.workspaceRoot ?? process.cwd();
    // Keep the module-level variable in sync so handleSlash (no prop access) can use it.
    _workspaceRoot = workspaceRoot;

    return (
        <Box flexDirection="column" width={columns} height={rows}>
            {/* Top: 1-line status bar — model, running state, context fill */}
            <StatusBar agentRunning={state.agentRunning} ready={state.ready} />

            {/* Middle: scrollable conversation log */}
            <EventLog
                height={logH} width={columns}
                entries={state.entries} scrollOffset={state.scrollOffset}
            />

            {/* Optional panel (12 rows) — opens below log, above input */}
            {state.activePanel && (
                <Panel
                    name={state.activePanel}
                    height={PANEL_HEIGHT}
                    workspaceRoot={workspaceRoot}
                />
            )}

            {/* Pending-message queue (collapses when empty) */}
            <QueuePanel queue={state.queue} rows={rows} />

            {/* Bottom: always-visible input line */}
            <InputLine
                ready={state.ready}
                running={state.agentRunning}
                promptSuggestion={state.promptSuggestion ?? ''}
                activePanel={state.activePanel}
            />
        </Box>
    );
}
