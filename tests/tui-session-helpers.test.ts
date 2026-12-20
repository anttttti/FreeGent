// Pieces behind the TUI/CLI report fixes that need no terminal: restoring the screen from a saved history, number-field validation, which
// settings are credentials, unknown roles, and reloading skills / roles / AGENTS.md after the agent writes them through a workspace adapter.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import * as Store from '../tui/tui-store.ts';
import { numberFieldError, expandCount, SETTINGS_DEF, keyedFields } from '../panel-defs.ts';
import { isCredentialKey } from '../profile-keys.ts';

const W = window as any;
const clean = { user: (s: string) => s.replace(/^<workspace_files>[\s\S]*?<\/workspace_files>\s*/, '').trim(), answer: (s: string) => s.replace(/\s*COMPLETED\s*$/, '') };

describe('entriesFromHistory (resume shows the conversation, cases 007, 021)', () => {
    const history = [
        { role: 'user', content: '<workspace_files>\n(empty)\n</workspace_files>\n\nFirst question' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"content":"x"}' },
        { role: 'assistant', content: 'First answer.\nCOMPLETED' },
        { role: 'user', content: '<nudge>do not stop</nudge>' },
        { role: 'user', content: 'Second question' },
        { role: 'assistant', content: '[The user stopped this request before it was answered. Do not carry it out unless they ask for it again.]' },
    ];
    it('one user entry per user message and one answer per exchange; harness lines are left out', () => {
        const e = Store.entriesFromHistory(history, clean);
        expect(e.map(x => x.type)).toEqual(['user', 'turn', 'user', 'turn']);
        expect((e[0] as any).text).toBe('First question');
        expect((e[1] as any).turn.finalText).toBe('First answer.');
        expect((e[1] as any).turn.done).toBe(true);
        expect((e[2] as any).text).toBe('Second question');
        // The stopped exchange has no answer and still its turn, with the message to rewind to (without it /rewind and Rerun took the exchange before).
        expect([(e[3] as any).turn.finalText, (e[3] as any).turn.origin.text, (e[3] as any).turn.origin.historyLen]).toEqual([null, 'Second question', 5]);
    });
    it('the text of a step that called tools is not the answer: an exchange that stopped on a tool call shows none', () => {
        const stopped = [
            { role: 'user', content: 'Q1' },
            { role: 'assistant', content: 'A1' },
            { role: 'user', content: 'Q2' },
            { role: 'assistant', content: '(earlier reasoning not kept)<|constrain|><|end|>assistant to=run_workers', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_workers', arguments: '{}' } }] },
        ];
        const e = Store.entriesFromHistory(stopped, clean);
        expect(e.map(x => x.type)).toEqual(['user', 'turn', 'user', 'turn']);
        expect((e[1] as any).turn.finalText).toBe('A1');
        expect((e[3] as any).turn.finalText).toBeNull();
    });
    it('the resume picker shows the local date and time, on the clock of the turn header (codex M16)', () => {
        const was = process.env.TZ; process.env.TZ = 'Pacific/Auckland';
        try {
            const ts = Date.UTC(2026, 11, 1, 20, 45);   // 2026-12-01 20:45 UTC is 09:45 the next day in Auckland (NZDT)
            expect(Store.localDateTime(ts)).toBe('2026-12-02 09:45');
            expect(Store.localDateTime(ts).slice(11)).toBe(Store.clockTime(ts));
        } finally { if (was === undefined) delete process.env.TZ; else process.env.TZ = was; }
    });
    it('replaceEntries takes a very long list (splice(...list) of it would throw RangeError)', () => {
        const many = Array.from({ length: 300_000 }, () => ({ type: 'notice' } as any));
        Store.replaceEntries(many);
        expect(Store.getState().entries).toHaveLength(300_000);
        Store.replaceEntries([]);
    });
    it('an empty history is an empty screen', () => expect(Store.entriesFromHistory([], clean)).toEqual([]));
    it('local notices are marked and replaceEntries swaps the screen', () => {
        Store.replaceEntries([]);
        Store.addNotice('Resumed');
        const t = Store.getState().entries[0] as any;
        expect(t.turn.local).toBe(true);
        Store.replaceEntries(Store.entriesFromHistory(history, clean));
        expect(Store.getState().entries).toHaveLength(4);
    });
});

describe('numberFieldError (/set and the panels share it, case 036)', () => {
    const temp = keyedFields(SETTINGS_DEF).find(f => f.key === 'fg_temperature') as any;
    it('refuses out-of-range and non-numbers, accepts the range', () => {
        expect(numberFieldError(temp, '3.5')).toMatch(/at most 2/);
        expect(numberFieldError(temp, '-1')).toMatch(/at least 0/);
        expect(numberFieldError(temp, 'warm')).toMatch(/not a number/);
        expect(numberFieldError(temp, '')).toMatch(/not a number/);
        expect(numberFieldError(temp, '0.4')).toBeNull();
        expect(numberFieldError(temp, '2')).toBeNull();
    });
    it('a field without bounds only needs a number', () => {
        expect(numberFieldError({}, '12345')).toBeNull();
        expect(numberFieldError({}, 'x')).not.toBeNull();
    });
});

describe('credential keys (case 026)', () => {
    it('the compaction threshold is a setting; keys, secrets and tokens are credentials', () => {
        expect(isCredentialKey('fg_agent_compact_tokens')).toBe(false);
        expect(isCredentialKey('fg_temperature')).toBe(false);
        expect(isCredentialKey('fg_token_server')).toBe(true);   // `token` anywhere as a whole word, not only at the end (ZE21 / Q14)
        for (const k of ['fg_openai_key', 'fg_github_token', 'fg_tokenharbor_key', 'fg_some_secret', 'fg_password'])
            expect(isCredentialKey(k), k).toBe(true);
    });
});

describe('roles', () => {
    beforeAll(async () => { await import('../workers.ts'); });
    it('an unknown role is refused and the current one stays (cases 035, 043)', () => {
        expect(W.setMainAgentRole('director')).toBe(true);
        const before = W.mainAgentRole?.name;
        expect(W.setMainAgentRole('no-such-role-xyz')).toBe(false);
        expect(W.mainAgentRole?.name).toBe(before);
        expect(W.setMainAgentRole('coder')).toBe(true);
        expect(W.mainAgentRole?.name).toBe('coder');
        W.setMainAgentRole('director');
    });
});

describe('writes through a workspace adapter reload what the agent reads (case 046)', () => {
    it('skills, roles and AGENTS.md', async () => {
        const { setWorkspaceAdapter, agentWriteFile, agentDeleteFile } = await import('../workspace.ts');
        const loadSkills = vi.fn(), loadRoles = vi.fn(), loadAgentsContext = vi.fn();
        Object.assign(globalThis, { loadSkills, loadRoles, loadAgentsContext }); Object.assign(W, { loadSkills, loadRoles, loadAgentsContext });
        setWorkspaceAdapter({ agentWriteFile: async () => {}, agentDeleteFile: async () => {} } as any);
        try {
            await agentWriteFile('skills/meeting-style/SKILL.md', '---\nname: x\n---');
            expect(loadSkills).toHaveBeenCalledTimes(1);
            await agentWriteFile('roles/planner.md', 'x');
            expect(loadRoles).toHaveBeenCalledTimes(1);
            await agentWriteFile('./AGENTS.md', 'x');
            expect(loadAgentsContext).toHaveBeenCalledTimes(1);
            await agentWriteFile('notes/other.md', 'x');
            expect(loadSkills).toHaveBeenCalledTimes(1); expect(loadRoles).toHaveBeenCalledTimes(1);
            await agentDeleteFile('skills/meeting-style/SKILL.md');
            expect(loadSkills).toHaveBeenCalledTimes(2);
        } finally { setWorkspaceAdapter(null as any); }
    });
});

describe('deleting an instruction file in the browser workspace reloads what the agent reads (codex R911)', () => {
    it('AGENTS.md', async () => {
        await import('fake-indexeddb/auto');
        const { agentWriteFile, agentDeleteFile } = await import('../workspace.ts');
        const loadAgentsContext = vi.fn();
        Object.assign(globalThis, { loadAgentsContext }); Object.assign(W, { loadAgentsContext });
        await agentWriteFile('AGENTS.md', 'be brief');
        loadAgentsContext.mockClear();
        await agentDeleteFile('AGENTS.md');
        expect(loadAgentsContext).toHaveBeenCalledTimes(1);
    });
});

describe('expandCount (k and m suffixes for counts)', () => {
    it('expands k and m, leaves everything else as typed, and does not print a number too large to be exact as 1e+24', () => {
        expect(expandCount('230k')).toBe('230000');
        expect(expandCount('0.5m')).toBe('500000');
        expect(expandCount(' 1.5K ')).toBe('1500');
        for (const v of ['230kk', '-5k', '1e2', '0x10', '', 'k']) expect(expandCount(v)).toBe(v);
        expect(expandCount('999999999999999999999k')).toBe('999999999999999999999k');
        expect(numberFieldError({ min: 1, label: 'x' }, '999999999999999999999k')).toMatch(/not a number/);
    });
});
