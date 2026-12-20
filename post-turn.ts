// post-turn.ts — FreeGent: post-turn background agent system (the review task written after a turn)
import { getAgentReviewLogs } from './config.js';
import { executeWorkers } from './workers.js';
import { activeChatId, aiBusy } from './state.js';
import { claimJob } from './job.js';
import { redactSecrets, storedSecretValues } from './convo-log.js';
import { isTaskFile, dedupeTasksByTitle, taskRootOf } from './task-status.js';

export async function runPostTurnAgents(): Promise<void> {
    if (getAgentReviewLogs()) {
        try { await _saveLogAndCreateReviewTask(); } catch (e: any) { console.warn('[post-turn] log review:', e.message); }
    }
}


const LEDGER_HEADER = '| ID  | Status       | Priority | Title |\n|-----|--------------|----------|-------|\n';

// One at a time: two chats ending together listed the same task ids and wrote one file over the other (R117-2).
let _reviewChain: Promise<unknown> = Promise.resolve();
function _saveLogAndCreateReviewTask(): Promise<void> {
    const run = _reviewChain.then(_saveLogAndCreateReviewTaskNow);
    _reviewChain = run.catch(() => {});
    return run;
}
async function _saveLogAndCreateReviewTaskNow() {
    if (typeof conversationLog === 'undefined' || !conversationLog.length) return;

    const allTurns = conversationLog.filter((e: any) => e.chatId === activeChatId);
    if (!allTurns.length) return;
    // Only log the last run — if the conversation was rewound/rerun, earlier attempts
    // have their own Step 0 start; find the last one and discard everything before it.
    const lastRun0 = allTurns.reduceRight((idx: any, t: any, i: any) => idx === -1 && (t.step === 0 || t.round === 0) ? i : idx, -1);
    const turns = (lastRun0 > 0 ? allTurns.slice(lastRun0) : allTurns)
        .filter((t: any) => t.type !== 'validation');
    if (!turns.some((t: any) => (t.response?.length ?? 0) >= 80)) return;

    const now      = new Date();
    const iso      = now.toISOString();
    const ts       = iso.slice(0, 19).replace(/[T:]/g, '-');
    const chatName = (turns[0].chatName || 'chat').replace(/[^a-z0-9]+/gi, '-').slice(0, 40).toLowerCase();
    const logPath  = `logs/${ts}-${chatName}.md`;

    const lines = [
        `# Session Log — ${iso.slice(0, 16).replace('T', ' ')}`,
        `Chat: ${turns[0].chatName || activeChatId}`,
        '',
    ];
    for (const t of turns) {
        lines.push(`## Step ${t.step ?? '?'} — ${t.model ?? '?'} (${t.provider ?? '?'})`);
        if (t.promptTokens) lines.push(`Tokens: ${t.promptTokens} in / ${t.responseTokens ?? '?'} out`);
        if (t.loopDetected) lines.push('⚠ Loop detected');
        if (t.toolCalls?.length) {
            lines.push('**Tool calls:**');
            for (const tc of t.toolCalls) {
                // Redacted before the cut: a stored secret that straddles the cut no longer matches whole and its first half was written out (R119-1).
                const args = redactSecrets(typeof tc.args === 'string' ? tc.args : JSON.stringify(tc.args || {}), storedSecretValues()).slice(0, 2000);
                lines.push(`- ${tc.name}(${args})`);
            }
        }
        if (t.response) lines.push('', '**Response:**', redactSecrets(t.response, storedSecretValues()).slice(0, 800));
        lines.push('');
    }

    // The canonical task store (tasks.ts, qa.ts, rebuildLedger). A bare `tasks/` once made a second ledger and
    // an id scan that never saw the real tasks, so the review task was always 001.
    const tasksDir = 'fg-tasks';
    let nextId = '001';
    const [logResult, filesResult] = await Promise.allSettled([
        // The log is read back by an agent and often lives in a git repository: keys pasted into the chat or
        // echoed by a tool must not be persisted verbatim (review 2026-10-14, opencode M1).
        agentWriteFile(logPath, redactSecrets(lines.join('\n'), storedSecretValues())),
        agentListFiles(),
    ]);
    // A task that sends the review agent to a log that is not there fails its first step.
    if (logResult.status !== 'fulfilled') { console.warn('[post-turn] review task not created: the session log could not be written'); return; }
    // Without the listing there is no way to know which ids are taken: 001 may be a task that exists, and writing it replaces it (night exploration D038).
    if (filesResult.status !== 'fulfilled') { console.warn('[post-turn] review task not created: the task files could not be listed'); return; }
    {
        const ids = (filesResult.value || [])
            .map((f: any) => (f.name || f).match(/^fg-tasks\/(\d+)-/))
            .filter(Boolean)
            .map((m: any) => parseInt(m[1], 10));
        if (ids.length) nextId = String(Math.max(...ids) + 1).padStart(3, '0');
    }

    const today    = iso.slice(0, 10);
    // The title names the log by its time, not only its date: two logs of one day got two tasks with one title, and the board and Autopilot show the first of those only (tasks.ts dedupeTasksByTitle).
    const when     = `${today} ${iso.slice(11, 19)}`;
    const slug     = `review-session-log-${ts}`;
    const taskPath = `${tasksDir}/${nextId}-${slug}.md`;
    const taskContent = [
        '---',
        `id: ${nextId}`,
        `title: Review session log ${when} for AI inefficiencies`,
        'status: open',
        'priority: Low',
        `created: ${today}`,
        `updated: ${today}`,
        '---',
        '',
        `# Review session log ${when} for AI inefficiencies`,
        '',
        `Read \`${logPath}\` and go through the steps the AI took.`,
        'Look for: stuck loops, redundant file reads, missed parallelism, wrong tools, unnecessary model fallbacks.',
        '',
        '## Your job',
        '1. Identify any inefficiencies or mistakes in the AI steps.',
        '2. For each issue, check whether it is still present in the **current source code** (read the relevant files).',
        '3. If it is still present: fix it directly in the code. Do NOT create a separate task for it.',
        '4. If it is not present (already fixed or no longer relevant): note it and move on.',
        '5. Do NOT redo or revert any changes that were already made as part of the reviewed session.',
        '6. Summarise findings and fixes in the task log, then mark this task done.',
        '',
        '## Acceptance Criteria',
        '- [ ] Log file read and steps reviewed',
        '- [ ] Each identified issue checked against current code',
        '- [ ] Relevant issues fixed in-place in the code (not deferred to new tasks)',
        '- [ ] Summary written to task log',
        '',
        '## Anti-cycle rules (mandatory)',
        '- Do NOT create a task to review this log or any other log.',
        '- Do NOT write to `logs/`.',
        '- Do NOT save message history.',
        '- Do NOT redo changes that were made during the reviewed session.',
        '',
        `## Log file`,
        `\`${logPath}\``,
    ].join('\n');

    const ledgerPath = `${tasksDir}/ledger.md`;
    let taskWrite: PromiseSettledResult<unknown>;
    try { await agentWriteFile(taskPath, taskContent); taskWrite = { status: 'fulfilled', value: undefined }; } catch (e) { taskWrite = { status: 'rejected', reason: e }; }
    // A task that was not written gets no ledger row (D033); a ledger that exists but could not be read is not replaced by a header and one row (D029):
    // the task stays, and the next ledger rebuild lists it.
    if (taskWrite.status !== 'fulfilled') { console.warn('[post-turn] review task not written, ledger left alone:', (taskWrite.reason as any)?.message ?? taskWrite.reason); refreshTasks?.(); return; }
    const _missing = (e: any) => /ENOENT|not found|no such file|does not exist/i.test(String(e?.message ?? e));
    // The row goes in through the same per-root chain as a rebuild: a read here and a write there that interleave with a rebuild lose or double the row.
    const append = async () => {
        let existing = '';
        try { existing = await agentReadFile(ledgerPath); }
        catch (e) { if (!_missing(e)) { console.warn('[post-turn] ledger not updated: it could not be read:', (e as any)?.message ?? e); return; } }
        const ledger = existing.trim() ? existing : LEDGER_HEADER;
        const newRow  = `| ${nextId} | open        | Low      | Review session log ${when} for AI inefficiencies |`;
        // The active table ends where `## Archive` starts (as in qa.ts): a row appended after the archive is not an active task.
        const arch = ledger.indexOf('\n## Archive');
        await agentWriteFile(ledgerPath, arch >= 0 ? ledger.slice(0, arch).trimEnd() + '\n' + newRow + '\n' + ledger.slice(arch) : ledger.trimEnd() + '\n' + newRow + '\n');
    };
    const run = (_ledgerRebuilds[''] ?? Promise.resolve()).then(append);
    _ledgerRebuilds[''] = run.catch(() => {});
    try { await run; } catch {}

    refreshTasks?.();
}


