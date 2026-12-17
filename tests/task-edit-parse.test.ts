import { describe, it, expect } from 'vitest';
import { parseTaskForEdit } from '../tasks.ts';

describe('parseTaskForEdit', () => {
    it('a task file with no criteria heading keeps its Log and Attachments out of the description', () => {
        const p = parseTaskForEdit('---\nid: 1\ntitle: T\nstatus: todo\n---\n# T\nDo the thing.\n\n## Attachments\n- a.txt\n\n## Log\n- 2026-12-14 started\n');
        expect(p.desc).toBe('Do the thing.');
        expect(p.attachments).toEqual(['a.txt']);
        expect(p.rest).toContain('## Log\n- 2026-12-14 started');
        expect(p.rest).not.toContain('## Attachments');
    });
    it('a task file with criteria splits as before', () => {
        const p = parseTaskForEdit('---\nid: 1\n---\n# T\nDesc\n## Acceptance Criteria\n- [x] one\n- [ ] two\n## Log\nentry\n');
        expect(p.desc).toBe('Desc');
        expect(p.criteria).toEqual([{ text: 'one', checked: true }, { text: 'two', checked: false }]);
        expect(p.rest).toBe('## Log\nentry\n');
    });
});
