// The TUI asks before a tool the Tool approval setting covers: a handler answers requestToolApproval where the WebUI has its toast.
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import * as Store from '../tui/tui-store.ts';

let T: any;
beforeAll(async () => { T = await import('../tools.ts'); });
beforeEach(() => { T.reopenApprovals(); Store.askConfirm(null); });
afterEach(() => { T.setApprovalHandler(null); Store.askConfirm(null); T.revokeToolApprovals(''); });

const press = (key: string) => { const c = Store.getState().confirm!; c.choices.find(x => x.key === key)!.run(); Store.askConfirm(null); };
const tick = () => new Promise(r => setTimeout(r, 0));

describe('TUI tool approval', () => {
    it('config.ts exports getToolApproval as a module export (tui-app.tsx imports it by name; a missing export stopped the TUI at startup)', async () => {
        const C: any = await import('../config.ts');
        expect(typeof C.getToolApproval).toBe('function');
    });

    it('without a handler and without the toast nothing asks (a headless run)', async () => {
        expect(await T.requestToolApproval('delete_file', { path: 'a.txt' })).toBe(true);
    });

    it('the question carries no control characters from a model-written path (an ESC sequence could repaint it)', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const p = T.requestToolApproval('delete_file', { path: 'a\x1b[2K\rsafe.txt' });
        await tick();
        expect(Store.getState().confirm?.text).not.toMatch(/[\x00-\x1f\x7f]/);
        press('n');
        expect(await p).toBe(false);
        // the tool name sits in the label of the second choice
        const q = Store.askToolApproval({ toolName: 'read_file\x1b[2J', summary: 'x' });
        await tick();
        for (const c of Store.getState().confirm!.choices) expect(c.label).not.toMatch(/[\x00-\x1f\x7f]/);
        Store.getState().confirm!.onCancel!(); Store.askConfirm(null);
        await q;
        expect(await p).toBe(false);
    });

    it('a long command shows both its head and its tail in the question (the harmful part may be last)', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const p = T.requestToolApproval('execute_code', { language: 'bash', code: 'echo ' + 'x'.repeat(250) + ' && rm -rf /precious' });
        await tick();
        const t = Store.getState().confirm?.text ?? '';
        expect(t).toContain('echo xxx');
        expect(t).toContain('rm -rf /precious');
        press('n');
        expect(await p).toBe(false);
    });

    it('asks, and Allow once lets the call run and asks again the next time', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const p = T.requestToolApproval('delete_file', { path: 'a.txt' });
        await tick();
        expect(Store.getState().confirm?.text).toContain('a.txt');
        press('y');
        expect(await p).toBe(true);
        expect(T.hasSessionApproval('delete_file')).toBe(false);
    });

    it('Deny refuses, and Esc (onCancel) refuses too', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const a = T.requestToolApproval('delete_file', { path: 'a.txt' });
        await tick(); press('n');
        expect(await a).toBe(false);
        const b = T.requestToolApproval('delete_file', { path: 'b.txt' });
        await tick(); Store.getState().confirm!.onCancel!(); Store.askConfirm(null);
        expect(await b).toBe(false);
    });

    it('Allow for the session is remembered under the tool name', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const p = T.requestToolApproval('delete_file', { path: 'a.txt' });
        await tick(); press('s');
        expect(await p).toBe(true);
        expect(T.hasSessionApproval('delete_file')).toBe(true);
    });

    it('two calls at once are asked one after the other', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const a = T.requestToolApproval('delete_file', { path: 'a.txt' });
        const b = T.requestToolApproval('delete_file', { path: 'b.txt' });
        await tick();
        expect(Store.getState().confirm?.text).toContain('a.txt');
        press('y'); await tick();
        expect(Store.getState().confirm?.text).toContain('b.txt');
        press('n');
        expect([await a, await b]).toEqual([true, false]);
    });

    it('Stop denies the question on screen and takes it down', async () => {
        T.setApprovalHandler(Store.askToolApproval, Store.dismissToolApproval);
        const p = T.requestToolApproval('delete_file', { path: 'a.txt' });
        await tick();
        T.cancelPendingApprovals();
        expect(await p).toBe(false);
        expect(Store.getState().confirm).toBeNull();
    });
});
