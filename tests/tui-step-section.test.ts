// A step shows its thinking open by default (as the WebUI follows it); a model call with only reply text shows that, a tool call's result stays
// closed; a click on a label overrides that. A model that sends its text only as reasoning has no Output section, so its text shows under Thinking.
import { describe, it, expect } from 'vitest';
import * as Store from '../tui/tui-store.ts';

describe('the section a step shows open', () => {
    it('is the thinking while the step has any, else a model call\'s reply text, else none', () => {
        const s = Store.addStep(Store.addTurn(), 'Thinking…');
        expect(Store.shownSection(s)).toBeNull();
        Store.bufferAppend(s, 'reasoning so far', 'thinking');      // still in the buffer: the live step already shows it
        expect(Store.shownSection(s)).toBe('Thinking');
        Store.flushStep(s);
        Store.patchStep(s, { output: 'answer' });
        expect(Store.shownSection(s)).toBe('Thinking');
        const plain = Store.addStep(Store.addTurn(), 'Thinking:coder');
        Store.patchStep(plain, { output: 'reply' });
        expect(Store.shownSection(plain)).toBe('Output');
    });
    it('a worker\'s model call and the compaction request show their reply text too (qwen review of 3e6e465)', () => {
        for (const label of ['worker:a1:coder', 'worker:synthesize:synthesize', 'compacting…']) {
            const s = Store.addStep(Store.addTurn(), label);
            Store.patchStep(s, { output: 'reply' });
            expect(Store.shownSection(s), label).toBe('Output');
        }
    });
    it('a tool call stays closed with its result, and shows its progress lines while it runs', () => {
        const tool = Store.addStep(Store.addTurn(), 'read_file');
        Store.patchStep(tool, { output: '{"ok":true}' });
        expect(Store.shownSection(tool)).toBeNull();
        Store.patchStep(tool, { thinking: 'running…' });
        expect(Store.shownSection(tool)).toBe('Thinking');
    });
    it('a click closes what is shown, or opens another, whichever default was in effect', () => {
        const s = Store.addStep(Store.addTurn(), 'Thinking…');
        Store.patchStep(s, { thinking: 't', output: 'o' });
        Store.toggleStepSection(s, 'Thinking');
        expect(Store.shownSection(s)).toBeNull();
        Store.toggleStepSection(s, 'Output');
        expect(Store.shownSection(s)).toBe('Output');
        Store.toggleStepSection(s, 'Output');
        expect(Store.shownSection(s)).toBeNull();
    });
});

describe('a truncated step', () => {
    it('keeps the reason the WebUI badge shows (exploration Q05: markTruncated dropped it)', async () => {
        const { makeTuiPlaceholder } = await import('../tui/tui-placeholder.ts');
        Store.replaceEntries([]);
        const ph: any = makeTuiPlaceholder();
        const t = ph.addThinkingTask({ histLen: 0 });
        t.markTruncated('stream_stalled:idle_timeout');
        const step = (Store.getState().entries.at(-1) as any).turn.steps[0];
        expect([step.status, step.truncatedReason]).toEqual(['truncated', 'stream_stalled:idle_timeout']);
    });
});
