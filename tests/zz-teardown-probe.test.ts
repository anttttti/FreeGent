// Wave Q26 probe — F20-8 (Q20 code-read HIGH): agent-core.ts:1416 calls `_tearDownTurn()`
// with NO ctrl argument on the send-preparation-error path → the identity guard at :1156 is
// skipped → setActiveAbortController(null) runs unconditionally. The finding claims a stale
// unwinding turn can thereby wipe a NEWER turn's placeholder/Stop/input state.
//
// EXAMINATION-ONLY: no product file changed. This probe documents what the code ACTUALLY does:
//  - behavioral: the real exported `_tearDownTurn` (agent-core.ts) and the real turn-owner slot,
//  - static: source pins for the :1416 call site and every turn-start gate that decides whether
//    a "newer turn" can even exist when :1416 runs.
// Result (see notes/2026-12-11_waveQ26_probe_teardown.md): the no-arg wipe mechanism is REAL
// (guard skipped), but the harmful interleaving is NOT reachable — every turn-start path is
// gated on agentStreaming, so the only state :1416 can wipe is the failing send's OWN turn.
// Verdict: REFUTED as a HIGH; downgraded to LOW (defense-in-depth: pass the send's own ctrl).

import { describe, it, expect, beforeAll } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as state from '../state.ts';
const { setActiveAbortController, setAgentStreaming, setActivePlaceholder, aiBusy } = state;

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const coreSrc = readFileSync(join(ROOT, 'agent-core.ts'), 'utf-8');

let core: any;
beforeAll(async () => {
    // Same pattern as tests/teardown-turn.test.ts: agent-core is not setup-loaded; the import
    // runs its Object.assign(window, …) bridge. setInputState (called by _tearDownTurn) redraws
    // the voice buttons, hence the stub.
    core = await import('../agent-core.ts');
    (window as any).addVoiceButtons = () => {};
});

describe('Q26 probe — F20-8 mechanism: no-arg _tearDownTurn skips the identity guard', () => {
    it('no-arg call wipes a newer turn\'s ctrl/placeholder/streaming unconditionally (guard skipped)', () => {
        const newerCtrl = new AbortController();
        const ph: any = { marker: 'newer turn placeholder' };
        setActiveAbortController(newerCtrl); setActivePlaceholder(ph); setAgentStreaming(true);
        core._tearDownTurn();                       // exactly the :1416 call shape
        expect(state.activeAbortController).toBeNull();   // newer turn's ctrl WIPED
        expect(state.activePlaceholder).toBeNull();       // newer turn's placeholder WIPED
        expect(state.agentStreaming).toBe(false);        // streaming state WIPED
    });

    it('passing the stale turn\'s ctrl IS guarded: newer turn survives, stale session handle released', () => {
        const staleCtrl = new AbortController(), newerCtrl = new AbortController();
        const ph: any = { marker: 'newer turn' };
        const session: any = { abortController: staleCtrl };
        setActiveAbortController(newerCtrl); setActivePlaceholder(ph); setAgentStreaming(true);
        core._tearDownTurn(session, staleCtrl);
        expect(state.activeAbortController).toBe(newerCtrl);
        expect(state.activePlaceholder).toBe(ph);
        expect(state.agentStreaming).toBe(true);
        expect(session.abortController).toBeNull();      // the stale turn's own handle still released
    });

    it('aiBusy() covers agentStreaming — retryLastTurn cannot start a newer turn mid-send', () => {
        setAgentStreaming(true);
        expect(aiBusy()).toBe(true);                    // retryLastTurn :1773 `if (aiBusy() …) return;`
        setAgentStreaming(false);
        expect(aiBusy()).toBe(false);
    });
});

describe('Q26 probe — turn-owner single slot: no newer turn can start during send preparation', () => {
    it('beginPreparation("send") blocks beginPreparation("turn") — a dequeued turn cannot claim the slot', async () => {
        const { beginPreparation, endPreparation, currentPreparation, preparing } = await import('../turn-owner.ts');
        expect(preparing()).toBe(false);
        const sendPrep = beginPreparation('send', { chat: null, check: () => true });
        try {
            expect(sendPrep).not.toBeNull();
            expect(currentPreparation()?.kind).toBe('send');
            // turn-owner.ts:29 `if (_cur) return null;` — the queued-turn preparation is refused:
            expect(beginPreparation('turn', { chat: null })).toBeNull();
        } finally {
            endPreparation(sendPrep!);
        }
        expect(preparing()).toBe(false);               // slot released again
    });
});

describe('Q26 probe — static pins: the :1416 call site and the gates that decide its reachability', () => {
    it('the :1416 call exists and passes NO ctrl, gated only on agentStreaming', () => {
        // agent-core.ts:1416 (send-preparation catch): the no-arg shape the finding flags.
        expect(coreSrc).toContain('if (agentStreaming) _tearDownTurn();');
        // the guard it skips requires a ctrl argument (agent-core.ts:1156):
        expect(coreSrc).toContain('if (ctrl && activeAbortController && activeAbortController !== ctrl) {');
        // and the unguarded body really is the unconditional wipe (:1160-1164):
        expect(coreSrc).toContain('setActiveAbortController(null);');
    });

    it('every browser turn-start path is gated on agentStreaming, so no newer turn can exist at :1416', () => {
        // agentSend entry (:1372): streaming send never reaches its own try/catch — it delegates to the enqueue path.
        expect(coreSrc).toContain('if (agentStreaming || _turnPreparing()) return _agentSendReady(container);');
        // _agentSendReady re-entry (:1456): enqueues text instead of starting a second turn.
        expect(coreSrc).toContain('if (agentStreaming || _turnPreparing()) {');
        // _processQueue (:1075): a dequeued turn returns while any turn streams.
        expect(coreSrc).toContain('async function _processQueue(): Promise<void> {\n    if (agentStreaming) {');
        // retryLastTurn (:1773): aiBusy() = agentStreaming || aiJob || preparing() (state.ts:143).
        expect(coreSrc).toContain('if (aiBusy() || !lastUserMessageText) return;');
        // Turn errors inside the send are caught in-place and the send's OWN teardown is ctrl-guarded (:1754),
        // so a mid-turn failure never propagates to :1416 with a foreign owner:
        expect(coreSrc).toContain('_handleTurnError(err, placeholder, \'agent\');');
        expect(coreSrc).toContain('_tearDownTurn(undefined, _ctrl1);');
    });

    it('agentSend is window-bridge-only (not an ES export): the :1416 path is reachable in principle, but only through the full send flow', () => {
        expect(core.agentSend).toBeUndefined();                      // no named export — harness code cannot import it
        expect(typeof (window as any).agentSend).toBe('function');   // Object.assign(window, …) bridge, agent-core.ts:2268
    });
});