// panel-defs.ts — Platform-agnostic UI definitions for FreeGent panels.
//
// A PanelDef describes WHAT is in a panel: sections, fields, types, options,
// and the localStorage key that stores each value.  It contains NO rendering
// code.  Platform renderers translate it into their native primitives:
//
//   TUI    → tui-app.tsx     <SettingsPanel>       → Ink <Text> / <Box>
//   (the WebUI settings forms in settings-ui.ts are hand-written, not generated from this)
//
// The same localStorage key space (fg_*) is shared between both platforms,
// so any value written by the WebUI is immediately visible to the TUI and
// vice-versa.

import { rangeOf, labelOf, THINKING_LEVELS, THINKING_LEVEL_LABELS } from './settings-defs.js';

// ── Field types ───────────────────────────────────────────────────────────────

interface NumberField {
    kind:        'number';
    key:         string;           // localStorage key (fg_*)
    label:       string;
    placeholder?: string;          // shown when value is empty (= using default)
    min?:        number;
    max?:        number;
    step?:       number;
}

interface SelectField {
    kind:    'select';
    key:     string;
    label:   string;
    options: Array<{ value: string; label: string }>;
}

interface TextField {
    kind:        'text';
    key:         string;
    label:       string;
    placeholder?: string;
    secret?:     boolean;          // render as password in WebUI; masked in TUI
}

interface ToggleField {
    kind:        'toggle';
    key:         string;
    label:       string;
    description?: string;
}

interface HeadingField { kind: 'heading'; text: string }
interface HintField    { kind: 'hint';    text: string }

/** A count with an optional k/K (thousands) or m/M (millions) suffix, decimal: "230k" is 230000. Anything else passes through unchanged. */
/** Keys outside the Settings panel that hold a token count, so `/set` reads 256k as 256000 for them. */
export const RAW_COUNT_KEYS: ReadonlySet<string> = new Set(['fg_openai_context']);
export function expandCount(value: string): string {
    const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM])\s*$/.exec(value);
    const n = m ? Math.round(parseFloat(m[1]) * (m[2].toLowerCase() === 'k' ? 1e3 : 1e6)) : NaN;
    return Number.isSafeInteger(n) ? String(n) : value;   // a number too large to be exact would print as "1e+24" and be read as 1
}

/** Why `value` is not acceptable for a number field (not a number, below min, above max), or null. The panels and /set share it
 *  so a value the panel would refuse cannot be set from the command line (TUI report case 036: /set fg_temperature 3.5 was sent as is). */
export function numberFieldError(field: { min?: number; max?: number; step?: number; label?: string }, value: string): string | null {
    value = expandCount(value);
    const n = Number(value);
    if (value.trim() === '' || !Number.isFinite(n)) return 'is not a number';
    if (field.step === 1 && !/^\s*[+-]?\d+\s*$/.test(value)) return 'must be a whole number';   // 1.5 and 1e2 were stored as typed and read as 1 (codex R1158, R1161)
    if (field.min != null && n < field.min) return `must be at least ${field.min}`;
    if (field.max != null && n > field.max) return `must be at most ${field.max}`;
    return null;
}

export type FieldDef =
    | NumberField | SelectField | TextField | ToggleField
    | HeadingField | HintField;

// ── Section / panel containers ────────────────────────────────────────────────

export interface SectionDef {
    title?:  string;
    hint?:   string;
    fields:  FieldDef[];
}

interface PanelDef {
    id:       string;
    title:    string;
    sections: SectionDef[];
}

// Helper: extract all fields that have a localStorage key
export function keyedFields(panel: PanelDef): Array<FieldDef & { key: string }> {
    return panel.sections
        .flatMap(s => s.fields)
        .filter((f): f is FieldDef & { key: string } => 'key' in f);
}

// ── Settings panel definition ─────────────────────────────────────────────────
// Covers the settings accessible to both WebUI and TUI.
// Complex WebUI-only UI (drag-to-reorder model list, file pickers, role editors)
// is still in settings-ui.ts / index.html and is NOT mirrored here — the schema
// is for the "form-like" settings that map cleanly to a key → value pair.

