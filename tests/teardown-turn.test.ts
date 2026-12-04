// A turn that unwinds after Stop must not tear down the turn the next message started.
import { describe, it, expect, beforeAll } from 'vitest';
import { setActiveAbortController, setAgentStreaming, setActivePlaceholder } from '../state.ts';
import * as state from '../state.ts';

let core: any;
beforeAll(async () => { core = await import('../agent-core.ts'); (window as any).addVoiceButtons = () => {}; });   // setInputState redraws the voice buttons (UI)

describe('_tearDownTurn', () => {
    it('leaves the state alone when another turn owns the controller, and clears it when the turn is its own', () => {
        const oldCtrl = new AbortController(), newCtrl = new AbortController(), ph: any = { marker: 'new turn' };
        const session: any = { abortController: oldCtrl };
        // the old turn was stopped; the next message started a new one
        setActiveAbortController(newCtrl); setActivePlaceholder(ph); setAgentStreaming(true);
        core._tearDownTurn(session, oldCtrl);
        expect(state.activeAbortController).toBe(newCtrl);
        expect(state.activePlaceholder).toBe(ph);
        expect(state.agentStreaming).toBe(true);
        expect(session.abortController).toBeNull();                 // the old turn's own handle is still released
        core._tearDownTurn(session, newCtrl);                       // the new turn ends: now it is cleared
        expect(state.activeAbortController).toBeNull();
        expect(state.activePlaceholder).toBeNull();
        expect(state.agentStreaming).toBe(false);
    });
    it('without a controller argument it clears as before', () => {
        setActiveAbortController(new AbortController()); setAgentStreaming(true);
        core._tearDownTurn();
        expect(state.activeAbortController).toBeNull();
        expect(state.agentStreaming).toBe(false);
    });
});