// `root`: the ledger of one root, from that root's task files only (`local/` for an attached Local Folder): a workspace ledger with the folder's tasks in it, and a stale folder ledger, was the result of one table for both (review of de28506).
export function rebuildLedger(root: '' | 'local/' = ''): Promise<void> {
    // One rebuild at a time per root: two that interleave (read, a status change, the second rebuild's write, then the first one's write) let the older table overwrite the newer (codex A07).
    const run = (_ledgerRebuilds[root] ?? Promise.resolve()).then(() => _rebuildLedgerNow(root));
    _ledgerRebuilds[root] = run.catch(() => {});   // a failed rebuild does not stop the next
    return run;
}
const _ledgerRebuilds: Record<string, Promise<void>> = {};
async function _rebuildLedgerNow(root: '' | 'local/'): Promise<void> {
    const LEDGER = `${root}fg-tasks/ledger.md`;
    const isMissing = (e: any) => /not found|ENOENT|no such file|does not exist/i.test(String(e?.message ?? e));
    let files: Array<{ name: string; size?: number; lastModified?: number; isLocal?: boolean }>;
    try { files = await agentListFiles(); } catch { return; }

    // The task files are the board's: the folders task-status.ts names, any .md file there that is a task (a title or id, or a numbered name), de-duplicated by title
    // as the board does (codex R117). The older numbered-file regex left out local/fg-tasks/ and unnumbered tasks and included the retired tasks/ folders.
    const taskPaths = (files || [])
        .map(f => (typeof f === 'string' ? f : f.name) || '')
        .filter(n => isTaskFile(n) && taskRootOf(n) === root)
        .sort();

    if (!taskPaths.length) {
        // Last task deleted: clear the stale rows, but never create a ledger for a project that has none.
        let existing: string;
        try { existing = await agentReadFile(LEDGER); } catch { return; }
        if (typeof existing !== 'string') return;
        const archiveIdx = existing.indexOf('\n## Archive');
        await agentWriteFile(LEDGER, LEDGER_HEADER + (archiveIdx >= 0 ? existing.slice(archiveIdx) : ''));
        return;
    }

    // A read that failed is not a file that is gone: the table is rebuilt only from a complete read (one retry each), or not at all (codex R111).
    let incomplete = false;
    const tasks: Array<{ path: string; fm: any }> = [];
    await Promise.all(taskPaths.map(async path => {
        let content: any;
        try { content = await agentReadFile(path).catch(() => agentReadFile(path)); } catch { incomplete = true; return; }
        if (typeof content !== 'string') { incomplete = true; return; }
        const fm = parseFrontmatter(content);
        if (!fm.id && !fm.title && !/\/\d{2,}-/.test(path)) return;   // not a task file
        tasks.push({ path, fm });
    }));
    if (incomplete) { console.warn('[ledger] not rebuilt: a task file could not be read; the ledger is left as it is'); return; }

    const rows = dedupeTasksByTitle(tasks.sort((a, b) => a.path.localeCompare(b.path))).map(({ path, fm }) => {
        const id       = String(fm.id || path.match(/(\d+)/)?.[1] || '?').padStart(3, '0');
        const status   = (fm.status   || 'open').slice(0, 12).padEnd(12);
        const priority = (fm.priority || '—').slice(0, 8).padEnd(8);
        const title    = (fm.title    || path.split('/').pop()!.replace(/^\d+-/, '').replace(/\.md$/, '')).replace(/\s+/g, ' ').slice(0, 80).replace(/\|/g, '\\|');   // a `|` in a title ended its table cell (exploration AG004, I027)
        return `| ${id} | ${status} | ${priority} | ${title} |`;
    });
    if (!rows.length) return;

    const table = LEDGER_HEADER + rows.join('\n') + '\n';

    // The archive is kept from the ledger as it is: when that cannot be read (and it exists), the rebuild stops instead of dropping the archive.
    let archivePart = '';
    try {
        const existing = await agentReadFile(LEDGER);
        const archiveIdx = existing.indexOf('\n## Archive');
        if (archiveIdx >= 0) archivePart = existing.slice(archiveIdx);
    } catch (e) {
        if (!isMissing(e)) { console.warn('[ledger] not rebuilt: the existing ledger could not be read, so its archive would be lost'); return; }
    }
    await agentWriteFile(LEDGER, table + archivePart);
    console.log('[ledger] rebuilt from', rows.length, 'task files');
}

