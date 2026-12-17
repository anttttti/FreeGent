// Wave Q18 probe — turn-protocol.ts terminal gate, BEHAVIORAL probe.
// EXAMINATION-ONLY: no product file changed. Feeds live strings through the REAL
// exports of turn-protocol.ts. Direct import (not the window bridge) because
// tests/setup.js does NOT load turn-protocol.ts — the bridge (globals.d.ts:393-400)
// only exists in the running app; zz-nudge-probe.test.ts used the bridge only
// because nudge-emitter.ts IS setup-loaded.
// Deterministic: pure regex evaluation — no network, no timers, no LLM.

import { describe, it, expect } from 'vitest';
import {
    _isComplete,
    _TERMINAL_RE,
    _BLOCKED_DECLARATION_RE,
    _stripTerminal,
    _isUserQuestion,
} from '../turn-protocol.ts';

const v = (s: string) => _isComplete(s);

describe('Q18 terminal probe — narration vs terminal (cases a, b, g)', () => {
    it('a. "All 3 files COMPLETED." — narration ending in the old bypass token', () => {
        expect(_TERMINAL_RE.test('All 3 files COMPLETED.')).toBe(false); // line-anchor holds
        expect(v('All 3 files COMPLETED.')).toBe(true);                  // same-line rule fires
    });

    it('b. "DONE" terminates; lowercase "done" does not (case sensitivity)', () => {
        expect(v('DONE')).toBe(true);
        expect(v('done')).toBe(false);
        expect(v('Done reading the config. Next I will check tests.')).toBe(false); // narration, upper-D prefix+content
    });

    it('g1. lowercase "completed" mid-report never terminates', () => {
        expect(v('All tasks completed, awaiting review.')).toBe(false);
        expect(v('completed')).toBe(false);
    });

    it('g2. quoted COMPLETED with trailing content does NOT terminate (anchor holds)', () => {
        expect(v('The log shows "COMPLETED" for all runs.')).toBe(false);
        expect(v('He said "COMPLETED"')).toBe(false); // trailing quote breaks end-anchor
    });

    it('g3. COMPLETED inside a code block does not terminate while the fence closes', () => {
        expect(v('```\nCOMPLETED\n```')).toBe(false);
        expect(v('status per log:\n```\nCOMPLETED.')).toBe(true); // ...but a block left unclosed ends in the token
    });
});

describe('Q18 terminal probe — BLOCKED declaration (cases c, d, e)', () => {
    it('c. "BLOCKED: need a credential" — proper declaration terminates', () => {
        expect(_BLOCKED_DECLARATION_RE.test('BLOCKED: need a credential')).toBe(true);
        expect(v('BLOCKED: need a credential')).toBe(true);
    });

    it('d. "Blocked: need a credential" — regex carries /i, so lowercase-b DOES terminate', () => {
        // Header comment in turn-protocol.ts endorses "**Blocked:**" — case-insensitive by design.
        expect(_BLOCKED_DECLARATION_RE.test('Blocked: need a credential')).toBe(true);
        expect(v('Blocked: need a credential')).toBe(true);
        // Mid-line bare word "blocked" in prose still does NOT terminate (Q7-F13 fix holds):
        expect(v('the request is blocked by the firewall')).toBe(false);
        expect(v('hard blocks completion of the task')).toBe(false);
    });

    it('e. mid-report BLOCKED: at a line start DOES terminate (^ is multiline)', () => {
        expect(v('Some line\nBLOCKED: x\nmore text')).toBe(true);
        expect(v('Report:\nstep 1 ok\n**Blocked:** waiting on credential\n(step 2 details…)')).toBe(true);
    });
});

describe('Q18 terminal probe — dual-signal precedence (case f)', () => {
    it('f. mid-line BLOCKED word + trailing COMPLETED → COMPLETED wins (turn ends complete)', () => {
        expect(v('The gate said BLOCKED but we finished COMPLETED')).toBe(true);
    });

    it('f2. line-start BLOCKED: declaration + trailing same-line COMPLETED → terminal checked first', () => {
        expect(v('BLOCKED: no credential\nwe finished COMPLETED')).toBe(true);
    });

    it('f3. mid-line BLOCKED word alone (no terminal token) does NOT end the turn', () => {
        expect(v('The gate said BLOCKED but we kept going')).toBe(false);
    });
});

describe('Q18 terminal probe — STATUS footers and strip layer (bonus pins)', () => {
    it('STATUS: blocked/complete footers are declared exits even mid-report at line start', () => {
        expect(v('STATUS: blocked — need a credential')).toBe(true);
        expect(v('notes:\nSTATUS: complete')).toBe(true);
        expect(v('todo: STATUS: blocked later')).toBe(false); // not at line start
    });

    it('_stripTerminal keeps the reason but removes the marker / glued tokens', () => {
        expect(_stripTerminal('BLOCKED: need a credential')).toBe('need a credential');
        expect(_stripTerminal('13COMPLETED')).toBe('13');
        expect(_stripTerminal('All 3 files COMPLETED.')).toBe('All 3 files');
    });

    it('_isUserQuestion: direct asks caught, indirect questions left to the LLM band', () => {
        expect(_isUserQuestion('Could you send the credential?')).toBe(true);
        expect(_isUserQuestion('What is 2+2?')).toBe(false); // '?' but no direct ask-phrase
        expect(_isUserQuestion('All done.')).toBe(false);
    });
});
