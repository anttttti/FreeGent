// Wave Q13 probe — nudge-emitter.ts DOM-only dedup (Q6 finding N1).
// EXAMINATION-ONLY: no product file was changed. This file pins current behaviour
// and documents the bug so a future fix cannot silently regress it.
import { describe, it, expect, beforeEach, vi } from 'vitest';

describe('Q13 nudge probe — DOM-only dedup (Q6 N1)', () => {
    beforeEach(() => {
        window.setChatHistory([]);
        window.convoLogTurn = vi.fn();
        window.getShowNudges = () => true;
        document.body.innerHTML = '<div id="agent-messages"></div>';
    });

    // (a) PIN CURRENT BEHAVIOR — the working path.
    it('suppresses a second nudge with the same name while the DOM marker is present', () => {
        window.emitNudge('probe_same', 'first');
        window.emitNudge('probe_same', 'second');
        const notes = document.querySelectorAll('.agent-msg-nudge');
        expect(notes).toHaveLength(1);
        expect(notes[0].textContent).toBe('(nudge) first');
    });

    // (b) PIN THE BUG — dedup state lives in the DOM, so losing the DOM loses the dedup.
    // Q6-N1: dedup is DOM-only; this passes because the bug exists.
    it('re-fires the same nudge after the DOM marker is removed (teardown / headless)', () => {
        window.emitNudge('probe_teardown', 'first pass');
        expect(document.querySelectorAll('.agent-msg-nudge')).toHaveLength(1);

        // Simulate DOM teardown (chat switch, container reset, headless re-render).
        document.querySelectorAll('.agent-msg-nudge').forEach((el) => el.remove());

        window.emitNudge('probe_teardown', 'second pass');
        const notes = document.querySelectorAll('.agent-msg-nudge');
        expect(notes).toHaveLength(1);               // the duplicate got through — no module-level memory
        expect(notes[0].textContent).toBe('(nudge) second pass');

        // History/log are still correct, so the defect is invisible to any log-based check.
        expect(window.getChatHistory()).toHaveLength(2);
        expect(window.convoLogTurn).toHaveBeenCalledTimes(2);
    });

    // (c) dedup-key edge #1 — the key is the nudge NAME only, not (name, text).
    // Q6-N1 (worse face): distinct content sharing a name is silently DROPPED.
    it('drops distinct texts that share a name — the key is the name, not the content', () => {
        window.emitNudge('probe_name_only', 'text A');
        window.emitNudge('probe_name_only', 'text B');
        const notes = document.querySelectorAll('.agent-msg-nudge');
        expect(notes).toHaveLength(1);               // text B never reaches the user
        expect(notes[0].textContent).toBe('(nudge) text A');
        expect(window.getChatHistory()).toHaveLength(2);
    });

    // (c) dedup-key edge #2 — the real rehydrate path (chat-state.ts:666) re-emits
    // EVERY stored nudge under the same name 'history', so a reloaded session shows
    // one bubble for the whole nudge history.
    it('rehydrates every stored nudge under the name "history" — only the first renders', () => {
        const stored = [
            { role: 'user', content: '<nudge>guidance one</nudge>' },
            { role: 'user', content: '<nudge>guidance two</nudge>' },
            { role: 'user', content: '<nudge>guidance three</nudge>' },
        ];
        stored.forEach((m) => window.emitNudge('history', m.content.replace(/<\/?nudge>/g, ''), { suppressHistory: true, suppressLog: true }));
        const notes = document.querySelectorAll('.agent-msg-nudge');
        expect(notes).toHaveLength(1);               // three nudges in, one bubble out
        expect(notes[0].textContent).toBe('(nudge) guidance one');
    });

    // (c) dedup-key edge #3 — two interleaved different names keep independent markers,
    // so only same-name pairs interact; interleaving does not rescue a duplicate.
    it('interleaved different names each get a marker, then a repeat of either is blocked', () => {
        window.emitNudge('probe_a', 'a1');
        window.emitNudge('probe_b', 'b1');
        expect(document.querySelectorAll('.agent-msg-nudge')).toHaveLength(2);
        window.emitNudge('probe_a', 'a2');           // blocked by the DOM marker for 'probe_a'
        expect(document.querySelectorAll('.agent-msg-nudge')).toHaveLength(2);
    });
});