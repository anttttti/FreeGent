// qa.js — FreeGent: task lifecycle gates and Kanban transition processing
// Depends on: config.js, tools.js, workers.js, tasks.js


import { rebuildLedger } from './post-turn.js';
import { getQaAcceptanceReview, getQaTestRunner, getQaPageCheck, getQaRegressionGuard, getQaEnabled, getQaReworkLimit } from './config.js';
import { canonTaskStatus, TASK_DIRS, isScratchTask, taskIdOf, taskRootOf, dependencyTasks } from './task-status.js';
import { isScratchPath, rootPageOf, _fpHash } from './detectors.js';
import { buildFrontmatter, splitFrontmatter, setFrontmatterFields } from './frontmatter.js';
import { validateOutput, judgeDecision } from './step-validator.js';
import { runtime } from './runtime.js';
import { isCredentialPath } from './secret-egress.js';
import { workspaceEpoch } from './exec-limits.js';
import { activeAbortController } from './state.js';
import { noteToolStage, toolCrashCount, toolCallRunning, beginToolCall, endToolCall } from './page-check-guard.js';

const QA_DEFAULT_GATES = {
    'todo->in-progress':      ['dependency-check', 'task-enrichment'],
    'open->in-progress':      ['dependency-check', 'task-enrichment'],
    'in-progress->in-review': ['completeness-check'],
    'in-review->done':        ['acceptance-review', 'test-runner', 'page-check', 'regression-guard', 'kept-features', 'kept-data'],
    // Direct in-progress→done (model skipped in-review): run the full review suite
    'in-progress->done':      ['completeness-check', 'acceptance-review', 'test-runner', 'page-check', 'regression-guard', 'kept-features', 'kept-data'],
};

// The body of the first "## <name>" section (any of `names`, case-insensitive), up to the next
// "# " or "## " heading or the end of the file. null when there is no such section. Shared by every
// gate so they agree on what a section holds; handles blank lines, CRLF and a missing final newline.
function _mdSection(content: string, ...names: string[]): string | null {
    const lines = content.replace(/\r\n?/g, '\n').split('\n');
    const want = names.map(n => n.toLowerCase());
    const start = lines.findIndex(l => {
        const m = /^##\s+(.+?)\s*$/.exec(l);
        return !!m && want.includes(m[1].toLowerCase());
    });
    if (start < 0) return null;
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) if (/^#{1,2}\s/.test(lines[i])) { end = i; break; }
    return lines.slice(start + 1, end).join('\n');
}

// Run `cmd`, show only the last `n` lines of its output, and keep the command's own exit status:
// a plain `cmd | tail` reports tail's status, so a failing test run or build looked like a pass.
const _tailKeepStatus = (cmd: string, n: number) =>
    `fg_qa_out=$(${cmd} 2>&1); fg_qa_rc=$?; printf '%s\\n' "$fg_qa_out" | tail -n ${n}; exit $fg_qa_rc`;

async function loadWorkflow(root: '' | 'local/' = ''): Promise<{ gates: any; config: any; unreadable?: string }> {   // the task's own root: a Local Folder task follows the folder's WORKFLOW.md (review of 90df709)
    try {
        return parseWorkflowMd(await agentReadFile(`${root}WORKFLOW.md`));
    } catch (e: any) {
        // No WORKFLOW.md is the defaults; a file that is there and could not be read is not (codex R374): the caller must not decide on the defaults then.
        if (_isMissingFile(e)) return { gates: QA_DEFAULT_GATES, config: {} };
        return { gates: QA_DEFAULT_GATES, config: {}, unreadable: String((e as any)?.message ?? e) };
    }
}

