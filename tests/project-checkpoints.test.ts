// A project archive (Export / Import) carries the chats' workspace snapshots, so the Chats tab's Start/End reset and the checkpoint restore still work
// after the archive is imported on another browser. The Local Folder part of a snapshot never goes in.
import 'fake-indexeddb/auto';
import { gunzipSync } from 'node:zlib';
import { beforeAll, beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { validateProjectData } from '../workspace.ts';

const W = window as any;
const CHATS = ['chat-a', 'chat-b', 'ghost', 'big-new', 'big-old'];

beforeAll(async () => { await import('../chat-state.ts'); W.loadAgentsContext = vi.fn(); W.loadSkills = vi.fn(); });
beforeEach(async () => {
    localStorage.clear(); W.setActiveChatId(''); W.setSessionStore(null); W.stopTurnAndWait = vi.fn(async () => true);
    document.body.innerHTML = '<input id="project-name-input" value="Demo">';
    for (const f of await W.listWorkspaceFiles()) await W.deleteWorkspaceFile(f.name);
    for (const id of CHATS) await W.deleteCheckpointData(id);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.spyOn(window, 'alert').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

const setChats = (...c: Array<{ id: string; name: string; lastAt?: number }>) => localStorage.setItem('fg_chat_list', JSON.stringify(c));
const read = async (n: string) => { const r = await W.readWorkspaceFile(n); return r ? { content: r.content, encoding: r.encoding ?? null } : null; };
const names = async () => (await W.listWorkspaceFiles()).map((r: any) => r.name).sort();

async function exportArchive() {
    let blob: any, fname = '';
    (URL as any).createObjectURL = (b: any) => { blob = b; return 'blob:test'; };
    (URL as any).revokeObjectURL = () => {};
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { fname = this.download; });
    await W.exportProject();
    if (!blob) return null;
    const raw = Buffer.from(await new Promise<ArrayBuffer>(res => { const r = new FileReader(); r.onload = () => res(r.result as ArrayBuffer); r.readAsArrayBuffer(blob); }));
    const text = (fname.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8');
    return { fname, raw, text, data: JSON.parse(text) };
}
const asFile = (a: { fname: string; raw: Buffer; text: string }) => ({
    files: [{ name: a.fname, arrayBuffer: async () => a.raw.buffer.slice(a.raw.byteOffset, a.raw.byteOffset + a.raw.byteLength), text: async () => a.text }], value: 'x',
});
const importJson = (data: any) => W.importProject({ files: [{ name: 'p.fg_project.json', text: async () => JSON.stringify(data) }], value: 'x' });

describe('project archive and workspace snapshots', () => {
    it('round trip: the snapshots come back and a restore from them puts the files back', async () => {
        await W.writeWorkspaceFile('a.txt', 'one');
        await W.writeWorkspaceFile('img.png', 'iVBORw0KGgo=', null, 'base64');
        await W.saveCheckpointSnapshot('chat-a', '1000');
        await W.writeWorkspaceFile('a.txt', 'two');
        await W.writeWorkspaceFile('new.txt', 'n');
        await W.saveCheckpointSnapshot('chat-a', '2000');
        setChats({ id: 'chat-a', name: 'A', lastAt: 5 });
        const before = await W.getChatSnapshotInfo('chat-a');

        const arc = (await exportArchive())!;
        expect(arc.data.checkpoints.map((r: any) => r.ckptId)).toEqual(['1000', '2000']);
        expect(arc.data.checkpointsOmitted).toBeUndefined();                           // bookkeeping for the confirm, never written to the file
        expect(JSON.stringify(arc.data.checkpoints)).not.toMatch(/local/i);            // the Local Folder part of a snapshot stays out

        await W.deleteCheckpointData('chat-a');
        expect(await W.getChatSnapshotInfo('chat-a')).toBeNull();
        await importJson(arc.data);
        expect(await W.getChatSnapshotInfo('chat-a')).toEqual(before);

        await W.restoreCheckpointWorkspace('chat-a', '1000');
        expect(await read('a.txt')).toEqual({ content: 'one', encoding: null });
        expect(await read('img.png')).toEqual({ content: 'iVBORw0KGgo=', encoding: 'base64' });
        expect(await names()).not.toContain('new.txt');
    });

    it('survives the real file: gzip (or plain JSON) written by Export is read back by Import', async () => {
        await W.writeWorkspaceFile('a.txt', 'one');
        await W.saveCheckpointSnapshot('chat-a', '1000');
        setChats({ id: 'chat-a', name: 'A' });
        const arc = (await exportArchive())!;
        await W.deleteCheckpointData('chat-a');
        await W.importProject(asFile(arc));
        expect((await W.getChatSnapshotInfo('chat-a')).count).toBe(1);
    });

    it('an imported chain replaces the chat\'s own chain instead of mixing into it', async () => {
        await W.writeWorkspaceFile('a.txt', 'one');
        await W.saveCheckpointSnapshot('chat-a', '1000');
        setChats({ id: 'chat-a', name: 'A' });
        const arc = (await exportArchive())!;
        await W.writeWorkspaceFile('a.txt', 'later');
        await W.saveCheckpointSnapshot('chat-a', '3000');                    // made after the export
        await importJson(arc.data);
        expect(await W.getCheckpointDiff('chat-a', '3000')).toBeNull();
        expect(await W.getCheckpointDiff('chat-a', '1000')).not.toBeNull();
        expect((await W.getChatSnapshotInfo('chat-a')).count).toBe(1);
    });

    it('snapshots of a chat the file does not list are not imported', async () => {
        const rec = (chatId: string) => ({ chatId, ckptId: '1000', ts: 1000, idbDelta: [{ name: 'a.txt', content: 'x', op: 'add' }], idbHashes: {} });
        await importJson({ fg_project: '1.0', name: 'P', workspace: [], chatData: { fg_chat_list: JSON.stringify([{ id: 'chat-a', name: 'A' }]) }, checkpoints: [rec('chat-a'), rec('ghost')] });
        expect(await W.getChatSnapshotInfo('chat-a')).not.toBeNull();
        expect(await W.getChatSnapshotInfo('ghost')).toBeNull();
    });

    it('an archive from before snapshots were exported leaves the snapshots here as they were', async () => {
        await W.writeWorkspaceFile('a.txt', 'one');
        await W.saveCheckpointSnapshot('chat-a', '1000');
        await importJson({ fg_project: '1.0', name: 'Old', workspace: [], chatData: { fg_chat_list: JSON.stringify([{ id: 'chat-a', name: 'A' }]) } });
        expect(await W.getCheckpointDiff('chat-a', '1000')).not.toBeNull();
    });

    it('an imported snapshot names no folder, so a restore on a folder-less workspace deletes nothing it should not and writes only workspace files', async () => {
        await importJson({ fg_project: '1.0', name: 'P', workspace: [{ name: 'keep.txt', content: 'k' }], chatData: { fg_chat_list: JSON.stringify([{ id: 'chat-a', name: 'A' }]) },
            checkpoints: [{ chatId: 'chat-a', ckptId: '1000', ts: 1000, idbDelta: [{ name: 'a.txt', content: 'x', op: 'add' }], idbHashes: { 'a.txt': 'h' },
                localDelta: [{ name: 'evil.txt', content: 'e', op: 'add' }], localFolder: 'Home', localRoot: { isSameEntry: 1 } }] });
        const r = await W.restoreCheckpointWorkspace('chat-a', '1000');
        expect(r).toMatchObject({ localFiles: [], localFolder: null, found: true });
        expect(await names()).toEqual(['a.txt']);
    });

    it('a snapshot that does not fit the budget is left out and the person is told before the backup is made', async () => {
        const big = 'x'.repeat(30 * 1024 * 1024);
        await W.writeWorkspaceFile('big.txt', big);
        await W.saveCheckpointSnapshot('big-new', '1000');
        await W.saveCheckpointSnapshot('big-old', '1000');
        setChats({ id: 'big-new', name: 'Newer chat', lastAt: 10 }, { id: 'big-old', name: 'Older chat', lastAt: 1 });
        const arc = (await exportArchive())!;
        expect(arc.data.checkpoints.map((r: any) => r.chatId)).toEqual(['big-new']);   // the more recent chat got the room
        const msg = String((window.confirm as any).mock.calls[0]?.[0]);
        expect(msg).toContain('Older chat');
        expect(msg).toContain('workspace snapshots');
    }, 60_000);
});

describe('validateProjectData: workspace snapshots', () => {
    const ok = () => ({ chatId: 'c', ckptId: '1', ts: 1, idbDelta: [{ name: 'a.txt', content: 'x', op: 'add' }, { name: 'b.txt', content: null, op: 'delete' }, { name: 'i.png', content: 'AA==', op: 'modify', encoding: 'base64' }], idbHashes: {} });
    const check = (r: any) => () => validateProjectData({ fg_project: '1.0', workspace: [], checkpoints: [r] });

    it('accepts what an export writes', () => { expect(check(ok())).not.toThrow(); });
    it('refuses a list that is not a list, and entries that are not snapshots', () => {
        expect(() => validateProjectData({ fg_project: '1.0', workspace: [], checkpoints: {} })).toThrow(/snapshots must be a list/);
        expect(check(null)).toThrow(/not a snapshot/);
        expect(check({ ...ok(), chatId: '' })).toThrow(/no chat or id/);
        expect(check({ ...ok(), ts: 'now' })).toThrow(/no time/);
        expect(check({ ...ok(), idbDelta: {} })).toThrow(/no file list/);
    });
    it('refuses a file name that leaves the workspace, an unknown change, text that is not text and an unknown encoding', () => {
        expect(check({ ...ok(), idbDelta: [{ name: '../x', content: 'x', op: 'add' }] })).toThrow(/outside the workspace/);
        expect(check({ ...ok(), idbDelta: [{ name: 'a', content: 'x', op: 'rename' }] })).toThrow(/unknown change/);
        expect(check({ ...ok(), idbDelta: [{ name: 'a', content: 5, op: 'add' }] })).toThrow(/no text/);
        expect(check({ ...ok(), idbDelta: [{ name: 'a', content: 'x', op: 'delete' }] })).toThrow(/no text/);
        expect(check({ ...ok(), idbDelta: [{ name: 'a', content: 'x', op: 'add', encoding: 'hex' }] })).toThrow(/unknown encoding/);
    });
    it('refuses nothing it would have to throw away halfway: a bad snapshot stops the import before the workspace is touched', async () => {
        await W.writeWorkspaceFile('mine.txt', 'mine');
        await importJson({ fg_project: '1.0', name: 'Bad', workspace: [{ name: 'new.txt', content: 'n' }], chatData: { fg_chat_list: JSON.stringify([{ id: 'chat-a', name: 'A' }]) },
            checkpoints: [{ ...ok(), chatId: 'chat-a', idbDelta: [{ name: '../x', content: 'x', op: 'add' }] }] });
        expect(await names()).toEqual(['mine.txt']);
        expect(String((window.alert as any).mock.calls[0]?.[0])).toMatch(/Import failed.*outside the workspace/);
    });
});