export const SETTINGS_DEF: PanelDef = {
    id:    'settings',
    title: 'Settings',
    sections: [
        {
            title: 'Thinking',
            hint:  'Default sends no thinking setting (the endpoint decides). /thinking <level> also sets the level; workers have their own budget.',
            fields: [
                {
                    kind: 'select', key: 'fg_thinking_level', label: 'Thinking level',
                    options: THINKING_LEVELS.map(value => ({ value, label: THINKING_LEVEL_LABELS[value] + (value === 'default' ? " (the endpoint's own)" : '') })),
                },
                { kind: 'number', key: 'fg_worker_thinking_budget', label: labelOf('fg_worker_thinking_budget'), placeholder: 'tokens; -1 = the main level, 0 = off', ...rangeOf('fg_worker_thinking_budget') },
            ],
        },
        {
            title: 'Sampling',
            hint:  'Override LLM sampling parameters. Leave empty to use the provider default.',
            fields: [
                { kind: 'number', key: 'fg_temperature', label: 'Temperature', placeholder: 'default', ...rangeOf('fg_temperature') },
                { kind: 'number', key: 'fg_top_p',       label: 'Top P',       placeholder: 'default', ...rangeOf('fg_top_p') },
                { kind: 'number', key: 'fg_top_k',       label: 'Top K',       placeholder: 'default', ...rangeOf('fg_top_k') },
            ],
        },
        {
            title: 'Agent',
            fields: [
                {
                    kind: 'select', key: 'fg_retry_mode', label: 'Retry mode',
                    options: [
                        { value: 'exponential', label: 'Exponential backoff (default)' },
                        { value: 'fixed-30s',   label: 'Fixed 30 s' },
                        { value: 'fixed-2m',    label: 'Fixed 2 min' },
                        { value: 'fixed-5m',    label: 'Fixed 5 min' },
                    ],
                },
                { kind: 'number', key: 'fg_agent_compact_tokens', label: 'Compact at (tokens)',   placeholder: '0 = off' },
                { kind: 'number', key: 'fg_agent_max_rounds',     label: labelOf('fg_agent_max_rounds'),      placeholder: '100', ...rangeOf('fg_agent_max_rounds') },
                {
                    kind: 'select', key: 'fg_intent_validation', label: 'Intent validation',
                    options: [
                        { value: 'off',       label: 'Off' },
                        { value: 'heuristic', label: 'Heuristic (default)' },
                        { value: 'llm',       label: 'LLM-based' },
                    ],
                },
                {
                    kind: 'select', key: 'fg_tool_approval', label: 'Tool approval',
                    options: [
                        { value: '',     label: 'Default (follows the sandbox)' },
                        { value: 'off',  label: 'Off' },
                        { value: 'high', label: 'High-risk only (delete, execute)' },
                        { value: 'all',  label: 'All writes' },
                    ],
                },
            ],
        },
        {
            title: 'Search',
            fields: [
                {
                    kind: 'select', key: 'fg_search_provider', label: 'Search provider',
                    options: [
                        { value: 'auto',      label: 'Auto (Tavily → Brave → Wikipedia)' },
                        { value: 'tavily',    label: 'Tavily' },
                        { value: 'brave',     label: 'Brave' },
                        { value: 'wikipedia', label: 'Wikipedia only' },
                    ],
                },
            ],
        },
        {
            title: 'Context',
            fields: [
                { kind: 'toggle', key: 'fg_agent_proactive_compact', label: 'Proactive compaction',
                  description: 'Compact history before hitting the hard context limit.' },
                { kind: 'toggle', key: 'fg_agent_tool_result_truncation', label: 'Tool result truncation',
                  description: 'Cap tool results stored in history to avoid context bloat.' },
                { kind: 'number', key: 'fg_agent_max_tool_result',    label: labelOf('fg_agent_max_tool_result'),    placeholder: '100000', ...rangeOf('fg_agent_max_tool_result') },
                { kind: 'number', key: 'fg_director_max_tool_result', label: labelOf('fg_director_max_tool_result'), placeholder: '100000', ...rangeOf('fg_director_max_tool_result') },
            ],
        },
        {
            title: 'Workers',
            fields: [
                { kind: 'toggle', key: 'fg_agent_lean_workers',     label: labelOf('fg_agent_lean_workers') },
                { kind: 'toggle', key: 'fg_agent_worker_history',   label: labelOf('fg_agent_worker_history') },
                { kind: 'toggle', key: 'fg_agent_worker_reduce',    label: 'Worker output reduce' },
                { kind: 'toggle', key: 'fg_agent_role_model_routing', label: 'Role model routing' },
                {
                    kind: 'select', key: 'fg_agent_max_delegation_depth', label: 'Max delegation depth',
                    options: [
                        { value: '0', label: '0 — disabled' },
                        { value: '1', label: '1 — one level' },
                        { value: '2', label: '2 — two levels' },
                    ],
                },
            ],
        },
    ],
};