function parseWorkflowMd(text: any) {
    const gates: Record<string, any> = {};
    const config: Record<string, any> = {};
    let section: string | null = null;
    for (const line of text.split('\n')) {
        const secM = line.match(/^##\s+Gates:\s*(.+?)\s*$/i);
        if (secM) { section = secM[1].trim().toLowerCase().replace(/\s*(?:→|->|=>|>)\s*/g, '->'); continue; }
        if (/^##\s+Config/i.test(line)) { section = 'config'; continue; }
        if (/^#{1,6}\s/.test(line)) { section = null; continue; }   // any other heading ends the section: a bullet under `## Notes` is not a gate (review of de28506)
        if (section === 'config') {
            const m = line.match(/^([\w-]+):\s*(.+)$/);
            if (m) config[m[1]] = m[2].trim();
        } else if (section) {
            const m = line.match(/^-\s+(\S+)/);
            if (m) { if (!gates[section]) gates[section] = []; gates[section].push(m[1]); }
        }
    }
    for (const [k, v] of Object.entries(QA_DEFAULT_GATES)) {
        if (!gates[k]) gates[k] = v;
    }
    return { gates, config };
}


const _isMissingFile = (e: any): boolean => /not found|ENOENT|no such file|does not exist/i.test(String(e?.message ?? e));
async function setTaskStatus(taskPath: any, newStatus: any) {
    _dropStaleQaCaches();
    try {
        let content: string;
        try {
            content = await agentReadFile(taskPath);
        } catch (e: any) {
            // Only a file that is not there is created. One that exists and could not be read must not be replaced by a stub: the write below would
            // destroy the task (codex R126).
            if (!_isMissingFile(e)) throw new Error(`could not read the task first (${(e as any)?.message ?? e}); nothing was changed`);
            // File doesn't exist yet — synthesise a minimal stub in memory.
            // The final agentWriteFile below will create it with the correct status.
            const title = taskPath.replace(/^.*\/\d+-/, '').replace(/\.md$/, '').replace(/-/g, ' ');
            const date  = new Date().toISOString().slice(0, 10);
            content = `${buildFrontmatter({ status: 'todo', title, created: date })}\n# ${title}\n`;
        }
        // Edit the frontmatter block only. Detecting "no status line" by comparing the text before
        // and after the replace is wrong when the status is already `newStatus` (the replace
        // changes nothing): that inserted another `status:` line on every same-status write —
        // the runner re-marks an in-progress task in-progress on each retry/resume.
        const hadStatus = !!splitFrontmatter(content)?.lines.some(l => /^status:/.test(l));
        content = setFrontmatterFields(content, { status: newStatus }, { missing: 'top' });
        if (!hadStatus) console.warn(`[QA] setTaskStatus: inserted missing status field into "${taskPath}"`);
        const date = new Date().toISOString().slice(0, 10);
        const logLine = `\n### ${date} — status: ${newStatus}\n`;
        if (!content.includes(logLine.trim())) {
            content = content.trimEnd() + logLine;
        }
        await agentWriteFile(taskPath, content, null, _taskWriteOpts(taskPath));
    } catch (e: any) {
        // Do not swallow (audit §4.3). Every caller treats a normal return as success:
        // transitionTask reports { transitioned: true }, update_task_status reports
        // { ok: true }, and the autopilot/agent-loop episodes advance. A silent failure
        // here therefore becomes a fabricated success — and, because the status never
        // changes on disk, the task loops re-select the same task forever. Throwing stops
        // the loop instead, which is the correct outcome for an unwritable workspace.
        console.error(`[QA] setTaskStatus failed for "${taskPath}":`, e);
        throw new Error(`setTaskStatus: could not write "${taskPath}": ${e.message}`);
    }
    // Only reached when the task file was written — never advance the ledger past the
    // task's real state.
    await _updateLedgerRow(taskPath, newStatus);
}

async function _updateLedgerRow(taskPath: any, newStatus: any) {
    // The same id rule as rebuildLedger (front-matter id first, then the file name's number): a task named 005-x.md with `id: 120` has row 120 (codex R375).
    let fm: any = {};
    try { fm = parseFrontmatter(await agentReadFile(taskPath)); } catch {}
    const id = taskIdOf({ path: taskPath, fm });
    if (!id) return;
    // As a pattern: a numeric id matches its row with or without zero padding (`7` is row `007`), any other id literally (an imported `1.5` must not match `115`) (review of de28506).
    const idPat = /^\d+$/.test(String(id)) ? `0*${parseInt(String(id), 10)}` : String(id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    // The ledger of the task's own root: a local/ task and an IndexedDB task can share a number (codex R384).
    const ledgerCandidates = TASK_DIRS.filter(d => d.startsWith('local/') === taskPath.startsWith('local/')).map(d => `${d}ledger.md`);
    for (const ledgerPath of ledgerCandidates) {
        let ledger: string;
        try { ledger = await agentReadFile(ledgerPath); } catch { continue; }
        // Only update rows in the main table — stop at ## Archive
        const archiveSplit = ledger.indexOf('\n## Archive');
        const mainPart    = archiveSplit >= 0 ? ledger.slice(0, archiveSplit) : ledger;
        const archivePart = archiveSplit >= 0 ? ledger.slice(archiveSplit)    : '';
        const rowRe = new RegExp(`^(\\|\\s*${idPat}\\s*\\|\\s*)\\S[^|]*(\\|)`, 'm');
        // A row that already carries this status is done: the status is written once by the lifecycle
        // engine and again by update_task_status, and the second call used to read as "no row".
        const row = rowRe.exec(mainPart);
        if (row) {
            const current = new RegExp(`^\\|\\s*${idPat}\\s*\\|([^|]*)\\|`, 'm').exec(mainPart)?.[1]?.trim();   // not `\\s*([^|]*?)\\s*\\|`: on a row with a long run of spaces and no closing bar that took seconds (R39b)
            if (current === newStatus) return;
            const updated = mainPart.replace(rowRe, (_, pre, post) => `${pre}${newStatus.padEnd(12)}${post}`);
            if (updated !== mainPart) await agentWriteFile(ledgerPath, updated + archivePart);
            return;
        }
        console.warn(`[QA] _updateLedgerRow: no row found for ID ${id} in "${ledgerPath}"`);
    }
    // No ledger had a row for this task: it was created without one (a file written outside the
    // board's add-task path, or a ledger that predates it). The task file already holds the new
    // status, so rebuilding the ledger from the files gives the row, and every other row, correctly.
    if (typeof rebuildLedger === 'function') {
        try { await rebuildLedger(taskRootOf(taskPath)); } catch (e: any) { console.warn('[QA] ledger rebuild failed:', e); }
    }
}

function _setFrontmatterField(content: any, key: any, value: any) {
    // Only a document that already has front matter is changed (the old regex also rewrote a matching line in the body).
    return splitFrontmatter(content) ? setFrontmatterFields(content, { [key]: value }) : content;
}

// A write for a task goes to the project the task's gates started in: after the workspace was replaced meanwhile it is refused instead of landing in the new project (W4).
const _taskGateEpoch = new Map<string, number>();   // the project each task's gates started in (set when a transition begins; the snapshot epoch below only exists after in-progress)
const _taskWriteOpts = (taskPath: string) => { const e = _taskGateEpoch.get(taskPath) ?? _taskStartDataEpoch.get(taskPath); return e === undefined ? undefined : { epoch: e }; };

async function appendGateNote(taskPath: any, text: any) {
    try {
        const content = await agentReadFile(taskPath);
        if (content.includes(text.trim())) {
            return;
        }
        await agentWriteFile(taskPath, content.trimEnd() + '\n\n' + text + '\n', null, _taskWriteOpts(taskPath));
    } catch (e: any) { console.warn('[qa] a write or delete failed (line 172):', e?.message ?? e); }
}

async function writeBackgroundReport(message: any) {
    try {
        await agentWriteFile('memory/bg-report.md',
            `[QA] ${new Date().toISOString()}\n${message}\n`);
    } catch (e: any) { console.warn('[qa] a write or delete failed (line 182):', e?.message ?? e); }
}

// Gates are listed by what they established: `name ✓` passed, `name ?` could not decide, `name –` skipped.
async function appendMemoryLog(taskPath: any, fromStatus: any, toStatus: any, gates: string[], unknown: string[] = [], skipped: string[] = []) {
    const name  = taskPath.split('/').pop().replace('.md', '');
    const parts = [...gates.map(g => `${g} ✓`), ...unknown.map(g => `${g} ?`), ...skipped.map(g => `${g} –`)];
    const gList = parts.length ? ` [${parts.join(', ')}]` : '';
    const line  = `${new Date().toISOString().slice(0, 16)}Z  ${name}  ${fromStatus} → ${toStatus}${gList}\n`;
    try {
        let log: string = '';
        try { log = await agentReadFile('memory/log.md'); } catch {}
        await agentWriteFile('memory/log.md', log + line);
    } catch (e: any) { console.warn('[qa] a write or delete failed (line 194):', e?.message ?? e); }
}


async function gate_dependency_check(taskPath: any, content: any) {
    const fm      = parseFrontmatter(content);
    const depends = fm.depends ? String(fm.depends).split(/[\s,]+/).filter(Boolean) : [];
    if (!depends.length) return { blocks: false };

    // A listing that dropped an unreadable file would let its task count as missing or done: refuse instead of guessing (day exploration D015).
    let allTasks: any[];
    try { allTasks = await loadTaskFiles({ strict: true, all: true }); }
    catch (e: any) { return { blocks: true, reason: `Cannot check the dependencies (${depends.map(d => '#' + d).join(', ')}): ${e?.message ?? e}. Try the status change again.` }; }
    // Two files can share an id (imported or agent-written): the dependency is met only when every one of them is done, whatever order they load in (codex R373).
    // `depends: 5` names the task `id: 005`, in this task's own root first (dependencyTasks, shared with the runner's selector: review of 0e6582a, codex A06).
    const blocking = [];

    for (const dep of depends) {
        const found: any[] = dependencyTasks(dep, { path: taskPath }, allTasks);
        if (!found.length) { blocking.push(`#${dep} (not found)`); continue; }
        for (const dt of found) {
            const s = canonTaskStatus(dt.fm.status);
            if (s !== 'done')
                blocking.push(`#${dep} (${s}): ${dt.fm.title || dep}`);
        }
    }

    if (blocking.length)
        return { blocks: true, reason: `Blocked: waiting on ${blocking.join(', ')}` };
    return { blocks: false };
}


// The task's own text: a checkbox line inside a fenced example or an HTML comment is quoted input, not an unfinished step (explorations W002).
const _withoutQuotedBlocks = (md: string): string => md.replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^[ ]{0,3}(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^[ ]{0,3}\1[`~]*[ \t]*$|(?![\s\S]))/gm, '');
async function gate_completeness_check(taskPath: any, content: any) {
    const unchecked = [...(_withoutQuotedBlocks(content)).matchAll(/^[-*+]\s+\[ \][ \t]*(.*)$/gm)];
    if (unchecked.length) {
        // Name them: the bare count was answered by trying `done` again (uploaded chat logs of
        // 2026-10-08: five tries in a row with 3 boxes never ticked).
        const items = unchecked.slice(0, 3).map(m => `"${m[1].trim().slice(0, 70)}"`).join(', ');
        return { blocks: true, reason: `Plan incomplete: ${unchecked.length} unchecked step${unchecked.length > 1 ? 's' : ''} in ${taskPath}: ${items}${unchecked.length > 3 ? ', …' : ''}. Mark each one that is done as "- [x]" in the task file, e.g. replace_in_file ${JSON.stringify({ path: taskPath, old_string: unchecked[0][0].replace(/\s+$/, ''), new_string: unchecked[0][0].replace(/\s+$/, '').replace('[ ]', '[x]') })}, then set the status again.` };
    }

    const fileSec = _mdSection(content, 'Files');
    if (fileSec) {
        const paths = [...fileSec.matchAll(/`([^`]+\.[a-z]{1,5})`/g)].map(m => m[1]).slice(0, 8);
        for (const fp of paths) {
            try {
                const fc   = await agentReadFile(fp);
                const hits = [...fc.matchAll(/\b(TODO|FIXME|STUB|NOT IMPLEMENTED)\b/g)];
                if (hits.length)
                    return { blocks: true, reason: `${hits.length} TODO/FIXME in ${fp}` };
            } catch {}
        }
    }
    return { blocks: false };
}


async function gate_scope_check(taskPath: any, content: any) {
    const sections = [...content.matchAll(/^###\s+/gm)];
    if (sections.length > 7)
        return { blocks: false, detail: `Scope note: ${sections.length} sub-sections — consider splitting` };
    return { blocks: false };
}


// QA gate input sizes. Reviewers judging code they can only partly see give unreliable verdicts,
// so files go in nearly whole (4–5 files × 20K ≈ 25K tokens, within the ~80K working budget).
// Test/build output is already tail-limited by the command itself.
const _QA_TEXT_MAX   = 20_000;
const _QA_FILE_MAX   = 20_000;
const _QA_OUTPUT_MAX = 10_000;

// What the acceptance reviewer is shown. It used to get only the files named in the task's
// `## Files` section, or paths mentioned in the task text, at most five. Tasks written by the
// agent usually have no Files section, so the reviewer saw one or two files or none and answered
// "js/game.js is referenced and not provided" / "no code provided" for code that existed: in the
// uploaded chat logs of 2026-10-06 to 2026-10-08, 21 `done` attempts in four chats were blocked
// that way, each costing the agent several steps (one chat ended at its step cap). Named files come
// first; then the project's source files, most recently changed first, until the size budget is used.
const _QA_REVIEW_TOTAL = 100_000;
// Per-file window for the reviewer: a 38k-character render.js was cut at 20k, so the criteria about
// its drawing code could not be verified and the review failed on every attempt (chat #021).
const _QA_REVIEW_FILE_MAX = 50_000;
const _QA_REVIEW_FILES = 12;
const _QA_SOURCE_RE = /\.(?:js|mjs|cjs|jsx|ts|tsx|css|html?|py|rb|go|rs|java|c|cc|cpp|h|hpp|sh|glsl|vert|frag)$/i;
const _QA_NOT_SOURCE_RE = /^(?:fg-tasks|memory|node_modules|dist|build|\.git)\/|(?:^|\/)(?:_t-|_probe)[^/]*$|\.min\.(?:js|css)$/;

// Paths of source files left out of the prompt are listed as a sample and a count: a repository of thousands of files
// would otherwise put every path in the prompt, far past the 100K the file bodies are held to.
const _QA_OMITTED_LISTED = 20;
const _QA_PATH_MAX = 200;

export async function gatherReviewCode(namedPaths: string[]): Promise<{ text: string; shown: string[]; omitted: string[]; omittedCount: number }> {
    let all: Array<{ name: string; lastModified?: number; isLocal?: boolean }> = [];
    try { all = (await agentListFiles()) || []; } catch {}
    // A project kept in the Local Folder (or an imported local/ snapshot) is listed with isLocal and a local/ prefix;
    // it is the project, so it is reviewed too. The noise filter looks at the path inside the folder.
    const inProject = (name: string) => name.replace(/^local\//, '');
    const recent = all
        .filter(f => f?.name && _QA_SOURCE_RE.test(f.name) && !_QA_NOT_SOURCE_RE.test(f.isLocal ? inProject(f.name) : f.name) && !isScratchPath(inProject(f.name)))
        .sort((a, b) => (b.lastModified ?? 0) - (a.lastModified ?? 0) || a.name.localeCompare(b.name))
        .map(f => f.name);
    // A credential file a task names is not sent to the reviewing model (codex R388): the same list the egress check uses.
    const order = [...new Set([...namedPaths, ...recent])].filter(p => !isCredentialPath(p));
    let text = '', total = 0;
    const shown: string[] = [], omitted: string[] = [];
    let omittedCount = 0;
    const recentSet = new Set(recent);
    for (const fp of order) {
        if (shown.length >= _QA_REVIEW_FILES || total >= _QA_REVIEW_TOTAL) {
            if (recentSet.has(fp)) { omittedCount++; if (omitted.length < _QA_OMITTED_LISTED) omitted.push(fp.slice(0, _QA_PATH_MAX)); }
            continue;
        }
        let body: string;
        try { body = await agentReadFile(fp); } catch { continue; }
        if (typeof body !== 'string') continue;
        const room = Math.min(_QA_REVIEW_FILE_MAX, Math.max(2_000, _QA_REVIEW_TOTAL - total));
        const cut = body.length > room;
        text += `\n### ${fp}\n\`\`\`\n${body.slice(0, room)}${cut ? `\n[… cut at ${room} of ${body.length} characters]` : ''}\n\`\`\`\n`;
        total += Math.min(body.length, room);
        shown.push(fp);
    }
    return { text, shown, omitted, omittedCount };
}

async function gate_task_enrichment(taskPath: any, content: any) {
    if (/^## Acceptance/m.test(content)) return { blocks: false };
    const fm   = parseFrontmatter(content);
    const body = content.replace(/^---[\s\S]*?---\n/, '').slice(0, _QA_TEXT_MAX);
    const prompt =
        `Given this task, write 4–7 concrete, verifiable acceptance criteria as a markdown list ` +
        `under the heading "## Acceptance Criteria". Output ONLY that section.\n\nTask: ${fm.title || taskPath}\n\n${body}`;
    try {
        const criteria = await callLLMComplete(prompt, { maxTokens: 1024, signal: _qaSignal });
        if (criteria?.trim()) await appendGateNote(taskPath, criteria.trim());
    } catch {}
    return { blocks: false };
}


async function gate_self_review(taskPath: any, content: any) {
    const fileSec  = _mdSection(content, 'Files');
    const filePaths = fileSec
        ? [...fileSec.matchAll(/`([^`]+\.[a-z]{1,5})`/g)].map(m => m[1]).slice(0, 4)
        : [];

    let fileContents: string = '';
    for (const fp of filePaths) {
        if (isCredentialPath(fp)) continue;   // a credential file named in ## Files is not sent to the model (review of de28506)
        try { fileContents += `\n### ${fp}\n\`\`\`\n${(await agentReadFile(fp)).slice(0, _QA_FILE_MAX)}\n\`\`\`\n`; }
        catch {}
    }

    // Without the changed files the model only has the title to go on and invents what changed
    // (chat logs of 2026-10-12: a "LavaExplosionManager" and a "5-min stress test" that do not exist).
    if (!fileContents) return { blocks: false, outcome: 'skipped', detail: 'No changed files named — self-review skipped' };

    const fm = parseFrontmatter(content);
    const prompt =
        `Write a 4–6 bullet self-review for this completed task: what changed, why, and which ` +
        `acceptance criteria appear met. No preamble — bullets only.\n\nTask: ${fm.title || taskPath}` +
        (fileContents ? `\n\nChanged files:${fileContents}` : '');
    try {
        const summary = await callLLMComplete(prompt, { maxTokens: 1024, signal: _qaSignal });
        if (summary?.trim()) {
            const ts = new Date().toISOString().slice(0, 16) + 'Z';
            await appendGateNote(taskPath, `## Self-Review: ${ts}\n${summary.trim()}`);
        }
    } catch {}
    return { blocks: false };
}


// One check through the shared three-band validator (step-validator.ts). `text` is the code the
// reviewer was shown; YES means "at least one criterion is clearly not met" and carries the failing
// criteria in a `payload:` line. A short YES/NO answer replaces the old per-criterion essay that
// ran past maxTokens before reaching its VERDICT line (task 043, chat logs of 2026-10-12), and a
// reviewer that is down or cannot decide no longer blocks the task.
const _ACCEPTANCE_CHECKS = [{
    name: 'acceptance_not_met',
    max: Infinity,
    extract: () => '',   // the default extractor would pull a "command" out of the code under review
    llmPrompt: (_code: string, ctx: any) =>
        `Check whether each acceptance criterion is met by the code below.\n\n` +
        (ctx.desc ? `Task description (it says what the criteria mean; for example that #error is an element id, not text):\n${ctx.desc}\n\n` : '') +
        (ctx.answers.length ? `The user answered the agent's questions while it worked on this task; those answers are not in the code, so a value that matches them is the value the user gave:\n${ctx.answers.map((a: any) => `- Q: ${a.question}\n  A: ${a.answer}`).join('\n')}\n\n` : '') +
        `Criteria:\n${ctx.criteria}\n\n` +
        (ctx.omitted.length ? `Source files that exist in the project but are not shown: ${ctx.omitted.join(', ')}${ctx.omittedCount > ctx.omitted.length ? ` (and ${ctx.omittedCount - ctx.omitted.length} more)` : ''}. Do not treat a file as missing because it is not shown.\n` : '') +
        (ctx.missing.length ? `Names from the criteria that appear in none of the code shown: ${ctx.missing.join(', ')}.\n` : '') +
        `A behaviour that happens at run time, such as input handling or what is saved, is judged from the code that produces it. ` +
        `This check is what marks the task done: do not hold it against the task that its own status or its ledger row still reads open or in-progress. ` +
        `Answer YES only when at least one criterion is clearly NOT met or is contradicted by the code. ` +
        `Answer NO when every criterion is met or the code needed to decide is not shown.\n` +
        `Reply with the first line YES or NO. When YES, add a second line "payload: " followed by the unmet criteria, each with a short reason, separated by "; ".`,
}];

async function gate_acceptance_review(taskPath: any, content: any) {
    if (!getQaAcceptanceReview()) return { blocks: false, outcome: 'skipped', detail: 'Acceptance review is turned off' };

    const acceptM = _mdSection(content, 'Acceptance', 'Acceptance Criteria');
    if (acceptM === null || !acceptM.trim()) return { blocks: false, outcome: 'skipped', detail: 'No acceptance criteria — skipping review' };

    const criteria = acceptM.trim();
    // The task's own words, before its first section: terse criteria ("invalid input shows #error") mean what the description says. Judged without it, a working
    // form was refused four times as showing text "instead of #error" (kanbanflow set 2, multipage).
    const answers = typeof (globalThis as any).getRunnerUserAnswers === 'function' ? (globalThis as any).getRunnerUserAnswers(String(parseFrontmatter(content).title || '')).slice(-4) : [];
    const descOf = (text: string) => text.replace(/^---[\s\S]*?\n---[ \t]*\n?/, '').split(/^## /m)[0].replace(/^#[^\n]*\n/, '').trim().slice(0, 1200);
    const desc = descOf(content);
    const fileSec  = _mdSection(content, 'Files');
    let filePaths = fileSec
        ? [...fileSec.matchAll(/`([^`]+\.[a-z]{1,5})`/g)].map(m => m[1]).slice(0, 5)
        : [];
    // No readable `## Files` list: the reviewer would only see "(no files available)" and fail
    // every criterion ("no code provided to inspect"). Fall back to source paths named in the log.
    if (!filePaths.length) {
        const found = [...content.matchAll(/\b((?:[\w.-]+\/)*[\w.-]+\.(?:js|ts|mjs|css|html|json|py))\b/g)].map(m => m[1]);
        for (const f of found) if (!filePaths.includes(f) && !/^fg-tasks\//.test(f) && !isScratchPath(f) && filePaths.length < 5) filePaths.push(f);   // a reproduction the log mentions is the agent's, not the product (review of 0e6582a)
    }

    // The other task files a criterion names are evidence too: a planning task's work is those files. Without them the reviewer judged
    // "fg-tasks/003-x.md exists" from code that does not contain it (kanbanflow 2026-11-08: tasks blocked 9, 5 and 4 times in three runs).
    for (const m of criteria.matchAll(/\b(fg-tasks\/[\w.-]+\.md)\b/g)) if (!filePaths.includes(m[1])) filePaths.unshift(m[1]);
    filePaths = filePaths.slice(0, 5);
    // A criterion that names a file (`test_calc.mjs`) is not met by a workspace without it. The reviewer cannot see that: "the code needed to decide is not
    // shown" reads as met (kanbanflow 2026-11-08: "Add tests" was done with no test file, twice).
    // A criterion that removes, renames or forbids the file ("Remove `legacy.js`") needs the file gone, not present: the reviewer judges those (review of 20bf50b).
    const _GONE = /\b(?:remov\w*|delet\w*|drop\w*|rename\w*|no longer|without|must not exist|not exist|absent|gone|deprecat\w*|obsolete|replace\w*|migrat\w*)\b/i;
    const named = [...new Set(criteria.split('\n').filter(l => !_GONE.test(l)).flatMap(l => [...l.matchAll(/`([\w][\w./-]*\.(?:js|mjs|ts|py|html|css|json))`/g)].map(m => m[1])))].filter(n => !/^fg-tasks\//.test(n));
    if (named.length) {
        let have: string[] | null = null;
        try { have = ((await agentListFiles()) || []).map((f: any) => f?.name).filter(Boolean); } catch {}
        const absent = have ? named.filter(n => !have!.some(f => f === n || f.endsWith('/' + n))) : [];
        if (absent.length) {
            const why = `the criteria name ${absent.join(', ')}, which ${absent.length > 1 ? 'do' : 'does'} not exist in the project. Create ${absent.length > 1 ? 'them' : 'it'}, or correct the criteria`;
            await appendGateNote(taskPath, `## QA: Acceptance Review (${new Date().toISOString().slice(0, 16)}Z)\nNot met: ${why}`);
            return { blocks: true, reason: `Criteria not met: ${why}` };
        }
    }

    const { text: fileContents, shown, omitted, omittedCount } = await gatherReviewCode(filePaths);

    // Backticked names in the criteria that the code never mentions: a hint for the judge, not a
    // verdict, because a criterion may be about something that was removed.
    const missing = shown.length && !omittedCount
        ? [...new Set([...criteria.matchAll(/`([^`\n]{3,60})`/g)].map(m => m[1].trim()))].filter(n => !fileContents.includes(n)).slice(0, 10)
        : [];

    // Record what the reviewer said (or that it could not answer) for the task file and the reason.
    let reply = '', unavailable = false;
    const llm = async (p: string, o: any) => {
        // maxAttempts 3, not the default 12: a slow or rate-limited model kept the whole `done` call silent for minutes (a 281 s call, then the tab died);
        // a reviewer that does not answer is "unverified" and the task may still move.
        try { reply = await callLLMComplete(p, { ...o, allowPartial: true, maxAttempts: 3, signal: _qaSignal }); return reply; }   // a judge's first line is the answer; it is cut on purpose
        catch (e: any) { unavailable = true; throw e; }
    };
    const hit = await validateOutput(fileContents || '(no files available)', _ACCEPTANCE_CHECKS, {
        llm, maxTokens: 300, budget: Infinity, ctx: { criteria, desc, answers, omitted, omittedCount, missing },
    });

    // The answer is about the criteria, the code and the status the reviewer was shown. If any of them changed while it thought (the criteria edited, the
    // code replaced, the task blocked), the answer says nothing about the task as it is now and must not complete it or override the newer decision
    // (codex R35-001). It is not a verdict either way, so the transition is declined without counting as a failed review.
    if (!unavailable && reply.trim()) {
        const fresh = await agentReadFile(taskPath).catch(() => null);
        const criteriaNow = fresh == null ? null : (_mdSection(fresh, 'Acceptance', 'Acceptance Criteria') ?? '').trim();
        const statusNow   = fresh == null ? null : canonTaskStatus(parseFrontmatter(fresh).status);
        const codeNow     = (await gatherReviewCode(filePaths)).text;
        if (criteriaNow !== criteria || (fresh != null && descOf(fresh) !== desc) || statusNow !== canonTaskStatus(parseFrontmatter(content).status) || codeNow !== fileContents)
            return { blocks: false, outcome: 'stale', detail: 'The task or the code changed while the acceptance review was running, so its answer does not apply to what is there now. Run the transition again.' };
    }

    const ts = new Date().toISOString().slice(0, 16) + 'Z';
    if (hit) {
        const why = hit.payload || 'see the reviewer note in the task file';
        await appendGateNote(taskPath, `## QA: Acceptance Review (${ts})\nNot met: ${why}`);
        return { blocks: true, reason: `Criteria not met: ${why}` };
    }
    // A pass needs a readable NO. The validator returns null both for NO and for a reply it could not
    // read (a refusal, prose with no verdict): the second is "unknown", not "met" (uploads review
    // 2026-10-14, 4.2). Same decision rule as validateOutput: the last line that starts with YES or NO.
    const readable = judgeDecision(reply) === 'no';
    if (unavailable || !reply.trim()) {
        await appendGateNote(taskPath, `## QA: Acceptance Review (${ts})\nNot verified: the reviewer could not be reached or gave no answer. Check the criteria by hand.`);
        return { blocks: false, outcome: 'unknown', detail: 'Reviewer unavailable — acceptance not verified' };
    }
    if (!readable) {
        await appendGateNote(taskPath, `## QA: Acceptance Review (${ts})\nNot verified: the reviewer's answer was not YES or NO (${reply.trim().replace(/\s+/g, ' ').slice(0, 160)}). Check the criteria by hand.`);
        return { blocks: false, outcome: 'unknown', detail: 'Reviewer answer unreadable — acceptance not verified' };
    }
    await appendGateNote(taskPath, `## QA: Acceptance Review (${ts})\nNo criterion was judged unmet by the code shown.`);
    return { blocks: false };
}


// The project's own test files, by the conventions people use without a test framework: `test_x.mjs` / `test_x.py` run with
// node or python3, `x.test.js`, `x_test.py`, anything of those shapes under tests/. The gate used to look only for `X.test.js`
// next to files named in a `## Files` section, which tasks written by users do not have: in the Autopilot exploration of
// 2026-10-27 it was skipped in 144 of 144 done transitions, and tasks that broke a test written by an earlier task were done.
const _QA_TEST_FILE_RE = /(?:^|\/)(?:test_[^/]+\.(?:mjs|cjs|js|py)|[^/]+[._](?:test|spec)\.(?:mjs|cjs|js)|[^/]+_test\.py)$/;
// The gate used to run up to 12 test files in one shell call. In a project of a game with 16 heavy test files that took 60-85 s and the tab died: 3 of 3
// uploaded sessions (v1.0.92, v1.0.95), "task → done [gate test-runner] — running for 76.7 s when the app last responded", and the run behind it was gone.
// Now: the tests that mention what the task changed first, at most 6, three to a shell call, and no new call after 60 s.
// One test file gets 20 s: a longer one is a hang or a render loop the in-browser node cannot finish, and says nothing about the task.
const _QA_FILE_TIMEOUT_S = 20;
const _QA_TEST_RUN_MAX = 6, _QA_TEST_CHUNK = 3, _QA_TEST_BUDGET_MS = 60_000;
const _QA_TEST_TIMEOUT_MS = 90_000;
// Runs a test module the way pytest would without needing pytest: its test_* functions that take no arguments, then any
// unittest.TestCase in it, with the file's folder on sys.path. A file that runs its own tests under `__main__` runs as a script.
const _QA_PY_RUNNER = 'import sys,os,runpy,inspect,unittest\n' +
    'p=sys.argv[1]; sys.path.insert(0, os.path.dirname(os.path.abspath(p)))\n' +
    'g=runpy.run_path(p, run_name="fg_qa_tests")\n' +
    'for k,v in list(g.items()):\n' +
    '    if k.startswith("test") and inspect.isfunction(v) and not any(x.default is x.empty for x in inspect.signature(v).parameters.values()): v()\n' +
    'cases=[v for v in g.values() if isinstance(v,type) and issubclass(v,unittest.TestCase)]\n' +
    's=unittest.TestSuite([unittest.defaultTestLoader.loadTestsFromTestCase(c) for c in cases])\n' +
    'sys.exit(0 if not s.countTestCases() or unittest.TextTestRunner(verbosity=0).run(s).wasSuccessful() else 1)\n';
// A command the sandbox does not have (a test framework that is not installed) says nothing about the code under test.
const _QA_RUNNER_MISSING_RE = /command not found|: not found\b|Cannot find (?:module|package) '(?:node:test|vitest|jest|mocha|pytest)'|No module named '?pytest/i;
// Any other bare package a test imports (`jsdom`, `puppeteer`, …) is just as unavailable in the browser sandbox, which has no npm packages: the test cannot run there,
// and the task whose agent wrote it cannot make it pass (kanbanflow set 2, interact: dark-mode and viewport tasks blocked on `Cannot find module 'jsdom'`).
// A relative module (`./x.js`) missing is a real failure; with a native executor node_modules may exist, so a missing package is a failure there too.
const _QA_BARE_MODULE_RE = /Cannot find (?:module|package) '(?![./])(?![^']*\.(?:[cm]?[jt]sx?|json)')[^']+'/i;   // `'test/runner.js'` is a project file the shell could not find (the entry point of the test script), not a package (review of 0e6582a)
const _sandboxLacks = (text: string): boolean => _QA_RUNNER_MISSING_RE.test(text) || (!runtime.hasNativeExec && _QA_BARE_MODULE_RE.test(text));
// A batch report holds one "== file (exit N)" section per failing file: the batch cannot be run here only when every failing file is one the sandbox cannot run. One file that
// fails an assertion beside one that lacks `jsdom` is a failure (reviews of 0e6582a, ec38612).
const _sandboxLacksAll = (text: string): boolean => {
    const sections = text.split(/^(?=== .* \(exit \d+\))/m).filter(p => p.startsWith('== '));
    return sections.length > 1 ? sections.every(_sandboxLacks) : _sandboxLacks(text);
};

const _shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

export async function findProjectTests(named: string[] = [], root: '' | 'local/' = ''): Promise<string[]> {
    const found = new Set<string>();
    for (const fp of named) {
        const base = fp.replace(/\.[^.]+$/, '');
        const name = fp.split('/').pop()!.replace(/\.[^.]+$/, '');
        for (const c of [`${base}.test.js`, `${base}.spec.js`, `tests/${name}.test.js`, `__tests__/${name}.js`]) {
            const at = root && !c.startsWith(root) ? root + c : c;   // the task's own root: `src/app.js` of a folder task names the folder's tests (review of 90df709)
            try { await agentReadFile(at); found.add(at); break; } catch {}
        }
    }
    let all: Array<{ name: string }> = [];
    try { all = (await agentListFiles()) || []; } catch {}
    // The task's own root only: a Local Folder task runs the folder's tests, a workspace task the workspace's (codex R381).
    const conv = all.map(f => f?.name).filter((n): n is string => !!n && _QA_TEST_FILE_RE.test(n) && !_QA_NOT_SOURCE_RE.test(n.slice(root.length)) && (root ? n.startsWith(root) : !n.startsWith('local/')) && !/['"$`\\]/.test(n))
        .sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    for (const n of conv) found.add(n);
    // Every eligible file is returned (to a large bound): the run picks at most _QA_TEST_RUN_MAX of them and counts the rest as not run, so a cap here made the gate report fewer left out than there were (review of fd2680e).
    return [...found].slice(0, 200);
}

// One command that runs every file on its own, so the result names the files that failed. The shape is the one
// _tailKeepStatus already relies on ($(…), $?, printf), which the in-browser shell runs too.
export function _testCommand(files: string[], root: '' | 'local/' = ''): string {
    // A Local Folder task runs its tests from the folder, so a test that opens `fixtures/input.json` reads the folder's (review of 90df709).
    if (root) files = files.map(f => f.startsWith(root) ? f.slice(root.length) : f);
    const lines = [...(root ? ['cd local || exit 1'] : []), 'fg_qa_failed=""'];
    for (const f of files) {
        const run = f.endsWith('.py') ? `timeout ${_QA_FILE_TIMEOUT_S} python3 -c ${_shq(_QA_PY_RUNNER)} ${_shq(f)}` : `timeout ${_QA_FILE_TIMEOUT_S} node ${_shq(f)}`;
        // The path reaches the shell only as a single-quoted value: in the double-quoted report it was text a `$(…)` or a backtick in a file name could run (codex R387).
        lines.push(`fg_qa_f=${_shq(f)}; fg_qa_out=$(${run} 2>&1); fg_qa_rc=$?; if [ $fg_qa_rc -ne 0 ]; then fg_qa_failed="$fg_qa_failed $fg_qa_f"; { printf '%s\\n' "== $fg_qa_f (exit $fg_qa_rc)"; printf '%s\\n' "$fg_qa_out" | tail -n 15; }; fi`);   // the header stays outside the clipped output: a test that prints more than 15 lines must still say its exit status (review of b1674f7)
    }
    lines.push(`if [ -n "$fg_qa_failed" ]; then echo "FAILED:$fg_qa_failed"; exit 1; fi; echo "${files.length} test file(s) passed"`);
    return lines.join('\n');
}

// A failure the agent was already shown for this task, met again unchanged at its next "done", is accepted as unverified:
// it may predate the task, and the completion gates follow the same rule (one bounce, then the agent's reason stands).
const _qaBounced = new Map<string, string>();
const _bouncedBefore = (taskPath: string, gate: string, sig: string): boolean => {
    const key = `${gate}\u0000${taskPath}`;
    if (_qaBounced.get(key) === sig) return true;
    _qaBounced.set(key, sig);
    return false;
};

// Which of the project's tests to run for this task: those whose text names a file the task changed (by its name without extension), then the rest in their order.
async function _pickTests(taskPath: string, tests: string[]): Promise<string[]> {
    if (tests.length <= _QA_TEST_RUN_MAX) return tests;
    const before = _taskStartFiles.get(taskPath);
    let changed: string[] = [];
    if (before) { try { const now = await _projectStamps(); changed = [...now].filter(([n, t]) => before.get(n) !== t && !_QA_TEST_FILE_RE.test(n)).map(([n]) => n.split('/').pop()!.replace(/\.[^.]+$/, '')).filter(b => b.length >= 3); } catch {} }
    const related: string[] = [], rest: string[] = [];
    for (const t of tests) {
        let text = ''; try { text = String(await agentReadFile(t)); } catch {}
        (changed.some(b => text.includes(b)) ? related : rest).push(t);
    }
    return [...related, ...rest].slice(0, _QA_TEST_RUN_MAX);
}

async function gate_test_runner(taskPath: any, content: any) {
    if (!getQaTestRunner()) return { blocks: false, outcome: 'skipped', detail: 'Test runner is turned off' };
    if (!_hasBashOrCode())  return { blocks: false, outcome: 'skipped', detail: 'No sandbox — skipping tests' };

    const fileSec  = _mdSection(content, 'Files');
    const filePaths = fileSec
        ? [...fileSec.matchAll(/`([^`]+\.[a-z]{1,5})`/g)].map(m => m[1])
        : [];

    const root = taskRootOf(taskPath);
    let cmd: string | null = null;
    try {
        // A workspace task reads the workspace's manifest only: the bare-path read falls back to the attached folder's file when the workspace has none (review of 90df709).
        if (!root && !((await agentListFiles()) || []).some((f: any) => f?.name === 'package.json')) throw new Error('no workspace package.json');
        const pkg = JSON.parse(await agentReadFile(`${root}package.json`));
        // `npm init` writes a test script that always fails ("Error: no test specified").
        if (pkg.scripts?.test && !/no test specified/i.test(pkg.scripts.test)) cmd = _tailKeepStatus(root ? 'cd local && npm test' : 'npm test', 40);
    } catch {}
    // The gate's test run took the tab down in the last day (any task of this project): a `done` that waits on it only repeats that, and the chat stops with the tab. It is not run
    // again; the task is accepted unverified (the other gates still run). Uploaded logs: 26 such crashes in 9 sessions, every one at the task's `done`.
    if (toolCrashCount('→ done [gate test-runner]', 24 * 3_600_000) >= 1)
        return { blocks: false, outcome: 'unknown', detail: 'The test run took the browser tab down earlier: not run again here' };
    const allTests = cmd ? [] : await findProjectTests(filePaths, root);
    const testFiles = cmd ? [] : await _pickTests(taskPath, allTests);
    if (!cmd && !testFiles.length) return { blocks: false, outcome: 'skipped', detail: 'No test files found in the project' };

    try {
        // A test run that never returns (the in-browser node hung on the second start after a test that replaced
        // globalThis.location, AE-11) would hold the task for the tool's 10 minutes; the gate gives up after a minute and a half.
        // The limit is the run's own (timeout_s: the native executor kills the command, the browser shell restarts its sandbox), so a
        // timed-out run is ended, not left running to write files after the gate has moved on. The race is only a backstop for a backend
        // with no limit of its own (the local sandbox server), and waits a little longer so the backend's own message wins.
        const one = async (code: string): Promise<any> => {
            let timer: any;
            return Promise.race([
                executeToolAsync('execute_code', { language: 'bash', code, timeout_s: _QA_TEST_TIMEOUT_MS / 1000 }, null),
                new Promise<any>(r => { timer = setTimeout(() => r({ exit_code: null, error: `the tests did not finish within ${_QA_TEST_TIMEOUT_MS / 1000} s` }), _QA_TEST_TIMEOUT_MS + 5_000); }),
            ]).finally(() => clearTimeout(timer));
        };
        let res: any, notRun = allTests.length - testFiles.length;
        if (cmd) res = await one(cmd);
        else {   // a few files to a shell call, and no new call once the budget is spent
            const parts: any[] = [], t0 = Date.now();
            for (let i = 0; i < testFiles.length; i += _QA_TEST_CHUNK) {
                if (parts.length && Date.now() - t0 > _QA_TEST_BUDGET_MS) { notRun += testFiles.length - i; break; }
                parts.push(await one(_testCommand(testFiles.slice(i, i + _QA_TEST_CHUNK), root)));
            }
            const bad = parts.find(r => typeof r.exit_code === 'number' && r.exit_code !== 0) ?? parts.find(r => r.exit_code !== 0);   // a failing test outranks a sandbox error in another batch (review of b0c3c0f)
            res = { stdout: parts.map(r => r.stdout || '').join(''), stderr: parts.map(r => r.stderr || '').join(''), error: parts.map(r => r.error).filter(Boolean).join('\n') || undefined,
                exit_code: bad ? bad.exit_code : 0 };
        }
        const output = ((res.stdout || '') + (res.stderr || '') + (res.error ? `\n${res.error}` : '')).slice(0, _QA_OUTPUT_MAX);
        if (res.exit_code == null && res.error) return { blocks: false, outcome: 'unknown', detail: `Tests could not be run: ${String(res.error).slice(0, 160)}` };
        if (res.exit_code !== 0) {
            const failed = [...output.matchAll(/FAILED:(.*)$/gm)].flatMap(m => m[1].trim().split(/\s+/)).filter(Boolean);
            const headers = [...output.matchAll(/^== .+ \(exit (\d+)\)$/gm)].map(m => m[1]);
            if ((res.exit_code === 124 || res.exit_code === 137) && !failed.length) return { blocks: false, outcome: 'unknown', detail: `The tests did not finish within ${_QA_TEST_TIMEOUT_MS / 1000} s (the run was stopped)` };   // the executor's own timeout is not a failing test (review of 637e3e7)
            if (failed.length && headers.length >= failed.length && headers.every(h => h === '124' || h === '137'))
                return { blocks: false, outcome: 'unknown', detail: `${failed.join(', ')} did not finish in ${_QA_FILE_TIMEOUT_S} s` };
            if (res.exit_code === 127 || _sandboxLacksAll(output)) return { blocks: false, outcome: 'unknown', detail: `The tests need a tool this sandbox lacks: ${(output.split('\n').find(l => _sandboxLacks(l)) || '').trim().slice(0, 160)}` };
            const which = failed.length ? failed.join(', ') : 'the test command';
            // What the first failing file printed (its header is "== <file> (exit N)"): the first line, or for a Python traceback the
            // exception at its end. Without a header, the first error-looking line.
            const lines = output.split('\n');
            const hdr = lines.findIndex(l => /^== .+ \(exit \d+\)$/.test(l));
            const block = hdr < 0 ? [] : lines.slice(hdr + 1, (i => i < 0 ? undefined : hdr + 1 + i)(lines.slice(hdr + 1).findIndex(l => /^== |^FAILED:/.test(l)))).filter(l => l.trim());
            const first = (/^Traceback/.test(block[0] ?? '') ? block[block.length - 1] : block[0])?.trim().slice(0, 200)
                || lines.find(l => /error|fail|assert/i.test(l) && !/^FAILED:/.test(l))?.trim().slice(0, 200) || 'see the task file';
            if (_bouncedBefore(taskPath, 'test-runner', failed.join(' ') || first) && !(await _projectTouchedSince(taskPath)))
                return { blocks: false, outcome: 'unknown', detail: `${which} still fail${failed.length === 1 ? 's' : ''} (accepted on the second attempt): ${first}` };
            const ts = new Date().toISOString().slice(0, 16) + 'Z';
            await appendGateNote(taskPath, `## QA: Test Failures (${ts})\nCommand: ${testFiles.length ? `each of ${testFiles.join(', ')}` : cmd}\n${output}`);
            return { blocks: true, reason: `Tests failed: ${which}. ${first}. Fix the code (or the test, if this task changed the behaviour it checks), run it, then set the status again. If the failure was there before this task and is not yours, say so in the summary and set the status again.` };
        }
        // The cap and the time budget are for the browser's sake; a pass that left tests out is not a full pass, and the task says so (unverified).
        if (notRun > 0) {
            await appendGateNote(taskPath, `## QA: tests not run (${new Date().toISOString().slice(0, 16)}Z)\n${allTests.length - notRun} of ${allTests.length} test files ran and passed; ${notRun} were left out (at most ${_QA_TEST_RUN_MAX}, the ones naming files this task changed first, within ${_QA_TEST_BUDGET_MS / 1000} s).`);
            return { blocks: false, outcome: 'unknown', detail: `${notRun} of ${allTests.length} test files were not run` };
        }
    } catch (e: any) {
        return { blocks: false, outcome: 'unknown', detail: `Test runner error: ${e.message}` };
    }
    return { blocks: false };
}

// Loads the project's page the way check_page does and refuses "done" while it reports errors. No gate loaded the page: in the
// Autopilot exploration of 2026-10-27 three of ten projects ended with a page that drew nothing (a module that lost its exports,
// a call to a function main.js no longer imported, a TypeError at start-up) while every task was done. Browser only; the page
// is the root index.html (else the only .html file at the root). Errors already bounced once for this task are accepted.
// The root page of the task's own root: a Local Folder task's page is local/index.html, not the workspace's (review of 90df709).
function _rootPageIn(names: string[], root: '' | 'local/'): string | null {
    if (!root) return rootPageOf(names);
    const p = rootPageOf(names.filter(n => n.startsWith(root)).map(n => n.slice(root.length)));
    return p ? root + p : null;
}
async function gate_page_check(taskPath: any) {
    if (!getQaPageCheck()) return { blocks: false, outcome: 'skipped', detail: 'Page check is turned off' };
    if (typeof runPageCheck !== 'function' || runtime.hasNativeExec) return { blocks: false, outcome: 'skipped', detail: 'No browser page check here' };
    let names: string[] = [];
    try { names = ((await agentListFiles()) || []).map((f: any) => f?.name).filter(Boolean); } catch {}
    const page = _rootPageIn(names, taskRootOf(taskPath));
    if (!page) return { blocks: false, outcome: 'skipped', detail: 'No page at the project root' };
    let r: any;
    try { r = await runPageCheck(page, { waitMs: 1500, askToOpenWindow: false }); }
    catch (e: any) { return { blocks: false, outcome: 'unknown', detail: `Page check error: ${(e as any)?.message ?? e}` }; }
    // The page crashed the tab when it was last loaded and has not changed: not loaded again, and not passed either (a refusal read as
    // "could not check" let a task finish on a page that takes the app down). Accepted the second time, as page errors are.
    if (r?.crashed) {
        if (_bouncedBefore(taskPath, 'page-crash', page))
            return { blocks: false, outcome: 'unknown', detail: `${page} crashed the browser tab and is unchanged (accepted on the second attempt)` };
        const ts = new Date().toISOString().slice(0, 16) + 'Z';
        await appendGateNote(taskPath, `## QA: Page Crashed the Tab (${ts})\n${page}: ${String(r.error).replace(/^check_page: /, '').split('\n')[0].slice(0, 400)}`);
        return { blocks: true, reason: `${page}: ${String(r.error).replace(/^check_page: /, '')} Then set the status again.` };
    }
    if (r?.error) return { blocks: false, outcome: 'unknown', detail: `Page check: ${String(r.error).slice(0, 160)}` };
    const allErrors: string[] = (r?.errors ?? []).map((e: any) => String(e.text ?? e));
    const errors: string[] = allErrors.slice(0, 3);
    // No error but nothing on the page either (no text, no media, canvases transparent): its start-up code did not run.
    if (!errors.length && r?.blank) errors.push('The page shows nothing: no text and no drawing after it loaded, so its start-up code probably does not run (a function that is defined but no longer called, a script that only exports).');
    if (!errors.length) return r?.loaded === false ? { blocks: false, outcome: 'unknown', detail: `${page}: ${r.summary}` } : { blocks: false };
    const atStart = _taskStartPageErrors.get(taskPath);
    const inherited = !!atStart && (allErrors.length ? allErrors : errors).every(e => atStart.includes(_errKey(e)));   // every error the page reports, not only the three shown   // all of them were there before the task began
    if (_bouncedBefore(taskPath, 'page-check', errors.join('\n')) && (inherited || !(await _projectTouchedSince(taskPath))))
        return { blocks: false, outcome: 'unknown', detail: `${page} still reports errors (accepted on the second attempt${inherited ? '; they were already there when the task started' : ''}): ${errors[0].slice(0, 160)}` };
    const ts = new Date().toISOString().slice(0, 16) + 'Z';
    await appendGateNote(taskPath, `## QA: Page Errors (${ts})\n${page}:\n${errors.map(e => `- ${e.slice(0, 300)}`).join('\n')}`);
    return { blocks: true, reason: `${page} reports ${errors.length > 1 ? `${errors.length} errors` : 'an error'} when it loads: ${errors.map(e => e.slice(0, 200)).join(' | ')}. Find the cause (check_page shows the details), fix it, then set the status again. If the error was there before this task and is not yours, say so in the summary and set the status again.` };
}


// What earlier tasks built must survive a later task (autopilot exploration AE-12, 2026-10-28: task 004 rewrote index.html from scratch,
// the search box of the done task 001 was gone, and every later gate passed). At the start of a task the identifiers of the project's
// source files are noted (HTML ids, declared functions and classes, exported names); at "done", those the task removed and an earlier
// done task's file mentions are named, once. A removal that is meant stands when the status is set again.
const _SRC_RE = /\.(?:html?|m?[jt]sx?|css|py|vue|svelte)$/i;
const _taskStartIds = new Map<string, Map<string, Set<string>>>();
export function sourceIdentifiers(path: string, text: string): Set<string> {
    const ids = new Set<string>();
    const add = (re: RegExp) => { for (const m of text.matchAll(re)) if (m[1] && m[1].length >= 3) ids.add(m[1]); };
    if (/\.(?:html?|vue|svelte|[jt]sx)$/i.test(path)) add(/\bid\s*=\s*["']([\w-]+)["']/g);
    if (/\.(?:m?[jt]sx?|html?|vue|svelte)$/i.test(path)) {
        add(/\bfunction\s*\*?\s+([A-Za-z_$][\w$]*)/g);
        add(/\bclass\s+([A-Za-z_$][\w$]*)/g);
        add(/\bexport\s+(?:default\s+)?(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/g);
    }
    if (/\.py$/i.test(path)) add(/^\s*(?:def|class)\s+([A-Za-z_]\w*)/gm);
    // The commands of a command-line tool: `command == "report"`, `case "report":` (kanbanflow set 3: a later task rewrote the dispatch and dropped `report`).
    if (/\.(?:m?[jt]s|py)$/i.test(path)) {
        add(/(?:\b(?:command|cmd|action|subcommand|subcmd|sub|verb|mode|op|operation)|\bargv\[\d\]|\bargs\[\d\])\s*===?\s*["']([a-z][\w-]*)["']/gi);
        add(/\badd_parser\(\s*["']([a-z][\w-]*)["']/g);     // argparse sub-commands
        add(/\.command\(\s*["']([a-z][\w-]*)["']/g);        // commander
        add(/\bcase\s+["']([a-z][\w-]*)["']\s*:/g);          // `case "report":` of a switch dispatcher (review of dde5141)
    }
    return ids;
}
async function _projectIdentifiers(): Promise<Map<string, Set<string>>> {
    const out = new Map<string, Set<string>>();
    let names: string[] = [];
    try { names = ((await agentListFiles()) || []).map((f: any) => f?.name).filter((n: any) => typeof n === 'string' && _SRC_RE.test(n) && !/^(?:fg-tasks|node_modules|\.git)\//.test(n)); } catch {}
    for (const n of names.slice(0, 300)) {
        let t = '';
        try { t = await agentReadFile(n); } catch { continue; }
        if (t.length > 400_000) continue;
        out.set(n, sourceIdentifiers(n, t));
    }
    return out;
}
// The user's data files as the task started (a log, a CSV, JSON): a task that tests its code by writing sample rows to `data/app.log` has replaced the
// input it is meant to process (kanbanflow set 3, datapipe: 2 of 2 runs; every later task then worked on four invented lines).
const _DATA_RE = /\.(?:log|csv|tsv|json|jsonl|txt|xml|ya?ml|ini|toml|sql)$/i;
const _CONFIG_RE = /(?:^|\/)(?:package(?:-lock)?|tsconfig[\w.-]*|manifest|\.eslintrc|composer|deno)\.json$|^(?:local\/)?(?:fg-tasks|memory|node_modules)\//;
const _taskStartData = new Map<string, Map<string, string>>();
const _taskStartDataEpoch = new Map<string, number>();   // the project the snapshot was taken in: after the project is replaced it describes other files (review of dde5141)
async function _projectData(): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    for (const f of (await agentListFiles()) || []) {
        if (!f?.name || !_DATA_RE.test(f.name) || _CONFIG_RE.test(f.name) || isCredentialPath(f.name) || Number(f.size) > 200_000) continue;   // a credential file's text is quoted to the model when the task changes it (E11-1)
        try { const t = await agentReadFile(f.name); if (typeof t === 'string') out.set(f.name, t); } catch {}
        if (out.size >= 40) break;
    }
    return out;
}
async function gate_kept_data(taskPath: any) {
    const before = _taskStartDataEpoch.get(taskPath) === workspaceEpoch() ? _taskStartData.get(taskPath) : undefined;
    if (!before?.size) return { blocks: false };
    const now = await _projectData();
    // A recorded file that is not in the new sample was deleted, grew past the size limit or fell out of the 40-file cut: read it itself (review of dde5141).
    const changed: [string, string][] = [], contentSig: string[] = [];
    for (const [n, t] of before) {
        let cur: any = now.get(n);
        if (cur === undefined) { try { cur = await agentReadFile(n); } catch { cur = undefined; } }
        if (typeof cur !== 'string' || cur !== t) { changed.push([n, t]); contentSig.push(`${n}:${typeof cur === 'string' ? _fpHash(cur) : 'gone'}`); }
    }
    if (!changed.length) return { blocks: false };
    const names = changed.map(([n]) => n).join(', ');
    // The retry is bound to what the files hold now: the same names rewritten with other wrong data is a new attempt, not the one the person was told about (review of dde5141).
    if (_bouncedBefore(taskPath, 'kept-data', `${names}|${contentSig.join(',')}`))
        return { blocks: false, outcome: 'unknown', detail: `Changed data files that existed before the task (accepted on the second attempt): ${names.slice(0, 200)}` };
    const [n0, t0] = changed[0];
    const orig = t0.length <= 1500 ? `Its content when the task started:\n${t0}` : `It began: ${t0.slice(0, 600)}`;
    const ts = new Date().toISOString().slice(0, 16) + 'Z';
    await appendGateNote(taskPath, `## QA: Data Files Changed (${ts})\n${changed.map(([n]) => `- ${n}`).join('\n')}`);
    return { blocks: true, reason: `This task changed ${names}, which existed before it. Test data goes in a scratch file (tmp/…), not in the input the code is meant to process. Put it back; if changing it is what the task asks for, say so in the summary and set the status again. ${n0}: ${orig}`.slice(0, 2200) };
}
async function noteTaskStart(taskPath: string): Promise<void> {
    try { _taskStartData.set(taskPath, await _projectData()); _taskStartDataEpoch.set(taskPath, workspaceEpoch()); } catch {}
    try { _taskStartIds.set(taskPath, await _projectIdentifiers()); } catch {}
    try { _taskStartFiles.set(taskPath, await _projectStamps()); } catch {}
    try { const e = await _rootPageErrors(taskRootOf(taskPath)); if (e) _taskStartPageErrors.set(taskPath, e.errors); } catch {}
}
// The errors the root page reports when a task starts. A task that fails leaves its code behind (a fetch to a dead URL), so every later task would meet that
// error at its own `done` and, having edited the page, own it: kanbanflow set 2, failchain: the independent footer task ended failed or blocked
// on two of three engines. At `done` an error that was already there at the start is not this task's, whatever it edited.
const _taskStartPageErrors = new Map<string, string[]>();
// Only the volatile parts are blanked (line and column, long numbers such as timestamps and ports): a `/v1` that became `/v2` is a different error (review of 0e6582a).
const _errKey = (e: string) => e.replace(/\(line \d+:\d+[^)]*\)/g, '').replace(/:\d+(?::\d+)?\b/g, ':#').replace(/\bline \d+/gi, 'line #').replace(/\d{5,}/g, '#').trim();
async function _rootPageErrors(root: '' | 'local/' = ''): Promise<{ page: string; errors: string[] } | null> {
    if (!getQaPageCheck() || typeof runPageCheck !== 'function' || runtime.hasNativeExec) return null;   // the page check's own setting: the baseline serves gate_page_check, not the test runner (commit review of 6a177bf)
    const names = ((await agentListFiles()) || []).map((f: any) => f?.name).filter(Boolean) as string[];
    const page = _rootPageIn(names, root);
    if (!page) return null;
    const r: any = await runPageCheck(page, { waitMs: 1500, askToOpenWindow: false, quiet: true });
    if (r?.crashed || r?.error) return null;
    return { page, errors: (r?.errors ?? []).map((e: any) => _errKey(String(e.text ?? e))) };
}
// The project's files and when they last changed, as the task started. A failing check met again at the next "done" is accepted as one the task
// did not cause only when nothing in the project changed since the task started (AE01); if the task edited the project, the failure is its own
// to fix (kanbanflow 2026-11-08: a task renamed an export, its test failed, "done" was sent again unchanged and accepted).
const _taskStartFiles = new Map<string, Map<string, number>>();
async function _projectStamps(): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const f of (await agentListFiles()) || []) if (f?.name && !/^(?:local\/)?(?:fg-tasks|memory|node_modules)\//.test(f.name)) out.set(f.name, Number(f.lastModified) || 0);
    return out;
}
async function _projectTouchedSince(taskPath: string): Promise<boolean> {
    const before = _taskStartFiles.get(taskPath);
    if (!before) return false;   // no record of the start (a reload): keep the old rule
    const now = await _projectStamps().catch(() => null);
    if (!now) return false;
    if (now.size !== before.size) return true;
    for (const [n, t] of now) if (before.get(n) !== t) return true;
    return false;
}
const _GENERIC_IDS = new Set(['main', 'init', 'start', 'setup', 'update', 'render', 'draw', 'loop', 'run', 'app', 'root', 'game', 'data', 'handle',
    'click', 'value', 'item', 'items', 'list', 'test', 'tests', 'helper', 'utils', 'content', 'container', 'wrapper', 'output', 'input', 'result', 'state',
    'reset', 'load', 'save', 'show', 'hide', 'toggle', 'tick', 'step', 'config', 'options', 'index', 'default', 'error', 'status', 'button', 'header', 'footer']);
// The words of an identifier: searchBox, search-box and search_box are "search" and "box".
const _idWords = (id: string): string[] => id.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[\s_-]+/).map(w => w.toLowerCase()).filter(w => w.length >= 4);
async function gate_kept_features(taskPath: any) {
    const before = _taskStartIds.get(taskPath);
    if (!before) return { blocks: false, outcome: 'skipped', detail: 'No record of the files at the start of this task' };
    const now = await _projectIdentifiers();
    const removed: Array<{ file: string; id: string }> = [];
    const listed = new Set<string>(((await agentListFiles().catch(() => [])) || []).map((f: any) => f?.name).filter(Boolean));
    for (const [file, ids] of before) {
        let cur = now.get(file);
        // A file that is no longer in the project took its identifiers with it (an optional search.js removed, the page still loads); one that is
        // listed but was not scanned says nothing.
        if (!cur) { if (listed.size && !listed.has(file)) cur = new Set<string>(); else continue; }
        for (const id of ids) if (!cur.has(id) && ![...now.values()].some(set => set.has(id))) removed.push({ file, id });
    }
    if (!removed.length) return { blocks: false };
    let tasks: any[] = [];
    try { tasks = typeof loadTaskFiles === 'function' ? await loadTaskFiles() : []; } catch {}
    const doneOthers: Array<{ t: any; text: string }> = [];
    for (const t of tasks.filter((t: any) => t.path !== taskPath && canonTaskStatus(t.fm?.status) === 'done').slice(0, 200)) {
        let text = ''; try { text = (await agentReadFile(t.path)).toLowerCase(); } catch {}
        if (text) doneOthers.push({ t, text });
    }
    const hits: string[] = [];
    const has = (text: string, w: string) => new RegExp(`(?:^|[^a-z0-9])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[^a-z0-9]|$)`).test(text);
    for (const { file, id } of removed) {
        // The identifier itself, or all of its words ("searchBox" for a task about a "search box"); a generic single word says nothing.
        const words = _idWords(id), whole = id.toLowerCase();
        if (words.length <= 1 && _GENERIC_IDS.has(whole)) continue;
        const found = doneOthers.find(({ text }) => has(text, whole) || (words.length >= 2 && words.every(w => has(text, w))));
        const owner = found?.t;
        if (owner) hits.push(`${id} (${file}; task ${owner.fm?.id ? '#' + owner.fm.id + ' ' : ''}"${owner.fm?.title ?? owner.path}")`);
        if (hits.length >= 6) break;
    }
    if (!hits.length) return { blocks: false };
    if (_bouncedBefore(taskPath, 'kept-features', hits.join('|')))
        return { blocks: false, outcome: 'unknown', detail: `Removed what earlier done tasks mention (accepted on the second attempt): ${hits.join(', ').slice(0, 200)}` };
    const ts = new Date().toISOString().slice(0, 16) + 'Z';
    await appendGateNote(taskPath, `## QA: Removed Earlier Work (${ts})\n${hits.map(h => `- ${h}`).join('\n')}`);
    return { blocks: true, reason: `This task removed what earlier finished tasks built or mention: ${hits.join(', ')}. A rewrite of a file must keep the earlier features: put them back. If removing them is what the task asks for, say so in the summary and set the status again.` };
}

async function gate_regression_guard(taskPath: any) {
    if (!getQaRegressionGuard()) return { blocks: false, outcome: 'skipped', detail: 'Regression guard is turned off' };
    if (!_hasBashOrCode())       return { blocks: false, outcome: 'skipped', detail: 'No sandbox — skipping regression guard' };

    const { config }: { config: any } = await loadWorkflow(taskRootOf(taskPath));
    let cmd: string | null = config?.regression_guard_command ? `${taskRootOf(taskPath) ? 'cd local && ' : ''}${config.regression_guard_command}` : null;
    if (!cmd) {
        try {
            const root = taskRootOf(taskPath), cd = root ? 'cd local && ' : '';
            const pkg = JSON.parse(await agentReadFile(`${root}package.json`));
            cmd = pkg.scripts?.typecheck ? `${cd}npm run typecheck`
                : pkg.scripts?.build    ? `${cd}npm run build`
                : pkg.scripts?.lint     ? `${cd}npm run lint`
                : null;
        } catch {}
    }
    if (!cmd) return { blocks: false, outcome: 'skipped', detail: 'No build command detected — skipping' };

    try {
        const res = await executeToolAsync('execute_code', { language: 'bash', code: _tailKeepStatus(cmd, 30) }, null);
        if (res.exit_code !== 0) {
            const ts  = new Date().toISOString().slice(0, 16) + 'Z';
            const out = ((res.stdout || '') + (res.stderr || '')).slice(0, _QA_OUTPUT_MAX);
            await appendGateNote(taskPath, `## QA: Regression Guard (${ts})\nCommand: ${cmd}\nExit: ${res.exit_code}\n${out}`);
            return { blocks: true, reason: `Regression: \`${cmd}\` failed (exit ${res.exit_code})` };
        }
    } catch (e: any) {
        return { blocks: false, outcome: 'unknown', detail: `Regression guard error: ${e.message}` };
    }
    return { blocks: false };
}


const GATES = {
    'dependency-check':   gate_dependency_check,
    'completeness-check': gate_completeness_check,
    'scope-check':        gate_scope_check,
    'task-enrichment':    gate_task_enrichment,
    'self-review':        gate_self_review,
    'acceptance-review':  gate_acceptance_review,
    'test-runner':        gate_test_runner,
    'page-check':         gate_page_check,
    'regression-guard':   gate_regression_guard,
    'kept-features':      gate_kept_features,
    'kept-data':          gate_kept_data,
};


// Tasks whose "done" went through the completion gates (or needed none), so a runner can tell that from a
// status an agent wrote straight into the task file with write_file / replace_in_file / the shell.
const _gatesPassedDone = new Set<string>();
export const forgetGatePass = (taskPath: string): void => { _gatesPassedDone.delete(taskPath); };
export const gatesPassedDone = (taskPath: string): boolean => _gatesPassedDone.has(taskPath);

// A task set to `failed` right after a check bounced its `done` is challenged once: the bounce names a fixable cause and the agent gave up on it
// (kanbanflow 2026-11-08: "export" in a classic script, one `type="module"` away, and the task was marked failed). A second `failed` stands.
const _lastBounce = new Map<string, string>();
const _failChallenged = new Set<string>();
async function transitionTask(taskPath: any, toStatus: any) {
    const _callSignal = activeAbortController?.signal;   // this call's own turn, taken before any await: the next message replaces activeAbortController
    if (canonTaskStatus(toStatus) === 'failed' && _lastBounce.has(taskPath) && !_failChallenged.has(taskPath) && getQaEnabled() && !isScratchTask(taskPath)) {
        _failChallenged.add(taskPath);
        return { transitioned: false, reason: `Not marked failed yet: the last check refused done with "${_lastBounce.get(taskPath)!.slice(0, 300)}". Fix that cause and set done again. If it cannot be fixed, set failed again with the reason.` };
    }
    const wasInProgress = canonTaskStatus(parseFrontmatter(await agentReadFile(taskPath).catch(() => '')).status) === 'in-progress';
    // A move from the board or the runner has no update_task_status call to mark: it is marked here, under the same name and label, so a crash in a gate (the tests, the page) is reported and counted
    // like one the agent started (reviews of b0c3c0f, b1674f7, f1366cd). The agent's own call, when there is one, keeps its marker.
    const _mark = toolCallRunning('update_task_status') || isScratchTask(taskPath) ? 0
        : beginToolCall('update_task_status', `task:${String(taskPath).replace('fg-tasks/', '')} → ${canonTaskStatus(toStatus)}`, (globalThis as any).activeChatId ?? null);
    let r: any;
    try { r = await _transitionTask(taskPath, toStatus, _callSignal); } finally { if (_mark) endToolCall(_mark); }
    if (r.transitioned) { _lastBounce.delete(taskPath); _failChallenged.delete(taskPath); }
    else if (canonTaskStatus(toStatus) === 'done' && r.reason) _lastBounce.set(taskPath, r.reason);
    if (r.transitioned && canonTaskStatus(toStatus) === 'done') _gatesPassedDone.add(taskPath);
    if (r.transitioned && canonTaskStatus(toStatus) === 'in-progress' && getQaEnabled() && !(wasInProgress && _taskStartFiles.has(taskPath))) await noteTaskStart(taskPath);   // a repeated in-progress keeps the snapshot of the first one: it would otherwise include the files the task broke (review of 20bf50b);   // for kept-features
    return r;
}

const _SOFT_GATES = new Set(['test-runner', 'page-check', 'acceptance-review', 'kept-features', 'kept-data', 'regression-guard', 'self-review']);

// The user moves a card over the gates that refused it (the board asks first): the status is written, a `done` is marked unverified, and the file says who did it.
export async function forceTaskStatus(taskPath: string, toStatus: string, because: string): Promise<void> {
    _dropStaleQaCaches();
    const to = canonTaskStatus(toStatus);
    // A task deleted while the review was pending is not made again as a stub by an override (review of b0c3c0f).
    try { await agentReadFile(taskPath); } catch (e: any) { if (_isMissingFile(e)) return; }
    await appendGateNote(taskPath, `## Moved by the user over the gates (${new Date().toISOString().slice(0, 16)}Z)\n${because.slice(0, 500)}`);
    await setTaskStatus(taskPath, to);   // first: a numbered task file without front matter gets its front matter here, and `qa` can then be written into it (review of b0c3c0f)
    if (to === 'done') {
        try { await agentWriteFile(taskPath, _setFrontmatterField(await agentReadFile(taskPath), 'qa', 'unverified'), null, _taskWriteOpts(taskPath)); } catch (e: any) { console.warn('[QA] could not mark', taskPath, 'unverified:', e?.message); }
        _gatesPassedDone.add(taskPath);   // the user's override is a completion the runner recognises: it must not move the card back out of Done and run the refused gate again (review of b0c3c0f)
    }
    try { await refreshTasks(); } catch {}
}

// What QA remembers about tasks belongs to one project: after the workspace was cleared or replaced, those entries describe files that are no longer there (W4).
let _qaSignal: AbortSignal | undefined;
let _qaCachesEpoch = -1;
function _dropStaleQaCaches(): void {
    const e = workspaceEpoch();
    if (_qaCachesEpoch === e) return;
    if (_qaCachesEpoch !== -1) for (const c of [_qaBounced, _taskStartIds, _taskStartData, _taskStartDataEpoch, _taskGateEpoch, _taskStartPageErrors, _taskStartFiles, _gatesPassedDone, _lastBounce, _failChallenged] as Array<{ clear(): void }>) c.clear();
    _qaCachesEpoch = e;
}

async function _transitionTask(taskPath: any, toStatus: any, callSignal?: AbortSignal) {
    _dropStaleQaCaches();
    _taskGateEpoch.set(taskPath, workspaceEpoch());
    const _turnSignal = callSignal ?? activeAbortController?.signal;
    _qaSignal = _turnSignal;   // the gates' model calls end with this turn   // this call's own turn: the next one replaces activeAbortController while a gate is still settling
    // fg-tasks/current.md is a chat's scratch note, not a board task: the review, test and page gates are for tasks someone plans and
    // follows (logs of 2026-11-07: a plain chat's `done` on current.md ran 281 s and took the tab down).
    if (!getQaEnabled() || isScratchTask(taskPath)) {
        await setTaskStatus(taskPath, toStatus);
        return { transitioned: true };
    }

    let content: string;
    try { content = await agentReadFile(taskPath); }
    catch (e: any) {
        // A task that does not exist yet is created in the requested state; one that could not be read has gates that were not evaluated, so it does not move (codex R126).
        if (_isMissingFile(e)) { await setTaskStatus(taskPath, toStatus); return { transitioned: true }; }
        return { transitioned: false, reason: `The task file could not be read (${(e as any)?.message ?? e}), so its gates were not checked. Nothing was changed; try again.` };
    }

    const fm          = parseFrontmatter(content);
    const fromStatus  = canonTaskStatus(fm.status);
    toStatus          = canonTaskStatus(toStatus);
    const reworkCount = parseInt(fm.rework_count || '0', 10);

    if (toStatus === 'in-progress' && fromStatus === 'in-review' && reworkCount >= getQaReworkLimit()) {
        const reason = `Rework limit reached (${reworkCount}/${getQaReworkLimit()}). Human review required.`;
        await appendGateNote(taskPath, `## Blocked: Rework Limit (${new Date().toISOString().slice(0, 16)}Z)\n${reason}`);
        await setTaskStatus(taskPath, 'blocked');
        await writeBackgroundReport(`[Task QA] ${taskPath}\n${reason}`);
        return { transitioned: false, reason };
    }

    const { gates: workflowGates, unreadable: workflowUnreadable } = await loadWorkflow(taskRootOf(taskPath));
    if (workflowUnreadable) return { transitioned: false, reason: `WORKFLOW.md could not be read (${workflowUnreadable}), so the project's gates were not checked. Nothing was changed; try again.` };
    // If the model jumped straight from in-progress to done (skipping in-review),
    // in-progress->done is in QA_DEFAULT_GATES with the full review suite.
    const gateKey  = `${fromStatus}->${toStatus}`;
    // A move to done from a state the workflow has no gates for (todo, open, blocked …) is judged like the move from in-progress: leaving it
    // gateless let a task be completed with every check skipped by jumping straight to done (codex R33-001).
    const gateNames = workflowGates[gateKey] ?? (toStatus === 'done' ? workflowGates['in-progress->done'] : undefined) ?? [];
    // A gate name that does not exist (a typo in WORKFLOW.md) must not read as a passed gate: with a custom section the default suite is gone too (codex R385).
    const unknownGates = gateNames.filter((n: any) => !(GATES as Record<string, any>)[n]);
    if (unknownGates.length) return { transitioned: false, reason: `WORKFLOW.md names a gate that does not exist: ${unknownGates.map((n: any) => `"${n}"`).join(', ')}. Known gates: ${Object.keys(GATES).join(', ')}. Nothing was changed; fix WORKFLOW.md.` };
    const passed: string[] = [], unknown: Array<{ gate: string; detail?: string }> = [], skipped: string[] = [];

    const failures = [];
    let stale: string | null = null;
    for (const gateName of gateNames) {
        const gateFn = (GATES as Record<string, any>)[gateName];

        let result: { blocks: boolean; reason?: string; detail?: string; outcome?: 'unknown' | 'skipped' | 'stale' };
        noteToolStage('update_task_status', `gate ${gateName}`);   // a crash report then names the gate that was running
        try   { result = await gateFn(taskPath, content); }
        catch (e: any) {
            if (e?.name === 'AbortError') return { transitioned: false, reason: 'Stopped before the checks finished: the task was not moved.' };   // Stop is not "a gate that could not decide" (that moves the task on, unverified; harness review 4.8)
            result = { blocks: false, outcome: 'unknown', detail: `Gate error: ${e.message}` };
        }
        if (_turnSignal?.aborted || activeAbortController?.signal.aborted) return { transitioned: false, reason: 'Stopped before the checks finished: the task was not moved.' };

        const ts = new Date().toISOString().slice(0, 16) + 'Z';
        if (result.outcome === 'stale') { stale = result.detail || 'The task changed while it was being checked.'; break; }
        if (result.blocks) {
            await appendGateNote(taskPath, `## Gate: ${gateName} FAILED (${ts})\n${result.reason || ''}`);
            failures.push({ gate: gateName, reason: result.reason });
        } else if (result.outcome === 'unknown') {
            unknown.push({ gate: gateName, detail: result.detail });
        } else if (result.outcome === 'skipped') {
            skipped.push(gateName);
        } else {
            passed.push(gateName);
        }
    }

    if (stale) return { transitioned: false, reason: stale };

    // A `done` refused for the same kind of reason again and again strands the task and its chat: uploaded logs have a chat that tried 5 times to get past a test that
    // could not load `main.js` in node (a failure older than the task), reading other tasks' files for a way round. The checks that depend on the sandbox or on a
    // reviewer's reading are accepted as unverified once the rework limit is reached; completeness (the boxes) and dependencies are the agent's to satisfy.
    if (failures.length && toStatus === 'done' && reworkCount >= getQaReworkLimit() && failures.every(f => _SOFT_GATES.has(f.gate))) {
        await appendGateNote(taskPath, `## QA: accepted unverified after ${reworkCount} refusals (${new Date().toISOString().slice(0, 16)}Z)\n${failures.map(f => `- ${f.gate}: ${String(f.reason).slice(0, 300)}`).join('\n')}`);
        for (const f of failures.splice(0)) unknown.push({ gate: f.gate, detail: `refused ${reworkCount} times, accepted` });
    }

    if (failures.length) {
        if (toStatus === 'done' || fromStatus === 'in-review') {
            // Re-read: the gates appended their findings to the file after `content` was read, and
            // writing the old copy back would erase them.
            const latest = await agentReadFile(taskPath).catch(() => content);
            await agentWriteFile(taskPath, _setFrontmatterField(latest, 'rework_count', reworkCount + 1), null, _taskWriteOpts(taskPath));
        }
        const summary = failures.map(f => `Gate "${f.gate}": ${f.reason}`).join('\n');
        await writeBackgroundReport(`[Task QA failed] ${taskPath}\n${summary}\nTask held at ${fromStatus}.`);
        return { transitioned: false, reason: failures.map(f => `[${f.gate}] ${f.reason}`).join(' | ') };
    }

    if (_turnSignal?.aborted) return { transitioned: false, reason: 'Stopped before the checks finished: the task was not moved.' };   // before the `qa:` marks below are written
    // A gate that could not decide is not a pass. The task may still move (a flaky reviewer must not
    // strand the board), but the file, the memory log and the tool answer all say it was not verified.
    if (unknown.length && toStatus === 'done') {
        try {
            const latest = await agentReadFile(taskPath);
            await agentWriteFile(taskPath, _setFrontmatterField(latest, 'qa', 'unverified'), null, _taskWriteOpts(taskPath));
        } catch (e: any) { console.warn('[qa] a write or delete failed (line 1085):', e?.message ?? e); }
    }
    else if (toStatus === 'done' && /^qa:[ \t]*unverified[ \t]*$/m.test(content)) {
        try { await agentWriteFile(taskPath, _setFrontmatterField(await agentReadFile(taskPath), 'qa', 'verified'), null, _taskWriteOpts(taskPath)); } catch (e: any) { console.warn('[QA] could not mark', taskPath, 'verified:', e?.message); }
    }
    if (_turnSignal?.aborted) return { transitioned: false, reason: 'Stopped before the checks finished: the task was not moved.' };
    await setTaskStatus(taskPath, toStatus);
    await appendMemoryLog(taskPath, fromStatus, toStatus, passed, unknown.map(u => u.gate), skipped);
    try { await refreshTasks(); } catch {}
    return unknown.length
        ? { transitioned: true, unverified: unknown.map(u => `${u.gate}${u.detail ? ` (${u.detail})` : ''}`) }
        : { transitioned: true };
}

// Window bridge for classic scripts and inline handlers (ESM migration).
Object.assign(window, { setTaskStatus, _updateLedgerRow, transitionTask, forceTaskStatus });
