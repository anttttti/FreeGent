// The event logs are conversation transcripts: a directory and files that persistence creates are the user's alone (am examination 2026-12-09, item 7).
import { describe, it, expect } from 'vitest';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SessionPersistence } from '../session-persistence.ts';

describe('SessionPersistence file modes', () => {
    it('creates its directory 0700 and a log 0600, whatever the umask lets through', async () => {
        const dir = join(mkdtempSync(join(tmpdir(), 'sp-')), 'events');   // not there yet: persistence creates it
        const sp: any = new SessionPersistence(dir, 10_000);
        sp.enqueue('s1', { type: 'tool/result', seq: 1, time: 1, data: { n: 1 } });
        await sp.flush();
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        expect(statSync(join(dir, 's1.jsonl')).mode & 0o777).toBe(0o600);
    });
});
