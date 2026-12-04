// apply_patch by the main agent goes through the same task-status gate as write_file and replace_in_file: a task's status moves only with update_task_status.
import 'fake-indexeddb/auto';
import { describe, it, expect, beforeAll } from 'vitest';

const W: any = window;
beforeAll(async () => { await import('../tools.ts'); W.refreshTasks = async () => {}; });   // writing a task file refreshes the Tasks board (UI)
const TASK = '---\nid: 001\ntitle: T\nstatus: todo\npriority: Medium\n---\n# T\nBody line.\n';
const patch = (a: string, b: string, line: number) => `--- a/fg-tasks/001-t.md\n+++ b/fg-tasks/001-t.md\n@@ -${line},1 +${line},1 @@\n-${a}\n+${b}\n`;

describe('apply_patch and task status', () => {
    it('refuses a patch that moves the status line, and leaves the file as it was', async () => {
        await W.agentWriteFile('fg-tasks/001-t.md', TASK);
        const r = await W.executeToolAsync('apply_patch', { path: 'fg-tasks/001-t.md', patch: patch('status: todo', 'status: done', 4) }, null);
        expect(String(r.error ?? '')).toMatch(/would change the status of fg-tasks\/001-t\.md from todo to done/);
        expect(await W.agentReadFile('fg-tasks/001-t.md')).toBe(TASK);
    });
    it('still applies a patch that leaves the status alone', async () => {
        await W.agentWriteFile('fg-tasks/001-t.md', TASK);
        const r = await W.executeToolAsync('apply_patch', { path: 'fg-tasks/001-t.md', patch: patch('Body line.', 'Body line, edited.', 8) }, null);
        expect(r.error).toBeUndefined();
        expect(await W.agentReadFile('fg-tasks/001-t.md')).toContain('Body line, edited.');
    });
});
