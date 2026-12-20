// tui-input-log.ts — what was typed in the terminal UI, kept per workspace so ↑ reaches it in the next session, as a shell's history does.
//
// The chat's own messages cannot give it back: a /loop's runs are stored as the bare prompt, a slash command is not a message at all, and a scripted
// run in the same folder wrote messages nobody typed. One JSON string per line in ~/.freegent/input-history/<workspace hash>.jsonl, owner-only.
import { appendFileSync, readFileSync, writeFileSync, renameSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { credentialFreeSettings } from '../profile-keys.js';

const KEEP = 500;          // lines kept on disk, and offered
const MAX_LINE = 20_000;   // a pasted file is not history

/** The file of a workspace folder (the same 16-hex hash the session store prefixes its chat ids with). */
export function inputLogPath(workspaceRoot: string, dir = process.env.FREEGENT_INPUT_HISTORY_DIR || join(homedir(), '.freegent', 'input-history')): string {
    return join(dir, `${createHash('sha256').update(resolve(workspaceRoot)).digest('hex').slice(0, 16)}.jsonl`);
}

/** The typed lines, oldest first (empty when there is no file or it is damaged). */
export function loadInputLog(path: string): string[] {
    try {
        const out: string[] = [];
        for (const line of readFileSync(path, 'utf8').split('\n')) {
            if (!line) continue;
            try { const v = JSON.parse(line); if (typeof v === 'string' && v.trim() && v.length <= MAX_LINE) out.push(v); } catch {}
        }
        return out.slice(-KEEP);
    } catch { return []; }
}

/** Add one typed line. Never throws: history is a convenience. The file is cut back to the newest lines when it has grown to twice KEEP. */
export function appendInputLog(path: string, text: string): void {
    const t = text.trim();
    if (!t || t.length > MAX_LINE) return;
    const set = /^\/set\s+(\S+)\s+([\s\S]+)$/.exec(t);
    if (set && !(set[1] in credentialFreeSettings({ [set[1]]: set[2] }))) return;   // a key typed into /set stays off the disk, as it stays out of the profile
    try {
        mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
        appendFileSync(path, JSON.stringify(t) + '\n', { mode: 0o600 });
        if (Math.random() < 0.02) {   // now and then: reading the file on every line would be wasteful
            const all = loadInputLog(path);
            if (existsSync(path) && all.length >= KEEP) {   // written beside and moved into place: a crash in the middle leaves the old file, not half a new one
                const tmp = `${path}.${process.pid}.tmp`;
                writeFileSync(tmp, all.slice(-KEEP).map(l => JSON.stringify(l)).join('\n') + '\n', { mode: 0o600 });
                renameSync(tmp, path);
            }
        }
    } catch {}
}