export async function repairLedgerIfBroken(): Promise<void> {
    if (!getAgentLedger?.()) return;
    await rebuildLedger().catch(() => {});
    await rebuildLedger('local/').catch(() => {});
}

// ── Auto-init: write AGENTS.md when a local folder is opened with no project context ──

export async function maybeRunInitAgent(): Promise<void> {
    if (aiBusy()) return;

    let files: Array<{ name: string; size?: number; lastModified?: number; isLocal?: boolean }>;
    try { files = await agentListFiles(); } catch { return; }

    const hasContext = (files || []).some(f =>
        /^(?:local\/)?(?:AGENTS|CLAUDE|PROJECT|OPENCODE)\.md$/i.test((typeof f === 'string' ? f : f.name) || '')
    );
    if (hasContext) return;

    const today = new Date().toISOString().slice(0, 10);
    const task =
`Scan this workspace and write AGENTS.md — a concise project context file.

Steps (run in order):
1. Call list_files and repo_map in parallel.
2. In one parallel batch, read whichever of these exist (skip missing):
   package.json, pyproject.toml, setup.py, Cargo.toml, go.mod, composer.json,
   Makefile, README.md, tsconfig.json, docker-compose.yml
3. Write AGENTS.md using write_file. Target 30–60 lines. Use this structure:

# Project: [name from config or folder name]
*Generated: ${today}*

## Overview
[1–3 sentences: what this project is]

## Stack
- [language/runtime + key framework, one per line]

## Structure
\`\`\`
[top-level directories and purpose — 5–10 entries]
\`\`\`

## Commands
\`\`\`bash
# Install
[command or "not found"]
# Run / dev
[command or "not found"]
# Test
[command or "not found"]
# Lint / type-check
[command or "not found"]
\`\`\`

## Conventions
- [key conventions found in config/readme — skip obvious ones]

Omit sections where no information was found. Do not invent commands.`;

    // Re-check after the awaits above; the worker runs outside any chat turn, so mark it as
    // the AI job or a chat turn could start and write the workspace alongside it.
    const release = claimJob('init');
    if (!release) return;
    try {
        await executeWorkers({ agents: [{ id: 'init', task, role: 'coder' }] });
        loadAgentsContext?.();
    } catch (e: any) {
        console.warn('[init] background init failed:', e.message);
    } finally {
        release();
    }
}

// Window bridge for classic scripts.
Object.assign(window, { runPostTurnAgents, rebuildLedger, repairLedgerIfBroken, maybeRunInitAgent });
