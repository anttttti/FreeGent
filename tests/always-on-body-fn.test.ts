// A skill whose text comes from a function (body_fn) is rendered in the system prompt when it is switched on for good; before, it was in neither place.
import { describe, it, expect } from 'vitest';

const W: any = window;

describe('always-on skills with a body_fn', () => {
    it('appears in the system prompt under its own heading, and a saved body still wins over the function', () => {
        W.setMainAgentRole?.('director');
        W.skillsRegistry.set('probe-dynamic', { name: 'probe-dynamic', type: 'skill', body: '', body_fn: () => 'DYNAMIC_PROBE_TEXT_4412', description: 'probe', trigger_on_message_pattern: '' });
        W.activeSkills.add('probe-dynamic');
        try {
            expect(W.buildSystemPrompt()).toMatch(/### Always-on skill: probe-dynamic\nDYNAMIC_PROBE_TEXT_4412/);
            W.skillsRegistry.get('probe-dynamic').__defaults = { body: '' };
            W.skillsRegistry.get('probe-dynamic').body = 'SAVED_BODY_9981';
            const p = W.buildSystemPrompt();
            expect(p).toContain('SAVED_BODY_9981');
            expect(p).not.toContain('DYNAMIC_PROBE_TEXT_4412');
        } finally { W.activeSkills.delete('probe-dynamic'); W.skillsRegistry.delete('probe-dynamic'); }
    });
});
