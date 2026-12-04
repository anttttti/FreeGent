// flush() returns only when nothing is queued and nothing is being written (Sol 6.2 review of dbca1d1: a timer drain that took the next batch
// while flush waited was still writing it when flush returned, and the headless CLI could exit first).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionPersistence } from '../session-persistence.ts';

describe('SessionPersistence.flush', () => {
    it('waits for a batch a concurrent drain took while it was waiting', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sp-'));
        const sp: any = new SessionPersistence(dir, 10_000);
        const ev = (seq: number) => ({ type: 'tool/result', seq, time: seq, data: { n: seq } });
        sp.enqueue('s1', ev(1));
        const first = sp._drain();                 // a drain is writing batch 1
        sp.enqueue('s1', ev(2));                   // batch 2 queued meanwhile
        const timerDrain = sp._drain();            // the timer's drain waits for batch 1, then takes batch 2
        await sp.flush();                          // flush must not return before batch 2 is on disk
        const lines = readFileSync(join(dir, 's1.jsonl'), 'utf8').trim().split('\n');
        expect(lines).toHaveLength(2);
        await Promise.all([first, timerDrain]);
    });

    it('a new process starts on a fresh line after a log whose last write was torn', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'sp-'));
        const ev = (seq: number) => ({ type: 'tool/result', seq, time: seq, data: { n: seq } });
        writeFileSync(join(dir, 's1.jsonl'), JSON.stringify(ev(0)) + '\n' + '{"seq":1,"ty');   // a crash mid-append: a fragment, no newline
        const sp: any = new SessionPersistence(dir, 10_000);
        sp.enqueue('s1', ev(1));
        await sp.flush();
        expect((await new SessionPersistence(dir, 10_000).load('s1')).map((e: any) => e.seq)).toEqual([0, 1]);
    });
});
