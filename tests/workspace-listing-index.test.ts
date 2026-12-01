// The workspace listing (agentListFiles) read every record's whole value through a cursor, so each shell command paid the size of the workspace (0.5 s at 3,000 x 20 KB).
// It now takes names from getAllKeys and (size, lastModified) from the 'meta' index (DB version 6). A database made at version 5 has no index: the upgrade creates it,
// and records without a size are still listed (read whole, as before).
import { describe, it, expect, beforeAll } from 'vitest';
import { IDBFactory } from 'fake-indexeddb';

const W = globalThis as any;
beforeAll(async () => {
    globalThis.indexedDB = new IDBFactory();
    // A version-5 database as an older build left it: the files store without the index; one record from before sizes were stored.
    await new Promise<void>((res, rej) => {
        const q = indexedDB.open('FreeGentDB', 5);
        q.onupgradeneeded = () => {
            const d = q.result;
            d.createObjectStore('files', { keyPath: 'name' }); d.createObjectStore('handles', { keyPath: 'id' }); d.createObjectStore('checkpoints', { keyPath: 'id' });
            d.createObjectStore('projects', { keyPath: 'id' }); d.createObjectStore('syncbase', { keyPath: 'id' });
        };
        q.onsuccess = () => {
            const tx = q.result.transaction('files', 'readwrite'); const st = tx.objectStore('files');
            st.put({ name: 'b.txt', content: 'héllo', size: 6, lastModified: 1000 });
            st.put({ name: 'a/legacy.txt', content: 'old record' });                     // no size, no lastModified
            st.put({ name: 'a/c.bin', content: 'AAEC', encoding: 'base64', size: 3, lastModified: 2000 });
            tx.oncomplete = () => { q.result.close(); res(); }; tx.onerror = () => rej(tx.error);
        };
        q.onerror = () => rej(q.error);
    });
    await import('../workspace.ts');
    await W.initDB();
});

describe('workspace listing without reading contents', () => {
    it('lists a version-5 database after the upgrade, sorted by name, legacy record included', async () => {
        const l = await W.agentListFiles();
        expect(l.map((f: any) => f.name)).toEqual(['a/c.bin', 'a/legacy.txt', 'b.txt']);
        expect(l.find((f: any) => f.name === 'b.txt')).toMatchObject({ size: 6, lastModified: 1000 });
        expect(l.find((f: any) => f.name === 'a/legacy.txt').size).toBe('old record'.length);
    });
    it('a new write is listed with its size and time, and a delete drops it', async () => {
        await W.agentWriteFile('new.txt', 'hello');
        let l = await W.agentListFiles();
        const f = l.find((x: any) => x.name === 'new.txt');
        expect(f.size).toBe(5); expect(typeof f.lastModified).toBe('number');
        await W.agentDeleteFile('new.txt');
        l = await W.agentListFiles();
        expect(l.some((x: any) => x.name === 'new.txt')).toBe(false);
    });
});

describe('cleanupDanglingCheckpoints reads keys, not every snapshot', () => {
    it('removes the records of chats that no longer exist, keeps the live ones, and never purges on an empty id list', async () => {
        const db: IDBDatabase = await new Promise((res, rej) => { const q = indexedDB.open('FreeGentDB'); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
        await new Promise<void>((res, rej) => { const tx = db.transaction('checkpoints', 'readwrite'); const st = tx.objectStore('checkpoints');
            for (const id of ['live1/c1', 'live1/c2', 'live2/c9', 'gone/c1', 'gone/c2', 'gone2/x/y']) st.put({ id, chatId: id.split('/')[0], content: 'x'.repeat(1000) });
            tx.oncomplete = () => res(); tx.onerror = () => rej(tx.error); });
        const keys = () => new Promise<string[]>(res => { const q = db.transaction('checkpoints').objectStore('checkpoints').getAllKeys(); q.onsuccess = () => res(q.result as string[]); });
        await W.cleanupDanglingCheckpoints([]);                                         // the chat list did not load: nothing is purged
        expect((await keys()).length).toBe(6);
        await W.cleanupDanglingCheckpoints(['live1', 'live2']);
        expect(await keys()).toEqual(['live1/c1', 'live1/c2', 'live2/c9']);
        db.close();
    });
});
