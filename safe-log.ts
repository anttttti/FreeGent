// safe-log.ts — where the headless runner and the TUI write their transcripts, and how.
//
// The log holds every prompt and every reply. It used to be a fixed name in /tmp opened with plain appendFileSync: another local user could
// plant a symlink there first (the transcript was then appended to any file the victim could write: ~/.bashrc, authorized_keys), and the file
// was created with the umask, readable by every local user (hermes C10). Now: a per-user directory, a refusal to follow a symlink at the end of
// the path, and mode 0600.
import { openSync, writeSync, closeSync, constants, mkdirSync, lstatSync, chmodSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, dirname, basename } from 'node:path';

const OWN_ONLY = 0o600;

/** Append one line. Never follows a symlink at `path`, creates the file private to the user; throws if it cannot (callers swallow log errors). */
export function logAppend(path: string, line: string, _encoding?: string): void {
    const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, OWN_ONLY);
    try { writeSync(fd, line); } finally { closeSync(fd); }
}

/** Start a new log: a non-empty `path` becomes `path.<UTC time>` and only the newest `keep` of those stay, so a run's log is there after the next ones. Never throws. */
export function rotateLog(path: string, keep = 5): void {
    try {
        if (lstatSync(path).size === 0) return;
        renameSync(path, `${path}.${new Date().toISOString().replace(/[:.]/g, '-')}`);
        const dir = dirname(path), base = `${basename(path)}.`;   // not path.slice: a bare relative name has dirname '.', and the slice cut a letter off the name
        // The whole archive suffix (the UTC time written above), so another file that starts with the log's name is not taken for an old log.
        const old = readdirSync(dir).filter(n => n.startsWith(base) && /^\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z$/.test(n.slice(base.length))).sort();
        for (const n of old.slice(0, Math.max(0, old.length - keep))) unlinkSync(join(dir, n));
    } catch {}
}

function ownedDir(dir: string): boolean {
    try {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        let st = lstatSync(dir);
        // A directory that already existed keeps the mode it had: private it, when it is ours (the files in it are 0600 either way).
        if (st.isDirectory() && !st.isSymbolicLink() && (st.mode & 0o077) && (typeof process.getuid !== 'function' || st.uid === process.getuid())) { try { chmodSync(dir, 0o700); st = lstatSync(dir); } catch {} }
        // Our own directory, not a link to somewhere else and not another user's.
        return st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== 'function' || st.uid === process.getuid());
    } catch { return false; }
}

/** The default log file for `name`: in the user's own ~/.freegent, else in a private directory under the temp folder. */
export function defaultLogPath(name: string): string {
    const home = join(homedir(), '.freegent');
    if (ownedDir(home)) return join(home, name);
    const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'user';
    const tmp = join(tmpdir(), `freegent-${uid}`);
    if (ownedDir(tmp)) return join(tmp, name);
    return '';   // neither directory is ours (S3): no log path, so nothing is written into a directory another user may control
}
