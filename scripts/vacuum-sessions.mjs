#!/usr/bin/env node
// Gives back the space the turn-log retention frees in ~/.freegent/sessions.db (deleted rows leave free pages inside the file; the file itself only shrinks on VACUUM).
// VACUUM writes a full copy first, so it needs about the database's size in free disk: this checks that and refuses otherwise. Close FreeGent's TUI and any fg-run first.
//   node scripts/vacuum-sessions.mjs [path-to-sessions.db]
import { statSync, statfsSync, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const path = process.argv[2] || join(homedir(), '.freegent', 'sessions.db');
const size = statSync(path).size + (existsSync(path + '-wal') ? statSync(path + '-wal').size : 0);   // the log is folded into the copy too
const fsInfo = statfsSync(dirname(path));
const free = fsInfo.bavail * fsInfo.bsize;
console.log(`${path}: ${(size / 1048576).toFixed(0)} MB, ${(free / 1048576).toFixed(0)} MB free on its disk`);
if (free < size * 1.2) { console.error(`Not enough free disk: VACUUM needs about ${(size * 1.2 / 1048576).toFixed(0)} MB. Nothing was changed.`); process.exit(2); }
const db = new DatabaseSync(path);
try {
    db.exec('PRAGMA busy_timeout = 5000');
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.exec('VACUUM');
} catch (e) { console.error(`VACUUM failed: ${e.message}. Is FreeGent running?`); process.exitCode = 1; }
finally { db.close(); }
if (process.exitCode) process.exit();
console.log(`now ${(statSync(path).size / 1048576).toFixed(0)} MB`);
