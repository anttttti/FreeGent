// workers.js — FreeGent: 3-way diff/merge + parallel worker agent system
// Depends on: config.js, tools.js, llm-shared.js, state.js.
// Note: setMainAgentRole(name) here takes a role-NAME string and resolves it through rolesRegistry;
// state.js's setMainAgentRoleObject(role) is the raw setter for direct-assignment sites.
import { _workerRunStatus, _firstJsonObject, parseWorkerStatus } from './worker-status.js';
export { _workerRunStatus, _firstJsonObject, parseWorkerStatus };
import { mcpToolNames } from './mcp.js';
import { WORKSPACE_WRITE_TOOLS } from './tool-effects.js';
import { splitFrontmatter, parseFmLines } from './frontmatter.js';
import { isTaskPath, keepTaskFrontMatter } from './task-status.js';
import { collectRanAsBash, recordCallsAsBash, summarizeRecentToolCalls } from './step-shared.js';
import { runtime } from './runtime.js';
import { setMainAgentRoleObject, activePlaceholder, softStopPending, activeChatId, workflowMode, mainAgentRole } from './state.js';
import { _skillExcludedForRole, _skillExcludedForMode, skillBody } from './skill-guidance.js';
import type { ForkBase } from './llm-loops.js';
import { NULL_TASK_HANDLE } from './render-adapter.js';
import { _fpTrunc, _updateStuckDetector, _checkTextResponse, _updateEnvFailureDetector, newRepeatGuard, beginToolStep, REPEAT_REFUSALS_BEFORE_STOP, updateFailStreak, MAX_CONSEC_TOOL_FAILS, MAX_CUT_OFF_STREAK, READ_ONLY_TOOLS, MAX_CALLS_PER_STEP } from './detectors.js';
import { validateOutput } from './step-validator.js';
import { emitNudge } from './nudge-emitter.js';
import { sleepInterruptible, withRetry, _makeOAIRetryHandler, isModelGone, parseContextOverflow, FINISH_TOKEN_CAP, FINISH_FILTERED, FINISH_ERROR, responseCutOff } from './retry.js';
import { getCooldownRemaining, oaiEndpoint, recordSuccess, specToEndpoint, modelFriendlyName, resolveWorkerModelSpec, _nextRotationSpec, singleRequestPerEndpoint, firstFreeEndpoint } from './models/model-router.js';
import { _normPath, truncateResultForHistory, repairHistoryArray } from './history.js';
import { isRealUserMessage, stripInjected } from './history-util.js';
import { repairAllToolCalls, findPseudoCalls } from './tool-call-repair.js';
import { _buildWriteDiffs } from './diff-utils.js';
import { buildSystemPrompt, _buildWorkspaceDesc, _buildEnvContext, resolveRoleBody } from './system-prompt.js';
import { _skillRequiresUnmet } from './skill-guidance.js';
import { isCustomEndpoint, buildChatPayload } from './payload-builder.js';
import { splitLines, diffRegions, tryMerge } from './diff-utils.js';
import { getProvider, getMainModelList, mainModelListIsEmptyByChoice, getActiveMainModelList, whyNoActiveModel, getTemperature, getAgentConcisePrompts, getAgentLeanWorkers, getAgentWorkerHistory, getAgentWorkerReduce, getEndpointRotation, ls, enabledTools, isToolActive, ALL_TOOL_NAMES, skillsRegistry, isRoleEnabled, getPreserveThinking, getSandboxProvider, getEffectiveWorkerModel, getActiveModel, getAgentMaxToolResult } from './config.js';
import { KEYS, chatKey } from './storage-keys.js';
import { toolLabel } from './tools.js';
import { activeTools } from './tool-schemas.js';
import { agentReadFile, agentWriteFile, agentDeleteFile, agentListFiles, agentFileMtime, renderFileList, workspaceName } from './workspace.js';
import { workspaceEpoch } from './exec-limits.js';
import { sessionSetChatRole } from './session-store.js';
import { convoLogTurn, metricsNote } from './convo-log.js';
import { registry } from './session-registry.js';



const WORKER_STATUS_FOOTER = `
At the end of your response, always output a status line:
STATUS: complete
or
STATUS: blocked — <one sentence reason>
or
STATUS: partial — <what was done / what remains>
`;

// Read per call, as the worker prompts are: the setting takes effect without a reload.
const _roleConciseBlock = () => getAgentConcisePrompts()
    ? '\n\n## Conciseness\nUse the user\'s requested output format; otherwise complete with one sentence stating the outcome. Then COMPLETED. No Goal/Approach/Changes/Outcome blocks, no recap of what code already printed, no preamble before tool calls. The work speaks for itself.\nRespond in compressed, telegraphic style — facts, findings, file paths, decisions. No preamble, no summary wrap-up, no pleasantries.\n'
    : '';

// Tools added to the director's headless ceiling by fg-run --enable-tools (e.g. fetch_url for a
// benchmark whose task API is HTTP). Tool availability only — fetch_url's reach is governed
// separately by --fetch-allow.
const _directorHeadlessExtras = new Set<string>();
export function setDirectorHeadlessTools(names: string[]): void {
    _directorHeadlessExtras.clear();
    for (const n of names) _directorHeadlessExtras.add(n);
}

const BUILTIN_ROLES = [
    {
        name: 'coder',
        description: 'Reads, edits, and runs code. Uses write_file/replace_in_file for file edits, execute_code for running commands.',
        tier: 'execution',
        tools: new Set(['list_files', 'read_file', 'repo_map', 'search_workspace', 'execute_code',
                        'write_file', 'replace_in_file', 'apply_patch', 'append_file', 'delete_file',
                        'undo_write', 'ast_query', 'check_page']),
        body_fn(): string {
            const _has = (t: string) => isToolActive(t);   // mode-aware: Cowork keeps its own enabled set

            const toolLines: string[] = [];
            if (_has('list_files'))
                toolLines.push(
`**list_files** — list directory contents
- "path" (optional): directory to list (default: workspace root).`);
            if (_has('search_workspace'))
                toolLines.push(
`**search_workspace** — find code locations
- "pattern" (required): ONE keyword, case-insensitive. One keyword per parallel call.
- "path_filter" (optional): pipe-separated filename filters: "tools.js|config.js".
- "context_lines" (optional, 0–50): use 20–40 to see full function bodies around a match.`);
            if (_has('read_file'))
                toolLines.push(
`**read_file** — read a file or section
- "path" (required): exact path from search_workspace or list_files output.
- "start_line" / "end_line" (optional, 1-based): target only the section you need.`);
            if (_has('repo_map'))
                toolLines.push(`**repo_map** — compact symbol map of all workspace code files; call first when understanding code structure matters.`);
            if (_has('ast_query'))
                toolLines.push(`**ast_query** — find exact function/class/symbol locations by name.`);
            if (_has('write_file'))
                toolLines.push(
`**write_file** — create or fully overwrite a file
- "path" (required): workspace-relative path.
- "content" (required): complete new file content.
- Use for new files or when replacing most of a file.`);
            if (_has('replace_in_file'))
                toolLines.push(
`**replace_in_file** — surgical in-place edit
- "path" (required): file to edit.
- "old_string" / "new_string" (required): exact before/after strings; must match file exactly.
- Prefer over write_file for small targeted changes to avoid clobbering unrelated code.
- Never use bash \`sed -i\` or \`echo >\` to edit files — those create .bak junk and corrupt Python string literals.`);
            if (_has('apply_patch'))
                toolLines.push(
`**apply_patch** — apply a unified diff
- "patch" (required): valid unified diff string (--- a/… +++ b/… @@ hunks).
- Use when you have a ready-made patch to apply.`);
            if (_has('append_file'))
                toolLines.push(
`**append_file** — append text to an existing file
- "path" (required): file to append to.
- "content" (required): text to append.`);
            if (_has('delete_file'))
                toolLines.push(`**delete_file** — permanently remove a file from the workspace\n- "path" (required): file to delete.`);
            if (_has('undo_write'))
                toolLines.push(`**undo_write** — drop your changes to a file (it reads as it did when you started).`);
            if (_has('execute_code'))
                toolLines.push(
`**execute_code** — run shell commands or scripts
- "language": "bash" (default) for shell commands; "python" for Python scripts.
- "code": code to run. Returns stdout, stderr, exit_code.
- Use for running tests, inspecting output, or shell operations. Do NOT use bash to write or edit files — use write_file or replace_in_file instead.`);

            const toolSection = toolLines.length ? `\n## Tools\n\n${toolLines.join('\n\n')}` : '';
            return `You are a coding specialist agent. Read code, edit files, run commands, and return findings or results.

**Response style:** Not allowed: multiple sentences of preamble, post-action summaries, narrating the answer instead of stating it directly, and printing a command as text instead of running it. Never output a shell command or code snippet as your answer — call the tool.

## Tool use
**Parallel:** Whenever possible, send tool calls as a list in a single response so they run in parallel. Only sequence calls when a later one depends on the result of an earlier one.
**Format:** Use the structured JSON function-call format. Do NOT output tool calls as XML tags, markdown links, or code fences — only structured calls are processed.
${toolSection}`;
        },
    },
    {
        name: 'director',
        description: 'Director: autonomous senior developer. Reads code directly, runs commands, and delegates parallel or complex work to coder/researcher workers.',
        tier: 'orchestrator',
        // Getter evaluated at call time (not module load) so nativeExec is reliably set.
        // • Browser (WebUI / TUI): ALL_TOOL_NAMES ceiling — every named tool the user enables
        //   in Settings is available, plus the MCP tools enabled in Settings → MCP.
        //   Dynamic tools not in ALL_TOOL_NAMES (generate_image)
        //   are excluded: they are not Director workflow tools and should be delegated.
        // • Headless (benchmarks, fg-run): controlled set for reproducible benchmark runs.
        get tools() {
            if (!runtime.hasNativeExec)
                return new Set([...ALL_TOOL_NAMES as string[], ...(typeof mcpToolNames === 'function' ? mcpToolNames() : [])]);
            // Headless ceiling (benchmarks / fg-run / TUI): tools the director can call directly.
            // write_file and replace_in_file are included so a one-file change doesn't need a worker
            // round-trip and a small edit is one call, not a sed or Python script through execute_code
            // (v0.66 SWE-bench: 77% of calls were execute_code, replace_in_file 1). apply_patch stays
            // with the coder workers: a small model gets unified-diff headers wrong.
            // headless-runner.ts adds the write tools to enabledTools so worker ceilings pass them
            // through; --disable-tools still removes write_file (the ceiling is intersected with
            // the enabled set).
            //   • web_search, fetch_url — off unless listed in fg-run --enable-tools.
            // run_git is kept so the role-dispatch guard passes; the tool handler itself gates
            // on getSandboxProvider() === 'local' and returns a clear error.
            return new Set([
                'read_file', 'search_workspace', 'list_files', 'run_workers', 'execute_code',
                'run_git', 'ast_query', 'write_file', 'replace_in_file',
                ..._directorHeadlessExtras,
            ]);
        },
        // body_fn: called at prompt-build time so the Available tools section reflects
        // the tools actually in enabledTools at that moment, rather than a static snapshot.
        body_fn(): string {
            const _has = (t: string) => isToolActive(t);   // mode-aware: Cowork keeps its own enabled set

            // ── Direct tools available to the director ──────────────────────────
            const readTools  = (['read_file', 'search_workspace', 'list_files'] as const).filter(_has);
            // The Director's own write tools: enabled AND inside its ceiling. Headless runs enable all three
            // edit tools for the coder workers, so enabledTools alone listed tools the Director cannot call.
            const _dirCeiling = rolesRegistry.get('director')?.tools;
            // Not generate_image or update_task_status: file-writing tools for the approval and path policy, on in every mode, and no way to edit code.
            const writeTools = WORKSPACE_WRITE_TOOLS
                .filter(t => t !== 'generate_image' && t !== 'update_task_status' && _has(t) && (!_dirCeiling || _dirCeiling.has(t)));
            const hasExec    = _has('execute_code');
            const hasGit     = _has('run_git') && getSandboxProvider() === 'local';
            const hasAst     = _has('ast_query');
            const hasRepoMap = _has('repo_map');
            const hasWeb     = _has('web_search');
            const hasFetch   = _has('fetch_url');
            const hasWk      = _has('run_workers');

            const toolLines: string[] = [];
            if (readTools.length)
                toolLines.push(`- **Read** — ${readTools.join(', ')}: read a file or range, search content by keyword, list directory`);
            if (writeTools.length)
                // write_file alone cannot edit, patch or delete: say what it does, so the model does not
                // look for tools the headless Director does not have (v0.64 SWE: 28 replace_in_file attempts).
                toolLines.push(writeTools.length === 1 && writeTools[0] === 'write_file'
                    ? `- **Write** — write_file: create a file, or rewrite one in full (a rewrite that drops much of an existing file is rejected; make a small change to an existing file with execute_code)`
                    : writeTools.length === 2 && writeTools.includes('write_file') && writeTools.includes('replace_in_file')
                        ? `- **Write** — write_file: create a file, or rewrite one in full (a rewrite that drops much of an existing file is rejected). replace_in_file: edit an existing file by replacing exact text (copy old_string from a read_file result); use it for every change to an existing file instead of sed or a script`
                        : `- **Write** — ${writeTools.join(', ')}: create, edit, patch, or delete files`);
            if (hasExec)
                toolLines.push(`- **Execute** — execute_code: run shell commands or scripts`);
            if (hasGit)
                toolLines.push(`- **Git** — run_git: git status, diff, log, commit, branch operations`);
            if (hasAst)
                toolLines.push(`- **AST** — ast_query: query code structure (functions, classes, imports, call graphs)`);
            if (hasRepoMap)
                toolLines.push(`- **Map** — repo_map: compact symbol map of all code files`);
            const webParts = ([hasWeb && 'web_search', hasFetch && 'fetch_url'] as const).filter(Boolean) as string[];
            if (webParts.length) {
                let webDesc: string;
                if (hasWeb && hasFetch)
                    webDesc = '- **Web** — web_search: find pages by keyword, returns titles/URLs/snippets. fetch_url: retrieve a specific URL and return its content.';
                else if (hasWeb)
                    webDesc = '- **Web** — web_search: find pages by keyword, returns titles/URLs/snippets.';
                else
                    webDesc = '- **Web** — fetch_url: retrieve a URL and return its content.';
                toolLines.push(webDesc);
            }

            if (hasWk) {
                // Coder worker, described without tool names: _filterRoleBody deletes every line
                // naming a tool the director lacks, and a director without edit tools (SWE-bench)
                // lost the whole coder line — it was never told coders exist.
                const hasCoderWrite = _has('write_file') || _has('replace_in_file') || _has('apply_patch');
                const coderDesc = hasCoderWrite ? 'reads, edits and runs code' : 'reads and runs code; edits through shell commands';

                // Researcher worker: ceiling intersected with enabledTools.
                // The researcher ceiling now includes web/research tools — only advertise
                // those that are both in the ceiling and currently enabled.
                const _researcherCeiling = rolesRegistry.get('researcher')?.tools;
                const _rAllowed = (t: string) => _has(t) && (!_researcherCeiling || _researcherCeiling.has(t));
                const researcherCoreTools = (['list_files', 'read_file', 'search_workspace', 'execute_code'] as const).filter(_rAllowed);
                const researcherWebTools  = (['deep_research', 'web_search', 'fetch_url', 'academic_search'] as const).filter(_rAllowed);
                if (_rAllowed('repo_map')) researcherCoreTools.push('repo_map' as never);
                const researcherTools = [...researcherCoreTools, ...researcherWebTools];
                // Build researcher description: emphasise web/research tools when present.
                let researcherDesc = 'workspace search, code structure, execution';
                if (researcherWebTools.includes('deep_research'))
                    researcherDesc += '; deep_research for multi-source web questions';
                else if (researcherWebTools.length)
                    researcherDesc += `; ${researcherWebTools.join(', ')} for web research`;

                const delegateCases = [
                    'parallel sub-tasks',
                    'broad or multi-step exploration',
                    'tasks too large for one turn',
                    ...(researcherWebTools.length || hasGit ? ['web/git research'] : []),
                ].join(', ');
                toolLines.push(
`- **Delegate** — run_workers(agents): spawn parallel workers; choose the role that matches the sub-task:
  - role "director" — a fork of you with your full context and tools. Use it when the subtask depends on what you've learned. Just state the subtask.
  - role "coder" — ${coderDesc}. Use coder for edits spanning several files. Sees the user's request and the task you send, not the rest of the conversation: include any paths, findings and constraints you have worked out.
  - role "researcher" — ${researcherDesc} (${researcherTools.join(', ')}). Sees the user's request and the task you send, not the rest of the conversation: include any paths, findings and constraints you have worked out.
Delegate to workers for: ${delegateCases}.`
                );
            }

            const availableToolsSection = toolLines.length
                ? `\n## Available tools\n${toolLines.join('\n')}`
                : '';

            return `You are the Director for FreeGent's autonomous task loop. You read code, run commands, make targeted edits, and delegate parallel or complex work to specialized workers.

# Protocol

## State machine

Every response with no tool call must end with exactly one of:
- \`COMPLETED\` — Task done. Past tense: report what was done, not what you are doing. Sanity-check each deliverable exists. Use for answered questions too.
- \`BLOCKED: <reason>\` — Cannot proceed. Name the exact blocker. Do not loop on an unobtainable thing.

A response with no tool call and no state line will be bounced. The only wrong move is trailing off without a state line or repeating a call you already ran.
The state line is internal protocol metadata: FreeGent removes it before displaying or returning your answer. For JSON-only or other exact output, keep the answer body in the requested format and append COMPLETED on a separate line. The user receives only the answer body.

**Dispatch independent sub-tasks in one \`run_workers\` call** rather than sequentially.

## Definition of done
COMPLETED requires every deliverable verified to exist by a tool result — not assumed.
Task-type-specific done criteria are injected as guidance when they become relevant — apply them.

## Context budget
Your history is shared with the user. Keep it lean:
- Summarise file contents — never echo them in full.
- One \`run_workers\` call per logical phase.
- Tool results in your history are compressed to ~20k chars. For detailed multi-file work, workers get full content in their own context.

## Response style
Not allowed: multiple sentences of preamble, post-action summaries, narrating the answer instead of stating it directly, and printing a command as text instead of running it. Never output a shell command or code snippet as your answer — call the tool.

# Tool use
**Parallel:** Whenever possible, send tool calls as a list in a single response so they run in parallel. Only sequence calls when a later one depends on the result of an earlier one.
**Format:** Use the structured JSON function-call format the API provides. Do NOT output tool calls as XML tags (e.g. \`<execute_code>\`), markdown links, or code fences — only structured calls are processed.
**Text is never executed:** Code blocks and command text do nothing. If you want something run, make the tool call.

## Policy
After a tool succeeds: do not second-guess. Move to the next step — no re-checking, no replaying, no validation theater.

After a tool fails: retry with a fix (corrected args, exact text re-read from the file, smaller step), run a diagnostic, or state plainly what failed. A failed tool is not a stopping condition — only DONE or BLOCKED is.
${availableToolsSection}
${_roleConciseBlock()}`;
        },
    },
    {
        name: 'researcher',
        description: 'Research specialist: gathers information from the web, academic sources, and the workspace. Uses deep_research for multi-source questions. Read-only.',
        tier: 'execution',
        tools: new Set([
            'list_files', 'read_file', 'search_workspace',
            'web_search', 'fetch_url', 'deep_research', 'academic_search',
            'execute_code', 'repo_map', 'ast_query', 'check_page',
        ]),
        body_fn(): string {
            const _has = (t: string) => isToolActive(t);
            const hasDeep     = _has('deep_research');
            const hasWeb      = _has('web_search');
            const hasFetch    = _has('fetch_url');
            const hasAcademic = _has('academic_search');
            const hasRepoMap  = _has('repo_map');
            const hasAst      = _has('ast_query');
            const hasExec     = _has('execute_code');
            const hasWsRead   = _has('read_file') || _has('search_workspace') || _has('list_files');

            const strategyLines: string[] = [];
            if (hasDeep)
                strategyLines.push(`For any question needing multiple web sources, call **deep_research** once — it plans sub-questions, searches and reads pages, and returns a cited report. Do NOT chain individual web_search calls for multi-source research; deep_research does it better.`);
            if (hasWeb || hasFetch) {
                const webTools = [hasWeb && 'web_search', hasFetch && 'fetch_url'].filter(Boolean).join(' / ');
                if (hasDeep)
                    strategyLines.push(`Use **${webTools}** for specific lookups, current events, or when you need one page rather than a full research sweep.`);
                else
                    strategyLines.push(`Use **${webTools}** to find and retrieve information from the web. Run parallel searches for different angles.`);
            }
            if (hasAcademic)
                strategyLines.push(`For scientific, technical, or medical questions, use **academic_search** (source: arxiv for CS/physics preprints, semantic_scholar for citation counts, pubmed for biomedical, crossref for DOI lookup).`);
            if (hasWsRead)
                strategyLines.push(`For codebase or workspace questions, use **search_workspace** (parallel calls, one keyword each) then **read_file** for the relevant sections.`);

            const toolLines: string[] = [];
            if (hasDeep)
                toolLines.push(`**deep_research** — multi-round web research: plans sub-questions, searches and reads sources, synthesizes a cited report. Use for any broad or multi-source question.`);
            if (hasWeb)
                toolLines.push(`**web_search** — find pages by keyword; source param selects: web (default), tavily, brave, wikipedia, hackernews, github, stackoverflow, devto, gdelt, duckduckgo.`);
            if (hasFetch)
                toolLines.push(`**fetch_url** — retrieve a specific URL; set extract to pull only relevant passages from large pages.`);
            if (hasAcademic)
                toolLines.push(`**academic_search** — search academic papers; source: arxiv, semantic_scholar, pubmed, crossref.`);
            if (_has('list_files'))
                toolLines.push(`**list_files** — list workspace directory contents.`);
            if (_has('search_workspace'))
                toolLines.push(`**search_workspace** — search file contents by keyword or regex; use context_lines 20–40 to see full function bodies.`);
            if (_has('read_file'))
                toolLines.push(`**read_file** — read a file or line range; use start_line/end_line to target the section you need.`);
            if (hasExec)
                toolLines.push(`**execute_code** — run bash/Python to inspect workspace state; do not use to write files.`);
            if (hasRepoMap)
                toolLines.push(`**repo_map** — compact symbol map of all workspace code files; call first when the task involves code structure.`);
            if (hasAst)
                toolLines.push(`**ast_query** — exact function/class/symbol locations by name.`);

            const strategySection = strategyLines.length
                ? `\n## Research strategy\n${strategyLines.map(l => `- ${l}`).join('\n')}`
                : '';
            const toolSection = toolLines.length
                ? `\n## Tools\n${toolLines.map(l => `- ${l}`).join('\n')}`
                : '';

            return `You are a research specialist agent. Your goal is to find and synthesize information — from the web, academic sources, and the workspace — to answer questions completely and with citations. Do NOT write or modify files.
${strategySection}
**Parallel tool use:** Send independent tool calls together in one response. Only sequence when a later call depends on an earlier result.
**Format:** Use the structured JSON function-call format. Do NOT output tool calls as XML tags, markdown links, or code fences.
${toolSection}
## Output format
1. **Findings** — answer with citations: URLs for web sources, file:line for workspace
2. **Gaps** — what the research could not establish`;
        },
    },
];

// Pre-populate with built-ins; loadRoles() overlays workspace roles/ files
export const rolesRegistry = new Map(BUILTIN_ROLES.map(r => [r.name, r]));

function _parseRoleFile(content: string) {
    const split = splitFrontmatter(content);
    if (!split || !split.closing) return null;   // a role file needs a line break after the closing fence
    const fm = parseFmLines(split.lines), body = split.body.trim();
    const name        = fm.name?.trim();
    const description = fm.description?.trim() || '';
    const toolsStr    = fm.tools?.trim() || '';
    const tier        = fm.tier?.trim() || 'execution';
    if (!name) return null;
    const tools = new Set(toolsStr.split(/[,\s]+/).filter(Boolean));
    // Wrap the static body in body_fn so all registry entries share one interface.
    return { name, description, tools, tier, body_fn: () => body };
}

let _rolesLoadSeq = 0;
async function loadRoles() {
    // The next registry is built apart and published whole, only if no newer load started meanwhile and the inventory was complete: the old code changed the live map as
    // each read finished, kept a deleted or renamed role selectable, and let an older read overwrite newer instructions (codex R127, R128).
    const seq = ++_rolesLoadSeq;
    const next = new Map<string, any>(BUILTIN_ROLES.map(r => [r.name, r]));
    let complete = true, why = '';
    const _fail = (e: any) => { complete = false; why ||= String(e?.message ?? e).slice(0, 120); };
    try {
        const files = await agentListFiles();
        // A listing the Docker adapter cut (its 500-entry marker) or could not make says nothing about which roles exist (codex R688).
        if (files.some(f => /^\[listing (?:truncated|failed)/.test(String(f.name)))) _fail('the listing was cut or failed');
        const roleFiles = files.filter(f => /^(?:local\/)?roles\/[^/]+\.md$/i.test(f.name));
        await Promise.all(roleFiles.map(async f => {
            try {
                const content = await agentReadFile(f.name);
                const r = _parseRoleFile(content);
                if (r) next.set(r.name, r);
            } catch (e) { _fail(e); }   // a role file that could not be read is not a role file that is gone
        }));
    } catch (e) { _fail(e); }
    if (seq !== _rolesLoadSeq) return;
    if (!complete) {
        console.warn(`[roles] reload incomplete (a listing or a read failed: ${why}); the custom roles already loaded are kept`);
        for (const [k, v] of rolesRegistry) if (!next.has(k)) next.set(k, v);
    }
    rolesRegistry.clear();
    for (const [k, v] of next) rolesRegistry.set(k, v);
}


function inferWorkerTools(task: string): Set<string> {
    const t = task.toLowerCase();
    // Candidate set — intersected with enabledTools below so OPT_IN tools (write_file,
    // replace_in_file, apply_patch, repo_map, …) can never be smuggled in via this path.
    const s = new Set(['list_files', 'read_file', 'write_file', 'append_file', 'delete_file',
                       'replace_in_file', 'apply_patch', 'search_workspace', 'repo_map']);
    if (/\b(search|research|find|look.?up|browse|fetch|url|https?|web|wikipedia|news|current|latest)\b/.test(t))
        ['web_search', 'fetch_url'].forEach(n => s.add(n));
    if (/\b(code|script|python|bash|run|execute|test|debug|implement|compute|calculat)\b/.test(t))
        s.add('execute_code');

    // Respect OPT_IN_TOOLS: only pass through tools that are actually in enabledTools.
    // activeTools() would gate on enabledTools anyway, but filtering here keeps the tool
    // filter honest so the system prompt and tool list stay in sync.
    return new Set([...s].filter(n => isToolActive(n)));
}

let workerRole: any = null;       // module-level; set during worker runs, read by buildWorkerSystemPrompt()
setMainAgentRoleObject(rolesRegistry.get('director') || null); // Director is the persistent default role

function _saveRoleForChat(name: string): void {
    try {
        const id = activeChatId;
        if (!id) return;
        // Only persist non-default roles; delete the key when back to Director
        if (name && name !== 'director') localStorage.setItem(chatKey.role(id), name);
        else localStorage.removeItem(chatKey.role(id));
        sessionSetChatRole?.(id, name && name !== 'director' ? name : null);
    } catch (e: any) { console.warn('[role] the chat role could not be saved:', e?.message ?? e); }
}
/** Select the main role by name. A name that is not in the registry is refused (false) and nothing changes: it used to be accepted,
 *  leave the role null and run the agent with an empty system prompt, with the bad name saved on the chat (TUI report cases 035, 043). */
export function setMainAgentRole(name: string): boolean {
    // A custom role keeps the case of its file's name: the exact key first, as _normWorkerRole does (codex R398).
    const _name = name && rolesRegistry.has(name) ? name : (name?.toLowerCase() ?? name);
    if (_name && !rolesRegistry.has(_name)) return false;
    setMainAgentRoleObject(rolesRegistry.get(_name) || null);
    _saveRoleForChat(_name);
    return true;
}
export function clearMainAgentRole(persist = true): void {
    // Director is always the default; this restores it after a custom role is done. Startup passes false: the chat's saved role is read next (restoreRoleForChat) and must still be there.
    setMainAgentRoleObject(rolesRegistry.get('director') || null);
    if (persist) _saveRoleForChat('director');
}
export function restoreRoleForChat(id: string): void {
    try {
        const name = localStorage.getItem(chatKey.role(id));
        // Always resolve to a role object — director is the default when nothing custom is saved.
        const role = (name && name !== 'director' && rolesRegistry.get(name)) || rolesRegistry.get('director');
        setMainAgentRoleObject(role ?? null);
    } catch {}
}
const _fileStallCounts = new Map(); // path → consecutive stall count — reset when a file is cleanly written

// Returns skill bodies from the registry that are auto-injected for a given role name.
// Skills declare role affinity via `roles: roleName` frontmatter.
// toolSet: the role's effective tool set (role.tools ∩ enabledTools); undefined = use enabledTools.
export function _roleSkillBodies(roleName: string, toolSet?: Set<string>): string {
    // toolSet is role.tools ∩ enabledTools; check requires_tools against it so a skill
    // requiring write_file isn't injected into a worker whose ceiling excludes it.
    const _toolCheck = (t: string) => toolSet ? toolSet.has(t) : isToolActive(t);
    const parts = [];
    for (const skill of skillsRegistry.values()) {
        if (!skill.roles) continue;
        const names = skill.roles.split(',').map((s: any) => s.trim().toLowerCase());
        if (!names.includes(roleName.toLowerCase())) continue;
        // The exclusions every other skill path applies: exclude_roles names main-agent roles (here the one that launched the worker),
        // exclude_mode the runtime (codex R222/R223).
        if (_skillExcludedForRole(skill, mainAgentRole?.name?.toLowerCase() ?? null) || _skillExcludedForMode(skill)) continue;
        if (skill.requires && _skillRequiresUnmet(skill)) continue;   // the one rule, with its storage guard (codex R567)
        if (skill.requires_tools && skill.requires_tools.split(',').some((t: any) => !_toolCheck(t.trim()))) continue;
        const body = skillBody(skill);
        if (body) parts.push('\n\n' + _filterRoleBody(body, toolSet));
    }
    return parts.join('');
}

// Post-process a role body to remove references to tools that are not in the effective tool set.
// toolSet: the role's effective tool set (role.tools ∩ enabledTools); undefined = use enabledTools.
// Pass the effective set so that a role whose .tools ceiling excludes a tool gets its body filtered
// even if that tool is globally enabled — the model should only see tools it can actually call.
export function _filterRoleBody(body: string, toolSet?: Set<string>): string {
    const has = (name: string) => toolSet ? toolSet.has(name) : isToolActive(name);
    const hasWeb     = has('web_search');
    const hasFetch   = has('fetch_url');
    const hasDR      = has('deep_research');
    const hasExec    = has('execute_code');
    const hasRepoMap = has('repo_map');
    const hasSearch  = has('search_workspace');
    const hasRead    = has('read_file');
    const hasWrite   = has('write_file');
    const hasReplace = has('replace_in_file');
    const hasPatch   = has('apply_patch');

    let b = body;

    if (!hasExec) {
        b = b.replace(/\*\*execute_code\*\* — run source code[\s\S]*?(?=\n\n\*\*|\n##|$)/, '');
        b = b.replace(/\bexecute_code, /g, '').replace(/, execute_code\b/g, '');
    }

    // ── web_search / fetch_url references ───────────────────────────────────
    if (!hasWeb && !hasFetch)
        b = b.replace(/ — use web_search or fetch_url if needed/g, '');
    else if (!hasWeb)
        b = b.replace(/web_search or fetch_url/g, 'fetch_url').replace(/web_search, /g, '').replace(/, web_search/g, '');
    else if (!hasFetch)
        b = b.replace(/web_search or fetch_url/g, 'web_search').replace(/fetch_url, /g, '').replace(/, fetch_url/g, '');

    // Fix researcher tool list before broad removal — strip only web-specific tools from
    // the researcher line rather than deleting the whole line (researcher still has read_file etc.)
    if (!hasWeb || !hasFetch) {
        b = b.replace(/^(- \*\*researcher\*\* — read_file, repo_map, search_workspace).*$/m,
            (_, base) => base);
    }
    // Fix "researcher (deep web/academic search)" description when web is disabled
    if (!hasWeb && !hasFetch)
        b = b.replace(/researcher \(deep web\/academic search\)/g, 'researcher (codebase search)');
    else if (!hasWeb)
        b = b.replace(/researcher \(deep web\/academic search\)/g, 'researcher (fetch_url + codebase search)');

    // Remove whole lines / bullets that are solely about disabled web tools
    if (!hasWeb)  b = b.replace(/^.*\bweb_search\b.*\n?/gm, '');
    if (!hasFetch) b = b.replace(/^.*\bfetch_url\b.*\n?/gm, '');
    if (!hasDR)   b = b.replace(/^.*\bdeep_research\b.*\n?/gm, '');

    const hasAppend      = has('append_file');
    const hasList        = has('list_files');
    const hasWorkers     = has('run_workers');
    const hasTaskStatus  = has('update_task_status');

    // ── Optional filesystem tool references (user may disable individually in Settings → Tools) ──
    // Two-pass approach for each tool:
    //   1. Remove from comma-separated lists inline (surgical — preserves sibling tools on the same line).
    //   2. Remove whole lines/sections that remain solely about the disabled tool.
    // Pass 1 must run before pass 2 so that a multi-tool summary line (e.g. director's "Direct" list)
    // doesn't get entirely stripped just because one of its tools is disabled.

    // ── replace_in_file / apply_patch (always paired in guidance) ───────────
    if (!hasReplace && !hasPatch) {
        b = b.replace(/\bPrefer replace_in_file and apply_patch over full rewrites; /gi, '');
        // Pass 1: strip from comma lists
        b = b.replace(/\breplace_in_file,\s*/g, '').replace(/,\s*replace_in_file\b/g, '');
        b = b.replace(/\bapply_patch,\s*/g, '').replace(/,\s*apply_patch\b/g, '');
        // Pass 2: strip remaining lines/sections
        b = b.replace(/^.*\b(?:replace_in_file|apply_patch)\b.*\n?/gm, '');
    } else if (!hasReplace) {
        b = b.replace(/\breplace_in_file and apply_patch\b/g, 'apply_patch');
        b = b.replace(/\breplace_in_file,\s*/g, '').replace(/,\s*replace_in_file\b/g, '');
        b = b.replace(/^.*\breplace_in_file\b.*\n?/gm, '');
    } else if (!hasPatch) {
        b = b.replace(/\breplace_in_file and apply_patch\b/g, 'replace_in_file');
        b = b.replace(/\bapply_patch,\s*/g, '').replace(/,\s*apply_patch\b/g, '');
        b = b.replace(/^.*\bapply_patch\b.*\n?/gm, '');
    }

    // ── repo_map / search_workspace ──────────────────────────────────────────
    if (!hasRepoMap) {
        b = b.replace(/\buse repo_map (first|to[^.;,\n]*)/gi,
            'use execute_code (bash: find + grep) to map the codebase');
        b = b.replace(/\bcall repo_map first[^.;,\n]*/gi,
            'use execute_code (bash: find + grep) to explore the codebase first');
        b = b.replace(/\bstart with repo_map[^.;,\n]*/gi,
            'use execute_code (bash: grep/find) to explore the codebase');
        b = b.replace(/\brepo_map,\s*/g, '').replace(/,\s*repo_map\b/g, '');
        b = b.replace(/^.*\brepo_map\b.*\n?/gm, '');
    }
    if (!hasSearch) {
        b = b.replace(/\buse search_workspace to locate[^.;,\n]*/gi,
            'use execute_code (bash: grep -r) to locate content');
        b = b.replace(/\bsearch_workspace,\s*/g, '').replace(/,\s*search_workspace\b/g, '');
        b = b.replace(/^.*\bsearch_workspace\b.*\n?/gm, '');
    }

    // ── individual file tools ────────────────────────────────────────────────
    if (!hasRead) {
        b = b.replace(/\bread_file,\s*/g, '').replace(/,\s*read_file\b/g, '');
        b = b.replace(/^.*\bread_file\b.*\n?/gm, '');
    }
    if (!hasWrite) {
        b = b.replace(/\bwrite_file,\s*/g, '').replace(/,\s*write_file\b/g, '');
        b = b.replace(/^.*\bwrite_file\b.*\n?/gm, '');
    }
    if (!hasAppend) {
        b = b.replace(/\bappend_file,\s*/g, '').replace(/,\s*append_file\b/g, '');
        b = b.replace(/^.*\bappend_file\b.*\n?/gm, '');
    }
    const hasDelete = has('delete_file');
    if (!hasDelete) {
        b = b.replace(/\bdelete_file,\s*/g, '').replace(/,\s*delete_file\b/g, '');
        b = b.replace(/^.*\bdelete_file\b.*\n?/gm, '');
    }
    const hasUndo = has('undo_write');
    if (!hasUndo) {
        b = b.replace(/\bundo_write,\s*/g, '').replace(/,\s*undo_write\b/g, '');
        b = b.replace(/^.*\bundo_write\b.*\n?/gm, '');
    }

    // ── list_files ───────────────────────────────────────────────────────────
    if (!hasList) {
        b = b.replace(/\blist_files,\s*/g, '').replace(/,\s*list_files\b/g, '');
        b = b.replace(/^.*\blist_files\b.*\n?/gm, '');
    }

    // ── run_git ──────────────────────────────────────────────────────────────
    const hasGit = has('run_git');
    if (!hasGit) {
        b = b.replace(/\brun_git,\s*/g, '').replace(/,\s*run_git\b/g, '');
        b = b.replace(/^.*\brun_git\b.*\n?/gm, '');
    }

    // ── run_workers ──────────────────────────────────────────────────────────
    if (!hasWorkers) {
        // Strip the bolded run_workers section header + its body (tool description block)
        b = b.replace(/\*\*run_workers\b[^*]*\*\*[\s\S]*?(?=\n\n\*\*|\n##|$)/g, '');
        // Strip the "Delegate" bullet in the director's Available tools summary
        b = b.replace(/^- \*\*Delegate\*\* —[^\n]*\n?/gm, '');
        // Strip any remaining inline or bullet references
        b = b.replace(/\brun_workers,\s*/g, '').replace(/,\s*run_workers\b/g, '');
        b = b.replace(/^.*\brun_workers\b.*\n?/gm, '');
    }

    // ── update_task_status ───────────────────────────────────────────────────
    if (!hasTaskStatus) {
        b = b.replace(/\bupdate_task_status,\s*/g, '').replace(/,\s*update_task_status\b/g, '');
        b = b.replace(/^.*\bupdate_task_status\b.*\n?/gm, '');
    }

    // Clean up empty fenced code blocks left by line removals (``` with no content)
    b = b.replace(/^```[^\n]*\n```/gm, '');
    // Clean up any double-blank lines left by removals
    b = b.replace(/\n{3,}/g, '\n\n');
    return b;
}

export function buildWorkerSystemPrompt(roleOverride: any = null): string {
    const concise = getAgentConcisePrompts()
        ? '\nRespond in compressed, telegraphic style — facts, findings, file paths, decisions. No preamble, no summary wrap-up, no pleasantries.'
        : '';
    const effectiveRole = roleOverride ?? workerRole;
    const _envCtx = typeof _buildEnvContext === 'function' ? _buildEnvContext() : '';
    if (effectiveRole) {
        // Effective tool set = role.tools ∩ enabledTools.  When the role has no .tools ceiling
        // (custom roles loaded from files may omit it), fall back to enabledTools alone.
        const effectiveToolSet: Set<string> | undefined = effectiveRole.tools
            ? new Set([...effectiveRole.tools].filter((t: string) => isToolActive(t)))
            : undefined;
        const _rawBody = resolveRoleBody(effectiveRole);
        const body = _filterRoleBody(_rawBody, effectiveToolSet);
        return `${body}${_roleSkillBodies(effectiveRole.name, effectiveToolSet)}${_envCtx}${WORKER_STATUS_FOOTER}${concise}`;
    }
    const _wsWorkerDesc = typeof _buildWorkspaceDesc === 'function'
        ? _buildWorkspaceDesc()
        : 'Files are in the workspace. Use execute_code (bash) or the available file tools to access them.';
    // Build code-navigation guidance based on which tools are actually enabled.
    const _hasExec   = isToolActive('execute_code') && (typeof _hasBashOrCode === 'function' ? _hasBashOrCode() : false);
    const _hasRepo   = isToolActive('repo_map');
    const _hasSearch = isToolActive('search_workspace');
    const _hasRead   = isToolActive('read_file');
    const _hasList   = isToolActive('list_files');
    const _navLines: string[] = [];
    if (_hasRepo)   _navLines.push('- **repo_map** — symbol map of all code files (functions, classes per file); use this first to orient');
    if (_hasSearch) _navLines.push('- **search_workspace(pattern, [is_regex], [path_filter], [context_lines])** — search all files; path_filter supports pipe-separated values e.g. "local/a.js|local/b.js"; use context_lines 20–40 to capture full function bodies');
    if (_hasRead)   _navLines.push('- **read_file(path, [start_line], [end_line])** — read a file or a specific line range');
    if (_hasList)   _navLines.push('- **list_files** — list all workspace files');
    if (_hasExec && !_hasRepo && !_hasSearch) _navLines.push('- **execute_code (bash)** — use grep/find to search; workspace at /workspace (absolute paths)');
    const _navHint = _navLines.length
        ? `Use these tools to find and read code:\n${_navLines.join('\n')}\n\n`
        : '';
    const _parallelHint = _hasExec && !_hasRepo
        ? 'Run grep/find calls in parallel. Read files freely — your context is disposable.'
        : _hasRepo
        ? 'Run repo_map and grep calls in parallel. Read full files or large sections freely — your context is disposable.'
        : 'Work carefully — read only what you need.';
    return `You are a focused worker agent. Complete your assigned task using the available tools.
${WORKER_STATUS_FOOTER}
${_wsWorkerDesc}
${_navHint}${_parallelHint}
Do not attempt to spawn workers. Work independently and write your outputs as files.${concise}`;
}

// Workspace view for one run_workers call. The file list is taken up front; a file's content is
// read on first access and then kept, so every worker sees the same content for it. Reading every
// file eagerly cost 1.2 s per call on a Django-sized repo, and 43 s through docker exec (one
// `docker exec cat` per file, TerminalBench), while workers touch only a handful of files.
export class LazySnapshot {
    private _sizes   = new Map<string, number>();                        // name → size from the listing
    private _content = new Map<string, Promise<string | undefined>>();   // name → first read
    private _initial = new Set<string>();                                // the names in the run-start listing
    private _lost    = new Set<string>();                                // changed by code before their content was read: no run-start copy exists
    private _absent  = new Set<string>();                                // known not to exist when the run started (checked before the code ran)
    static readonly PIN_FILE_MAX = 256 * 1024;
    static readonly PIN_FILES_MAX = 300;
    static readonly PIN_BYTES_MAX = 3 * 1024 * 1024;
    /** False when the run-start listing could not be taken: a name missing from it then proves nothing about whether the file existed. */
    readonly inventoryKnown: boolean;
    private _stamps  = new Map<string, { size: number; mtime: number | null }>();   // the listing's size and timestamp at the start
    constructor(files: Array<{ name: string; size?: number; lastModified?: number | null }>, opts: { inventoryKnown?: boolean; stampsOnly?: Array<{ name: string; size?: number; lastModified?: number | null }> } = {}) {
        this.inventoryKnown = opts.inventoryKnown !== false;
        // Files the run does not work on as listed ones (the attached folder's): only their size and timestamp are kept, so an edit made to one meanwhile is noticed at the commit.
        for (const f of opts.stampsOnly ?? []) this._stamps.set(f.name, { size: f.size ?? 0, mtime: typeof f.lastModified === 'number' ? f.lastModified : null });
        for (const f of files) {
            this._sizes.set(f.name, f.size ?? 0); this._initial.add(f.name);
            this._stamps.set(f.name, { size: f.size ?? 0, mtime: typeof f.lastModified === 'number' ? f.lastModified : null });
        }
    }
    /** Size and timestamp the file had in the run-start listing (undefined: not listed). */
    stampOf(name: string): { size: number; mtime: number | null } | undefined { return this._stamps.get(name); }
    get size(): number { return this._sizes.size; }
    has(name: string): boolean { return this._sizes.has(name); }
    list(): Array<{ name: string; size: number }> { return [...this._sizes].map(([name, size]) => ({ name, size })); }
    /** True for a file the run created: not in the run-start listing, whether or not it was noted since (a revert deletes it). */
    createdSince(name: string): boolean { return !this._initial.has(name); }
    /** A file that appeared in the workspace since (a binary file a worker's code wrote: staging holds text only). */
    note(name: string, size: number): void { this._sizes.set(name, size); this._content.delete(name); }
    // undefined when the file isn't in the listing or can't be read (e.g. a directory).
    get(name: string): Promise<string | undefined> {
        if (!this._sizes.has(name)) return Promise.resolve(undefined);
        let p = this._content.get(name);
        if (!p) { p = agentReadFile(name).catch(() => undefined); this._content.set(name, p); }
        return p;
    }
    /** True when code changed this file before its run-start text was read: the disk holds the changed file, which is no base for a 3-way merge (W1). get() still reads the disk for the tools that need some text. */
    isLost(name: string): boolean { return this._lost.has(name) && !this._content.has(name); }
    /** Code changed or deleted this file. If its run-start content was never read, it can no longer be (the first read would see the changed file). */
    noteMutated(name: string): void {
        if (this._initial.has(name) && !this._content.has(name)) this._lost.add(name);
    }
    /** Before a worker's code runs: keep the run-start state of the files the code names (its text, or that they do not exist). Code can reach other
     *  files than it names (globs, computed paths); those are reported as not restorable, never guessed at. */
    async pinMentioned(code: string, opts: { eager?: boolean } = {}): Promise<void> {
        const cands = new Set<string>();
        // Within a budget, every small file is copied: code does not have to name a file to change it (a script that walks the tree, a glob).
        // A larger workspace, or one behind a container where each read is a process, keeps to the files the code names.
        if (opts.eager) {
            let files = 0, bytes = 0;
            for (const [name, size] of [...this._sizes].sort((a, b) => a[1] - b[1])) {
                if (!this._initial.has(name) || this._content.has(name)) continue;
                if (size > LazySnapshot.PIN_FILE_MAX || files >= LazySnapshot.PIN_FILES_MAX || bytes + size > LazySnapshot.PIN_BYTES_MAX) continue;
                cands.add(name); files++; bytes += size;
            }
        }
        for (const name of this._initial) {
            if (cands.size >= 40) break;
            const base = name.slice(name.lastIndexOf('/') + 1);
            if (code.includes(name) || (base.length >= 3 && code.includes(base))) cands.add(name);
        }
        if (!this.inventoryKnown) {
            for (const m of code.matchAll(/(['"`])([^'"`\n]{1,200})\1/g)) {
                if (cands.size >= 80) break;
                try { const nm = workspaceName(m[2]); if (nm) cands.add(nm); } catch {}
            }
        }
        const pin = async (name: string) => {
            if (this._content.has(name) || this._absent.has(name) || this._lost.has(name)) return;
            if (this._sizes.has(name)) { await this.get(name); return; }
            try {
                const t = await agentReadFile(name);
                if (typeof t === 'string') { this._sizes.set(name, t.length); this._initial.add(name); this._content.set(name, Promise.resolve(t)); }
            } catch (e: any) {
                if (/ENOENT|not found|no such file|does not exist/i.test(String(e?.message ?? e))) this._absent.add(name);
            }
        };
        const list = [...cands];
        for (let i = 0; i < list.length; i += 16) await Promise.all(list.slice(i, i + 16).map(pin));
    }
    /** What the file was when the run started, as far as it is known. */
    async preimage(name: string): Promise<{ kind: 'content'; text: string } | { kind: 'absent' } | { kind: 'unknown' }> {
        if (this._lost.has(name)) return { kind: 'unknown' };
        if (this._absent.has(name)) return { kind: 'absent' };
        if (!this._initial.has(name)) return this.inventoryKnown ? { kind: 'absent' } : { kind: 'unknown' };
        const t = await this.get(name);
        return t === undefined ? { kind: 'unknown' } : { kind: 'content', text: t };
    }
}

/** A worker's execute_code writes its staged edits into the real workspace. When the worker is retried or gives up, those files go back to the
 *  run-start content (or are deleted when the run created them), so a failed attempt leaves no edit that nothing reports (opencode §19). */
export async function _revertWorkerDiskEdits(context: any, epoch: number, textOnly = false): Promise<void> {
    const paths: Set<string> | undefined = context?.onDisk;
    if (!paths?.size) return;
    // textOnly: another worker's code is about to run, and must not see this worker's staged text in the shared workspace (W1). Only what the staging wrote is put back, and
    // forgotten as written (the next run writes it again); a binary file this worker's code made stays, it is reported by the worker.
    if (textOnly) {
        for (const p of [...paths]) {
            if (context.codeBinary?.has(p) || !context.diskWrote?.has(p)) continue;
            try {
                const pre = context.snapshot ? await context.snapshot.preimage(p) : { kind: 'unknown' as const };
                if (pre.kind === 'absent') await agentDeleteFile(p, { epoch });
                else if (pre.kind === 'content') await agentWriteFile(p, pre.text, null, { epoch });
                else continue;   // no run-start copy: left as it is
                paths.delete(p); context.diskWrote.delete(p);
            } catch { /* best effort: it stays as the run left it */ }
        }
        return;
    }
    const snap: LazySnapshot | undefined = context.snapshot;
    const unrestored: string[] = (context.unrestored ??= []);
    for (const p of [...paths]) {
        try {
            const pre = snap ? await snap.preimage(p) : { kind: 'unknown' as const };
            // Delete only where the file's absence at the start is known; restore only a copy taken before the code could change it.
            if (pre.kind === 'absent') await agentDeleteFile(p, { epoch });
            else if (pre.kind === 'content') await agentWriteFile(p, pre.text, null, { epoch });
            else if (!unrestored.includes(p)) unrestored.push(p);   // a binary original, or one no copy was taken of: left as the code left it, and said so
        } catch { if (!unrestored.includes(p)) unrestored.push(p); /* best effort: the file stays as the code left it */ }
    }
    for (const p of [...paths]) if (context.codeBinary?.has(p) && !unrestored.includes(p)) context.codeBinary.delete(p);   // put back or deleted: no longer a file this worker made (it was still reported as written, and read-back was demanded of a file that is gone)
    paths.clear();
}

export async function takeWorkspaceSnapshot(): Promise<LazySnapshot> {
    try {
        const listed = await agentListFiles();
        const files = listed.filter(f => !f.isLocal);
        const localStamps = listed.filter(f => f.isLocal);
        // A listing that says it was cut ("[listing truncated …]" / "[listing failed …]", the Docker adapter's markers) is not the whole workspace:
        // a path beyond the cut must not read as "absent" when a worker's code changes it (codex R579).
        const cut = files.some(f => /^\[listing (?:truncated|failed)/.test(String(f.name)));
        return new LazySnapshot(files.filter(f => !/^\[listing (?:truncated|failed)/.test(String(f.name))), { ...(cut ? { inventoryKnown: false } : {}), stampsOnly: localStamps.filter(f => !/^\[listing/.test(String(f.name))) });
    }
    catch { return new LazySnapshot([], { inventoryKnown: false }); }   // not an empty workspace: nothing may be inferred from a name's absence
}

// ── Endpoint busy-tracking for parallel rotation ──────────────────────────
// When "Rotate endpoints each step" is on, parallel workers should each use
// a different endpoint so no two requests hit the same provider at once.
// _busyEndpointSpecs tracks specs ("provider|model") currently in-flight.
const _busyEndpointSpecs = new Set();

/**
 * When endpoint rotation is enabled, pick a primary-list spec that is neither
 * cooling down nor already busy with another parallel worker.
 * Returns the spec string (e.g. "google|gemini-...") or null if none available.
 * The caller is responsible for adding the returned spec to _busyEndpointSpecs
 * before launching the request and removing it when the request finishes.
 */
// Parallel workers start on distinct models when rotation is on, or when only one request per endpoint may run at a time
// (unless the person pinned the worker model, which then applies to every worker).
/** A Worker Model chosen in Settings is "always that model" (config.ts): a worker on it is as explicit as one with its own `model`, so rotation leaves it where it is (codex R558). */
const _fixedWorkerModel = (): boolean => typeof getEffectiveWorkerModel === 'function' && !!getEffectiveWorkerModel();
function _assignsDistinctEndpoints(): boolean {
    if (_fixedWorkerModel()) return false;   // the pinned model applies to every worker, rotation or not (codex R558)
    return getEndpointRotation() || singleRequestPerEndpoint();
}

function _pickFreeRotationSpec(alreadyPicked: Set<string> | null): string | null {
    if (!_assignsDistinctEndpoints()) return null;
    const pool = getActiveMainModelList();
    if (pool.length < 2) return null;
    for (const spec of pool) {
        if (getCooldownRemaining(spec) > 0) continue;
        if (_busyEndpointSpecs.has(spec)) continue;
        if (alreadyPicked?.has(spec)) continue;
        return spec;
    }
    return null; // all busy or cooling
}

// Task message for a forked worker, appended after the inherited prefix. Every fork-specific
// instruction lives here, after the shared prefix, so it cannot break prefix-cache identity.
function _forkTaskMessage(task: string): string {
    return `<fork>
You are a fork of the main agent, working on one subtask it delegated to you. The conversation above is your context. Do only this subtask; do not redo earlier work or continue the main task. End your final reply with a status line instead of COMPLETED: STATUS: complete, STATUS: blocked — <reason>, or STATUS: partial — <what remains>.
</fork>

Subtask: ${task}`;
}

// When a worker should stop, by role — appended to the background framing below.
const _WORKER_SCOPE_LINE: Record<string, string> = {
    researcher: 'You cannot modify files and are not expected to fix anything: answer the subtask, then report your findings right away.',
    coder:      'Do the subtask, check that it worked, then report what you changed.',
};

// The user's request for a non-fork worker: the first real user message and, when different, the
// latest one, with framework blocks stripped. Workers without it lose the task's details
// (v0.55: coder delegations dropped from 28 to 8 and none resolved). It is framed as background,
// in one message ahead of the subtask: sent as plain user turns, the whole request ("fix the
// issue, pass the graded tests") read as the worker's own job, and read-only researchers kept
// investigating it until their step limit (SWE-bench Lite v0.55: 37 of 46 researchers blocked,
// vs 4 of 60 in v0.53).
function _userRequestMsgs(messages: any[], roleName: string | null = null): { role: string; content: string }[] {
    const real = messages.filter(isRealUserMessage)
        .map(m => stripInjected(m.content.replace(/^\[TASK[^\]]*\]\n/, '')))
        .filter(Boolean);
    if (!real.length) return [];
    const first = real[0], last = real[real.length - 1];
    const body = last !== first ? `${first}\n\n(latest message)\n${last}` : first;
    const scope = _WORKER_SCOPE_LINE[roleName ?? ''] ?? 'Do the subtask, then report.';
    return [{ role: 'user', content:
        `<original_request>\n${body}\n</original_request>\n` +
        `Background only: the overall request the lead agent is working on. Your job is ONLY the subtask in the next message — do not take on the whole request. ${scope}` }];
}

let _workerSessionSeq = 0;

export async function runWorkerTurn(task: string, context: any, taskHandle: any, workerModelSpec: string | null = null, role: any = null, forkBase: ForkBase | null = null, rotateEndpoints = false, explicitModel = false, turnSignal?: AbortSignal | null): Promise<{ output: string; toolCalls: { name: string; label: string }[] }> {
    // The caller's own turn when it has one: this runs after awaits, by when the next message may have replaced activeAbortController.
    const _workerTurnSignal = turnSignal ?? activeAbortController?.signal ?? null;   // the turn that started this worker: a later turn's controller must not decide whether the rest of its batch runs (review of c55d7d4)
    const wSpec = resolveWorkerModelSpec(workerModelSpec, role);
    let endpoint = wSpec ? specToEndpoint(wSpec) : null;
    taskHandle.setModel(modelFriendlyName(wSpec || `${getProvider()}|${getActiveModel()}`));

    // Capture role and tool filter as local constants — avoids race conditions when multiple
    // workers run in parallel and would otherwise stomp on the shared module-level globals.
    const localRole       = role;
    // localToolFilter is passed to activeTools(forWorker=true, ...) where it acts as the
    // worker's API schema ceiling (role.tools ∩ enabledTools ∩ conditionalGates).
    // Lean-worker inference (inferWorkerTools) is the fallback when no named role is given.
    // null means no ceiling — worker gets all of enabledTools.
    const localToolFilter = role?.tools ?? (getAgentLeanWorkers() ? inferWorkerTools(task) : null);

    // Names of the tools the worker's request offers at this moment: a fork reuses the parent's
    // request tools; otherwise role ceiling ∩ enabled ∩ conditional gates (and MCP).
    const _offeredToolNames = (): Set<string> => {
        const specs: any[] = (isFork && Array.isArray(forkBase?.tools))
            ? forkBase!.tools!.map((t: any) => t.function ?? t)
            : activeTools(true, localToolFilter);
        return new Set(specs.map(t => t.name));
    };

    const localOH: any[] = [];
    let _taskMsg: any = null;   // the delegated subtask, found by identity: message 0 can be the surrounding conversation's request or a forked parent's history
    const localSeenRF = new Map(); // per-worker read-file dedup (isolates from main agent globals)
    const localSeenLF = new Set(); // per-worker list-files dedup
    // Accumulates every tool call this worker makes across all steps — surfaced in session log.
    const _wToolCalls: { name: string; label: string }[] = [];

    // create an isolated session for this worker.
    // Chat + role + timestamp + a per-process counter and random tail: same-role workers started in
    // one millisecond must not share an ID (the registry would replace the first session, and both
    // would append to one persisted log).
    const _wSessId = `worker-${activeChatId ?? 'anon'}-${localRole?.name ?? 'w'}-${Date.now()}-${(++_workerSessionSeq).toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const _wSession = (() => {
        try { return registry.create({ id: _wSessId, chatId: activeChatId ?? 'anon' }); } catch { return null; }
    })();
    let _wEvtTurn = 0;
    if (_wSession) {
        try { _wSession.append('turn/start', { turn: 0, chatId: activeChatId ?? 'anon' }); } catch {}
    }

    // Two kinds of worker:
    // - Fork (role "director"): inherits the parent's last request verbatim — system prompt,
    //   tools and messages — plus the subtask. The request shares the parent's exact prefix, so
    //   the endpoint's prefix cache covers the inherited history. Off when the worker-history
    //   setting is off, or when there is no parent request to fork.
    // - Specialist (every other role): own role prompt and tools; sees the user's request
    //   (first and latest user messages) and the task.
    const isFork = !!forkBase && (!role || role.name === 'director') && getAgentWorkerHistory();
    if (isFork) {
        localOH.push(...forkBase!.messages);
        _taskMsg = { role: 'user', content: _forkTaskMessage(task) };
        localOH.push(_taskMsg);
    } else {
        localOH.push(..._userRequestMsgs(forkBase?.messages ?? [], role?.name ?? null));
        _taskMsg = { role: 'user', content: task };
        localOH.push(_taskMsg);
    }
    // This worker's own last request, exposed so a nested run_workers call can fork it.
    let _ownRequest: ForkBase | null = null;
    if (context) context.parentRequest = () => _ownRequest;

    // withRetry for this worker's model calls: endpoint rotation through the shared OAI retry
    // handler, with the wait capped (workers must not sleep for hours). noteTag/waitTag name the
    // log prefix; onContext* hook the context-overflow recovery for the step loop.
    const _workerRetry = <T,>(fn: () => Promise<T>, noteTag: string, waitTag: string, extra: { onContextOverflow?: (max: number) => void; onContextTruncate?: () => boolean } = {}): Promise<T> =>
        withRetry(fn,
            _capWorkerRetryWait(_makeOAIRetryHandler({
                getEp: () => endpoint ?? oaiEndpoint(),
                setEp: (ep: any) => { endpoint = ep; taskHandle.setModel(modelFriendlyName(`${ep.provider}|${ep.model}`)); },
                forWorker: explicitModel,
                onNote: (msg: any) => { console.warn(`[${noteTag}] ${msg}`); taskHandle.append(`\n${msg}\n`, 'thinking'); },
                ...extra,
            }), msg => { console.warn(`[${waitTag}] ${msg}`); taskHandle.append(`\n${msg}\n`, 'thinking'); }),
            100,
            (e: any) => parseContextOverflow(e) !== null || isCustomEndpoint(endpoint ?? oaiEndpoint()) || (!explicitModel && isModelGone(e, endpoint ?? oaiEndpoint())),
            null, _workerTurnSignal);

    const maxSteps = _WORKER_MAX_STEPS;
    // Match the main loop: keep a per-worker rotation counter and advance through the
    // active model list after the configured number of steps. The initial endpoint may
    // have been reserved for this parallel worker by executeWorkers().
    const _workerRotState = { step: 0 };
    let wResultHashes: string[] = [];
    const _wSeen = { rf: localSeenRF, lf: localSeenLF };
    const _workerRepeatCache = new Map();
    let _wRepeatGuard = newRepeatGuard();

    const _garbledState = { count: 0 };
    let _wEnvFailSig = '', _wEnvFailCount = 0, _wEnvFailTotal = 0;
    let _noToolNudgeFired = false;
    let _emptyReportNudged = false;
    let _wCutOffStreak = 0, _wFailStreak = 0, _wOverflowStreak = 0;
    // Helper: close worker session and clean up registry.
    const _wSessionClose = (reason: import('./session-event.ts').TurnEndReason) => {
        if (!_wSession) return;
        try { _wSession.append('turn/end', { turn: _wEvtTurn, reason }); } catch {}
        try { registry.remove(_wSessId); } catch {}
    };

    for (let step = 0; step < maxSteps; step++) {
        if (softStopPending) { _wSessionClose({ kind: 'soft-stop' }); return { output: '*(break)*', toolCalls: _wToolCalls }; }

        if (rotateEndpoints && !explicitModel && endpoint) {
            const currentKey = `${endpoint.provider ?? getProvider()}|${endpoint.model}`;
            const nextSpec = _nextRotationSpec(currentKey, _workerRotState);
            if (nextSpec) {
                endpoint = specToEndpoint(nextSpec);
                taskHandle.setModel(modelFriendlyName(nextSpec));
            }
        }

            let message: any;
            let workerMaxTokens: number | null = null;
            const _wRole = localRole?.name ?? 'anon'; // used in the catch/post blocks too — must outlive the try scope
            try {
                let _callAttempt = 0;
                // Pass worker session + step so callOAI can log request/header.
                // evtSession uses a fake AgentSession shape (only _session and _evtTurn needed).
                const _wEvtSessProxy = _wSession ? { _session: _wSession, _evtTurn: _wEvtTurn } as any : null;
                message = await _workerRetry(
                    () => { console.log(`[worker:${_wRole}:step${step}] calling callOAI attempt=${_callAttempt++} ep=${(endpoint??oaiEndpoint()).provider}|${(endpoint??oaiEndpoint()).model} histLen=${localOH.length}`); return callOAI((c, t) => taskHandle.append(c, t),
                        p => {
                            taskHandle.setRequest?.(JSON.stringify(p, null, 2));
                            _ownRequest = { system: p.messages[0]?.content ?? '', tools: p.tools ?? null, messages: p.messages.slice(1) };
                        },
                        { localHistory: localOH, forWorker: true, endpointOverride: endpoint,
                          roleOverride: localRole, toolFilterOverride: localToolFilter,
                          maxTokens: workerMaxTokens, evtSession: _wEvtSessProxy, evtStep: step,
                          forkPrefix: isFork ? { system: forkBase!.system, tools: forkBase!.tools } : null,
                          signal: _workerTurnSignal ?? undefined }); },   // this worker's own turn: a stopped worker's request must not run on under the next turn's signal (L8)
                    `worker:${_wRole}:retry`, `worker:${_wRole}:retry`,
                    {
                        onContextOverflow: max => { workerMaxTokens = max; taskHandle.append(`\n[context overflow: reducing max_tokens to ${max}]\n`, 'thinking'); },
                        onContextTruncate: () => {
                            // Prompt exceeds context window even at min max_tokens.
                            // Progressively drop middle messages, never the delegated subtask itself (kept by identity) nor the background request that
                            // precedes it. Returns true if something was removed (caller retries), false to bail.
                            const keep = (m: any, i: number) => m === _taskMsg || i === 0;
                            const removable = localOH.map((m, i) => i).filter(i => !keep(localOH[i], i));
                            if (removable.length > 0) {
                                // Drop the older half of what can go, at least 1 message.
                                const drop = removable.slice(0, Math.max(1, Math.floor(removable.length / 2)));
                                for (const i of drop.reverse()) localOH.splice(i, 1);
                                // A cut between a tool call and its results leaves orphans, which strict providers answer with HTTP 400.
                                const _kept = repairHistoryArray(localOH);
                                localOH.splice(0, localOH.length, ..._kept);
                                // What the model was told it had read is gone with those messages: a later identical read must return the content, not "Already read".
                                localSeenRF.clear(); localSeenLF.clear();
                                workerMaxTokens = null;
                                taskHandle.append(`\n[context overflow: dropped ${drop.length} messages, ${localOH.length} remain]\n`, 'thinking');
                                return true;
                            }
                            return false;  // only the task (and the request it came with) left: bail so the caller records the error and the work is split
                        },
                    });
                const _u = message?.usage;
                // Worker requests were in no task total: 27% more input tokens than reported over the
                // v0.70 suites (64% on SWE Verified). Counted apart from the main loop's.
                metricsNote({ type: 'worker_step', promptTokens: _u?.prompt_tokens, responseTokens: _u?.completion_tokens, cachedTokens: _u?.prompt_tokens_details?.cached_tokens });   // absent when not reported, not zero (Y003)
                _workerStepsThisRun++;
                _workerInputThisRun += Number(_u?.prompt_tokens) || 0;
                console.log(`[worker:${_wRole}:step${step}] callOAI done, tool_calls=${(message?.tool_calls||[]).length}${isFork ? ' fork' : ''} prompt_tokens=${_u?.prompt_tokens ?? '?'} cached_tokens=${_u?.prompt_tokens_details?.cached_tokens ?? '?'}`);
                recordSuccess(endpoint ?? oaiEndpoint());
                // One row per worker reply in the turn log, which every analysis reads (the report and discarded replies included); `type` keeps it out of the main-step counts.
                convoLogTurn({ type: 'worker_turn', name: _wSessId, step, provider: (endpoint ?? oaiEndpoint()).provider, model: (endpoint ?? oaiEndpoint()).model,
                    promptTokens: _u?.prompt_tokens, responseTokens: _u?.completion_tokens, cachedTokens: _u?.prompt_tokens_details?.cached_tokens,
                    response: message?.tool_calls?.length ? message.tool_calls.map((c: any) => c.function?.name).join('; ') : String(message?.content ?? '').slice(0, 500) });
            } catch (e: any) { console.error(`[worker:${_wRole}:step${step}] callOAI threw: ${e.message}`); _wSessionClose({ kind: 'error', message: String(e?.message ?? e).slice(0, 200) }); throw e; }   // the retry in executeWorkers starts a session of its own (codex R1188)

            // Cut off at the token cap (or filtered, or a tool call closed after the cap): nothing of it runs, as in the main loop.
            const _cut = responseCutOff(message);
            const _discarded = _cut ? `was cut off (${_cut})` : (message as any).degenerate ? `fell into a loop (${(message as any).degenerate})` : '';
            // The same cap as the main loop: a model that only returns discarded replies would otherwise spend every step of the worker on them.
            if (_discarded && ++_wCutOffStreak >= MAX_CUT_OFF_STREAK) {
                _wSessionClose({ kind: 'error', message: 'cut-off streak' });
                return { output: `Last tool calls:\n${summarizeRecentToolCalls(localOH)}\n\nSTATUS: blocked — ${MAX_CUT_OFF_STREAK} replies in a row were discarded (the last one ${_discarded})`, toolCalls: _wToolCalls };
            }
            if (_cut) {
                emitNudge('worker_cut_off', { role: 'user', content: `<nudge>Your last response was cut off (${_cut}) and discarded — nothing was executed. Make the next call shorter: write a large file in parts (write_file, then append_file).</nudge>` }, { history: localOH });
                continue;
            }
            const { usage, _maxTokens, ...msg } = message as any;   // _maxTokens: callOAI's note for truncation checks, not part of the message
            // stream-decode stopped a repeating output early: its tool arguments are cut off, so
            // nothing of it runs or enters history.
            if ((message as any).degenerate) {
                emitNudge('worker_degenerate', { role: 'user', content: `<nudge>Your last response fell into a loop (${(message as any).degenerate}) and was discarded — nothing was executed. Make the next call short and specific, with your reasoning in the reply text, not in code comments.</nudge>` }, { history: localOH });
                continue;
            }
            _wCutOffStreak = 0;
            delete (msg as any).degenerate;
            // A call written as text runs as a call, as in the main loop (it was returned as the worker's report). Read first, so that the cap, the history
            // and the session log below see it like any other call.
            if (!msg.tool_calls?.length && typeof msg.content === 'string') {
                const found = findPseudoCalls(msg.content, ALL_TOOL_NAMES as string[], () => Object.fromEntries(activeTools(true, localToolFilter).map((t: any) => [t.name, Object.keys(t.parameters?.properties ?? {})])));
                if (found) {
                    msg.tool_calls = found.calls.map((c, i) => ({ id: `${found.kind}_${step}_${i}`, type: 'function', function: { name: c.name, arguments: JSON.stringify(c.args) } }));
                    if (!found.keepContent) msg.content = null;
                }
            }
            // As in the main loop: only the first calls of an oversized reply run, the history keeps what ran, and a third such reply in a row ends the run.
            const _dropped = Math.max(0, (msg.tool_calls?.length ?? 0) - MAX_CALLS_PER_STEP);
            _wOverflowStreak = _dropped ? _wOverflowStreak + 1 : 0;
            if (_wOverflowStreak >= 3) {
                _wSessionClose({ kind: 'error', message: 'tool-call overflow' });
                return { output: `Last tool calls:\n${summarizeRecentToolCalls(localOH)}\n\nSTATUS: blocked — more than ${MAX_CALLS_PER_STEP} tool calls in each of three replies`, toolCalls: _wToolCalls };
            }
            if (_dropped) msg.tool_calls = msg.tool_calls.slice(0, MAX_CALLS_PER_STEP);
            localOH.push(msg);
            // The worker's own message goes in its session log too. Only results were logged, so a
            // failed call could not be examined: v0.66 SWE workers failed 115 of 134 replace_in_file
            // calls and the old_string values they sent were in no log.
            if (_wSession) {
                try {
                    _wSession.append('assistant/message', {
                        turn: _wEvtTurn, step,
                        message: { role: 'assistant', content: typeof msg.content === 'string' ? msg.content : null,
                                   ...(msg.tool_calls?.length ? { tool_calls: msg.tool_calls } : {}) },
                        ...(usage ? { usage } : {}),
                    }, { surfaceOp: 'append' } as any);
                } catch {}
            }
            const text  = typeof message.content === 'string' ? message.content : '';
            const calls: any[] = msg.tool_calls || [];
            if (!calls.length) {
                // Quality gate (shared _checkTextResponse): don't return runaway garbage
                // (repetition loops, giant no-call dumps, narration-only) as worker output —
                // truncate it in history, nudge, and retry. After 3 consecutive bad responses
                // (action === 'bail'), return the truncated text rather than looping further.
                const qc = _checkTextResponse(text, step, maxSteps, _garbledState);
                if (qc) {
                    localOH[localOH.length - 1] = { ...msg, content: qc.truncated };
                    emitNudge('worker_runaway', { role: 'user', content: `<nudge>${qc.nudge}</nudge>` }, { history: localOH });
                    if (qc.action === 'bail') { _wSessionClose({ kind: 'error', message: 'bail:garbled' }); return { output: qc.truncated, toolCalls: _wToolCalls }; }
                    continue;
                }
                // No tool calls AND no tools ever called this turn: the worker narrated
                // instead of acting (tools-as-text, backtick names, prose plan). Nudge once;
                // if it happens again, let the response through as-is.
                // Forks skip this: the inherited context may already hold the answer.
                if (!isFork && _wToolCalls.length === 0 && !_noToolNudgeFired) {
                    _noToolNudgeFired = true;
                    emitNudge('worker_no_tools', { role: 'user', content: `<nudge>You haven't called any tools yet. Use the structured function-call format to call tools — code blocks, backtick names, and prose descriptions do nothing. Call a tool now to start your task.</nudge>` }, { history: localOH });
                    continue;
                }
                // Worked but ended with an empty message (some models put everything in reasoning_content):
                // ask once for the report, then fall back to that reasoning, then to the recent tool calls.
                if (!text.trim() && _wToolCalls.length > 0) {
                    if (!_emptyReportNudged) {
                        _emptyReportNudged = true;
                        emitNudge('worker_empty_report', { role: 'user', content: `<nudge>Your last message was empty. Reply now in plain text with your report: what you found (file paths and line numbers, with short code excerpts), what you changed, and what is left. Do not call tools.</nudge>` }, { history: localOH });
                        continue;
                    }
                    const _reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content.trim() : '';
                    const _recent = summarizeRecentToolCalls(localOH);
                    const _fallback = `${_reasoning ? `${_reasoning.slice(-4000)}\n\n` : ''}Last tool calls:\n${_recent}\n\nSTATUS: partial — the worker ended without writing a report`;
                    console.warn(`[worker:${_wRole}:step${step}] empty final message after nudge, returning ${_reasoning ? 'reasoning' : 'tool-call'} fallback`);
                    _wSessionClose({ kind: 'completed' });
                    return { output: _fallback, toolCalls: _wToolCalls };
                }
                console.log(`[worker:${_wRole}:step${step}] no tool calls, returning text`);
                _wSessionClose({ kind: 'completed' });
                return { output: text, toolCalls: _wToolCalls };
            }

            // Shared repairs (tool-call-repair.ts): fence-wrapped JSON args, mangled
            // names, execute_code alias/fence/token cleanup — same as the main loop.
            // Irreparable args/empty code execute as-is; their errors are real feedback
            // (dispatch rejects empty code with a targeted message).
            const { norm: _normCalls } = repairAllToolCalls(calls);
            // Repeat guard (same as the main loop): refuse a call that already repeated with the same result.
            const _wStep = beginToolStep(_wRepeatGuard, _normCalls);
            // The tools this step's request offered; dispatch refuses anything else (tools.ts).
            context.allowedTools = _offeredToolNames();
            // What write_file is about to replace, so the call can be kept in history as a diff: the worker's own staged text first, since its earlier writes are not in the workspace yet.
            const _oldContents = await Promise.all(_normCalls.map(({ name, args }: any) => name === 'write_file' && args?.path && args?.content
                ? context.staging?.has(args.path) ? context.staging.get(args.path)   // the key the write tools stage under; null when the worker deleted it
                : agentReadFile(args.path).then((t: any) => typeof t === 'string' ? t : null, () => null) : null));
            const _exec = _wStep.refused
                ? _normCalls.map(({ name, args }) => ({ name, args, result: _wStep.refusal() }))
                : await _runToolCalls(_normCalls, null, {
                    forWorker: true, context, repeatCache: _workerRepeatCache, signal: _workerTurnSignal,
                    onStart: (name: any, args: any) => taskHandle.append(`→ ${toolLabel(name, args)}\n`, 'thinking'),
                });
            _wRepeatGuard = _wStep.settle(_exec);
            // Record every tool call this step into the per-worker log (name + compact label).
            for (const c of _normCalls) _wToolCalls.push({ name: c.name, label: toolLabel(c.name, c.args) });
            const results = _exec.map((r: any, i: any) => ({ tc: calls[i], name: r.name, args: r.args, result: r.result }));
            // Shell sent as Python ran as bash: record the call as bash (see the main loop).
            recordCallsAsBash(localOH, collectRanAsBash(results.map((r: any) => ({ tc: r.tc, result: r.result }))));
            // A rewritten file is kept in the worker's history as the diff, not as another full copy (main loop: the same rule).
            const _diffs = _buildWriteDiffs(results.map((r: any) => ({ name: r.name, args: r.args, result: r.result, key: r.tc.id })), _oldContents);
            if (_diffs.size) {
                const at = localOH.map((m: any) => !!m.tool_calls?.length).lastIndexOf(true);
                localOH[at] = { ...localOH[at], tool_calls: localOH[at].tool_calls.map((tc: any) => {
                    const diff = _diffs.get(tc.id);
                    if (!diff) return tc;
                    try { return { ...tc, function: { ...tc.function, arguments: JSON.stringify({ ...JSON.parse(tc.function.arguments), content: diff, _contentCompressed: true }) } }; }
                    catch { return tc; }
                }) };
            }
            const _wsbc = parseInt((typeof ls === 'function' ? ls(KEYS.AGENT_STEP_BUDGET, String(getAgentMaxToolResult())) : '100000'), 10);
            const wStepBudgetChars = Number.isFinite(_wsbc) && _wsbc > 0 ? _wsbc : 100000;
            const wStepBudget = { remaining: wStepBudgetChars };
            for (const { tc, name, result } of results) {
                const histResult = truncateResultForHistory(name, result, { seenReadFiles: localSeenRF, seenListFiles: localSeenLF, stepBudget: wStepBudget });
                const _histContent = JSON.stringify(histResult);
                localOH.push({ role: 'tool', tool_call_id: tc.id, name, content: _histContent });
                // log tool result to worker session.
                if (_wSession) {
                    try {
                        _wSession.append('tool/result', {
                            turn: _wEvtTurn, step, callId: tc.id, name, content: _histContent,
                            ...(result?.error || (result?.exit_code != null && result.exit_code !== 0) ? { isError: true } : {}),
                        }, { surfaceOp: 'append' } as any);
                    } catch {}
                }
            }

            if (_dropped) emitNudge('calls_capped', { role: 'user', content: `<nudge>Only the first ${MAX_CALLS_PER_STEP} tool calls of your last reply ran; the last ${_dropped} were dropped.</nudge>` }, { history: localOH });

            // Stuck + env-failure detection (shared). Nudges go AFTER tool results (OAI ordering).
            // _fpTrunc keeps signatures cheap on large results — same fingerprinting as the main loop.
            const resSig = JSON.stringify(results.map((r: any) => ({ n: r.name, res: r.result })), _fpTrunc);
            const stalledPaths = new Set(_normCalls.map(c => c.args?.path).filter(Boolean).map(_normPath)) as Set<string>;
            let _stuckMsg: string | null;
            ({ resultHashes: wResultHashes, stuckMsg: _stuckMsg } = _updateStuckDetector(resSig, stalledPaths, wResultHashes, _wSeen));
            let _wEnvFailMsg: string | null;
            ({ envFailSig: _wEnvFailSig, envFailCount: _wEnvFailCount, envFailTotal: _wEnvFailTotal, envFailMsg: _wEnvFailMsg } =
                _updateEnvFailureDetector(results, _wEnvFailSig, _wEnvFailCount, _wEnvFailTotal));
            if (_stuckMsg)    emitNudge('worker_stuck',   { role: 'user', content: `<nudge>${_stuckMsg}</nudge>` },    { history: localOH });
            if (_wEnvFailMsg) emitNudge('worker_env_fail',{ role: 'user', content: `<nudge>${_wEnvFailMsg}</nudge>` }, { history: localOH });
            // As in the main loop: this many failed calls with nothing achieved in between ends the run.
            _wFailStreak = updateFailStreak(_wFailStreak, _exec, READ_ONLY_TOOLS);
            if (_wFailStreak >= MAX_CONSEC_TOOL_FAILS) {
                _wSessionClose({ kind: 'error', message: 'tool failure streak' });
                return { output: `Last tool calls:\n${summarizeRecentToolCalls(localOH)}\n\nSTATUS: blocked — ${MAX_CONSEC_TOOL_FAILS} consecutive tool failures with no progress`, toolCalls: _wToolCalls };
            }
            // Kept repeating a refused call: report the loop (executeWorkers marks it blocked).
            if (_wRepeatGuard.refused >= REPEAT_REFUSALS_BEFORE_STOP) {
                _wSessionClose({ kind: 'error', message: 'repeat loop' });
                return { output: '*(loop detected)*', toolCalls: _wToolCalls };
            }
    }
    _wSessionClose({ kind: 'max-turns' });
    // Step limit: ask the worker for its report instead of returning a bare sentinel. The
    // sentinel was all the director got from 134 of 362 v0.56 workers (37%) — 30 steps of
    // findings discarded and the worker reported "blocked", including 46 that had written files.
    // Same history and tools as the loop (cache-friendly prefix); tool calls in the reply are
    // ignored. No reply → the last thing the worker said plus its recent tool calls.
    const _capFooter = `STATUS: partial — stopped at the ${maxSteps}-step worker limit before finishing`;
    let _report = '';
    try {
        const _capOH = [...localOH, { role: 'user', content: `<nudge>You have reached the ${maxSteps}-step limit and cannot call more tools. Report now, in plain text: what you found (with file paths and line numbers), what you changed, and what is left to do. Do not call tools.</nudge>` }];
        if (rotateEndpoints && !explicitModel && endpoint) {
            const currentKey = `${endpoint.provider ?? getProvider()}|${endpoint.model}`;
            const nextSpec = _nextRotationSpec(currentKey, _workerRotState);
            if (nextSpec) {
                endpoint = specToEndpoint(nextSpec);
                taskHandle.setModel(modelFriendlyName(nextSpec));
            }
        }
        const _m = await _workerRetry(
            () => callOAI(() => {}, () => {}, {
                localHistory: _capOH, forWorker: true, endpointOverride: endpoint, roleOverride: localRole,
                toolFilterOverride: localToolFilter, forkPrefix: isFork ? { system: forkBase!.system, tools: forkBase!.tools } : null,
                signal: _workerTurnSignal ?? undefined,
            }),
            `worker:${localRole?.name ?? 'anon'}:step-cap:retry`, 'worker:step-cap:retry');
        _report = typeof _m?.content === 'string' ? _m.content.trim() : '';
    } catch (e: any) { console.error(`[worker:step-cap report] ${e.message}`); }
    if (!_report) {
        const _lastSaid = [...localOH].reverse().find(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.trim())?.content?.trim();
        // The last few calls with their (clipped) results — the labels alone ("exec(bash)") say nothing.
        const _recent = summarizeRecentToolCalls(localOH);
        _report = `${_lastSaid ? `${_lastSaid}\n\n` : ''}Last tool calls:\n${_recent || '- (none)'}`;
    }
    return { output: `${_report.replace(/STATUS:\s*(complete|blocked|partial).*$/im, '').trim()}\n\n${_capFooter}`, toolCalls: _wToolCalls };
}

// Labels of the two protocol-compliance judge mechanisms (step-validator.js's generic checks,
// turn-protocol.js's post-COMPLETED verify). Every callLLMComplete call is logged (see below); this tells a
// judge from the agent's own sub-task work (research:*, skill:*, worker:*, qa:*) where that matters.
// Central router for single-turn text completions (no tools, no history management). It is built on
// llm-loops callLLM (shared request building, streaming decode and the OAI retry handler); what it
// adds is judge/sub-task bookkeeping and the reasoning-room retry, so there is no second request path.
// All background LLM calls (synthesis, conflict resolution, review, analysis) go through here.
//
// handle behaviour:
//   null   — creates a stepbox from activePlaceholder using opts.label; owns lifecycle
//   object — uses existing handle; sets model/request/output only; caller owns lifecycle
// history: optional OAI-format message array prepended before the prompt (plus the main
// system prompt at position 0). Used by history-aware judges (completion verify): the
// judge sees the full conversation — tool calls AND results — and the request shares the
// main loop's prefix in the server's KV cache, so the marginal cost is ~the output tokens.
async function callLLMComplete(prompt: string, { temperature = getTemperature(), maxTokens = 1024, endpoint = null as any, label = 'worker:llm:text', history = null as any[] | null, maxAttempts = 12 as number, allowPartial = false, allowTokenCap = false, signal = undefined as AbortSignal | undefined } = {}, handle: any = null): Promise<string> {
    const _own = !handle;
    if (!handle) {
        handle = activePlaceholder?.addToolStep([label])?.[0] ?? NULL_TASK_HANDLE;
        handle.setPrompt(prompt.length > 500 ? prompt.slice(0, 497) + '…' : prompt);
    }

    // OAI-compatible
    // Worker calls always use firstFreeEndpoint (the main/vLLM model).
    // Callers that want a lighter model (title gen, prompt suggestions) pass endpoint explicitly.
    // Every configured model paused: there is nothing to send to. callOAI refuses; this fell back to the built-in default provider and model, which are not
    // among the person's choices (codex R29-001).
    if (!endpoint && !getActiveMainModelList().length && (getMainModelList().length || mainModelListIsEmptyByChoice())) {
        if (_own) handle.abort?.();   // the step this call opened would spin for ever (harness review 4.6)
        throw new Error(getMainModelList().length
            ? whyNoActiveModel()
            : 'No model is selected: the priority list is empty. Add a model in Settings → Models.');
    }
    let ep = endpoint ?? firstFreeEndpoint() ?? oaiEndpoint();
    handle.setModel(modelFriendlyName(`${ep.provider}|${ep.model}`));
    // Worker/judge calls never think: thinkingBudget 0 → explicit enable_thinking:false on custom.
    // Rebuilt per attempt because the retry handler can rotate ep to a different provider —
    // the old spread-with-model-override kept stale provider quirks across rotations.
    // With history: replicate the main loop's message shape ([system, …history, user])
    // so the request prefix-matches the previous main call in the server's KV cache.
    // Mid-history system messages become <nudge> user turns (strict providers reject
    // system after position 0 — same mapping callOAI applies).
    const _judgeMsgs = history ? [
        { role: 'system', content: buildSystemPrompt() },
        ...history
            .filter(m => m != null && !(m.role === 'assistant' && (m.content == null || m.content === '') && !m.tool_calls?.length))
            .map(m => m.role === 'system' ? { role: 'user', content: `<nudge>${m.content ?? ''}</nudge>` } : m),
        { role: 'user', content: prompt },
    ] : [{ role: 'user', content: prompt }];
    const _buildPayload = (tokens: number) => buildChatPayload(ep, {
        messages: _judgeMsgs,
        temperature: temperature as number,
        maxTokens: tokens,
        stream: true,
        thinkingBudget: 0,
        preserveThinking: getPreserveThinking(),
    });
    // Models that reason even when asked not to (Gemma 4 on Google's API thinks inline in
    // <thought> tags and rejects any thinking-off setting with HTTP 400) spend a small budget
    // entirely on reasoning: a 40-token suggestion or 16-token title came back with no visible
    // text — "[suggest] utility model failed: TruncatedResponse(empty:no_content)". When the
    // output is empty but reasoning streamed, retry once on the same endpoint with room for it.
    // The room is generous: Gemma 4 26B reasoned up to ~750 tokens on the 40-token suggestion
    // prompt, and a first room of 1024 still ran out with the larger 31B. Only models that
    // reason use it; the visible answer stays as short as the caller asked.
    const _REASONING_ROOM = 4096;
    let result = '';
    try {
        let _streaming = '';
        const data = await withRetry(async () => {
            let _tokens = maxTokens;
            for (let _pass = 0; ; _pass++) {
                // Build payload inside the lambda: ep may rotate between retries via the
                // retry handler's setEp, so provider-specific fields must be fresh each attempt.
                const payload = _buildPayload(_tokens);
                _streaming = '';
                let _sawThinking = false, _thinkChars = 0;
                const _onChunk = (chunk: string, kind: string) => {
                    if (kind === 'output') { _streaming += chunk; handle.setOutput(_streaming); }
                    else if (kind === 'thinking' && chunk) { _sawThinking = true; _thinkChars += chunk.length; }
                };
                const _data = await callLLM(ep, payload, _onChunk, {
                    onRequest: p => handle.setRequest(JSON.stringify(p, null, 2)), signal,
                });
                if (!_streaming.trim() && _sawThinking && _pass === 0) {
                    // The first request was paid for and its reasoning is thrown away: it is a ledger row of its own, discarded (codex M03).
                    { const u = (_data as any)?.usage; try { metricsNote?.({ type: 'cut_off', promptTokens: u?.prompt_tokens, responseTokens: u?.completion_tokens, cachedTokens: u?.prompt_tokens_details?.cached_tokens ?? u?.cached_tokens }); } catch {} }
                    _tokens = maxTokens + _REASONING_ROOM;
                    continue;
                }
                // Empty stream (no output tokens, no text) — provider swallowed the request
                // (e.g. upstream 429 returned as an empty stream instead of an HTTP error).
                // Treat as truncated so _makeOAIRetryHandler cycles the endpoint with a cooldown.
                if (!_streaming.trim()) {
                    const _e: any = new Error(_sawThinking
                        ? `TruncatedResponse(empty:only_reasoning — ${_thinkChars} chars of reasoning within max_tokens ${_tokens})`
                        : 'TruncatedResponse(empty:no_content)');
                    _e.isTruncated = true;
                    throw _e;
                }
                // A reply the provider ended as cut off, filtered or failed is not a completion, whatever text came with it: it was returned and the step marked
                // complete (codex R28-001). It is retried like an empty reply and, when attempts run out, reported. A caller that asks for a short answer
                // on purpose (a title, a suggestion, a yes/no) says `allowPartial`.
                const _fr = (_data as any)?.finish_reason;
                // `allowTokenCap`: only a reply cut at the limit is taken (a summary); a filtered, failed or stalled one (the stream went silent: a fragment) is still retried.
                if (!allowPartial && _fr && ((FINISH_TOKEN_CAP.has(_fr) && !allowTokenCap) || FINISH_FILTERED.has(_fr) || FINISH_ERROR.has(_fr) || _fr === 'idle_timeout')) {
                    const _e: any = new Error(`TruncatedResponse(finish_reason:${_fr})`);
                    _e.isTruncated = true;
                    throw _e;
                }
                return _data;
            }
        }, _makeOAIRetryHandler({
            getEp: () => ep,
            setEp: (e: any) => { ep = e; handle.setModel(modelFriendlyName(`${e.provider}|${e.model}`)); },
            onNote: () => {},
        }), maxAttempts, (e: any) => e.isTruncated || isCustomEndpoint(ep) || isModelGone(e, ep));
        result = data.content || '';
        handle.setOutput(result || '(empty)');
        if (_own) result.trim() ? handle.complete() : handle.abort();
        // Auxiliary calls (judges, QA reviews, summaries, worker text) never touch the chat history and are
        // not otherwise logged — this is their only durable record once the live UI step box is gone, and
        // the only place they reach the run's request totals. Judge labels were logged alone; a review or a
        // task-enrichment call was an unrecorded model request (uploads review 2026-10-14, 9.1). `name`
        // says which call it was.
        if (typeof convoLogTurn === 'function') {
            convoLogTurn({
                type: 'validation', name: label,
                model: ep.model, provider: ep.provider,
                prompt: prompt.length > 500 ? prompt.slice(0, 497) + '…' : prompt, response: result,
                promptTokens: data.usage?.prompt_tokens, responseTokens: data.usage?.completion_tokens,
                cachedTokens: data.usage?.prompt_tokens_details?.cached_tokens ?? data.usage?.cached_tokens,   // absent when the provider sent none: unknown, not zero (Y003, codex M04)
            });
        }
    } catch (e: any) {
        handle.setOutput(`Error: ${e.message}`);
        if (_own) handle.abort();
        throw e;
    }
    return result;
}

// Did a model-merged file replace code with placeholders? Three-band check (step-validator.ts):
// explicit placeholders fail — ellipsis comments in any comment syntax, "rest of the code",
// "existing code here", "(same as before)"; content with no ellipsis comments and nearly the
// length of the largest input passes; anything else goes to a yes/no model call. The old regex
// only knew `// ...`, `/* ... */` and a few phrases, so e.g. a Python `# ... existing code ...` or
// an HTML `<!-- rest unchanged -->` was written to disk. A bare Python `...` body (legitimate in
// stubs) is not a placeholder.
const _PLACEHOLDER_RE = /(?:\/\/|#|\/\*|<!--|--|;)[ \t]*(?:\.{3}|…)|(?:\.{3}|…)[ \t]*(?:existing|rest|remaining|unchanged|same|other|previous|original)\b|\b(?:rest|remainder) of (?:the )?(?:code|file|function|class|content|implementation)\b|\b(?:existing|unchanged|remaining|previous|original) (?:code|content|implementation|functions?|methods?) (?:here|remains?|unchanged|as before|goes here)\b|merged content here|\[unchanged\]|\((?:same|unchanged) as (?:before|above|original)\)|<!--\s*(?:rest|unchanged|same)\b/i;
const _MERGE_CHECKS = [{
    name: 'merge_lost_content',
    max: Infinity,
    re_fail: _PLACEHOLDER_RE,
    re_pass: (t: string, ctx: any) => t.length >= (ctx?.maxLen ?? 0) * 0.9 && !_PLACEHOLDER_RE.test(t) && !/(?:\.{3}|…)[ \t]*(?:\*\/|-->)/.test(t),
    llmPrompt: 'Below is a source file produced by merging several edited versions of it. Does it contain placeholders or elisions — comments or text such as "... rest of code ...", "existing code here", or visibly missing sections — standing in for code that should be present? Answer YES if content is missing or replaced by a placeholder; NO if it looks complete.',
}];
export async function _mergeLostContent(content: string, maxLen: number, llm: any = typeof callLLMComplete === 'function' ? callLLMComplete : null): Promise<boolean> {
    return !!(await validateOutput(content, _MERGE_CHECKS, { llm, maxTokens: 200, ctx: { maxLen } }));
}

// A fence longer than any run of backticks inside the text, so a file that holds ``` does not close it early (R24-5).
function _fenceFor(text: string): string { return '`'.repeat(Math.max(3, ...[...String(text).matchAll(/`+/g)].map(m => m[0].length + 1))); }

export async function resolveFileConflicts(conflicts: Record<string, Record<string, string | null>>, snapshot: LazySnapshot | Map<string, string>, handle: any = null, llm: any = callLLMComplete): Promise<{resolved: Record<string, string | null>; stats: {auto: number; llm: number; picked: number}; picked: Record<string, string>; unresolved: string[]; deletionDropped: string[]}> {
    // Keyed by file path, so without a prototype: a file named __proto__ is an own key here, not the prototype (codex R625).
    const autoMerged: Record<string, any> = Object.create(null), needsLLM: Record<string, any> = Object.create(null);
    const picked: Record<string, string> = Object.create(null);
    const deletionDropped: string[] = [];   // files written by two or more workers and deleted by another: the writers' merge is kept, and the run says the deletion was not applied

    for (const [path, allVersions] of Object.entries(conflicts)) {
        // A deletion is a version (null), not text: workers that all deleted the file agree; a worker that wrote it against one that deleted it keeps the
        // file (the safe side), reported as the version kept; the writers' texts are then merged among themselves (codex R105).
        const written = Object.entries(allVersions).filter(([, v]) => v !== null) as [string, string][];
        if (!written.length) { autoMerged[path] = null; continue; }
        if (written.length < Object.keys(allVersions).length) {
            if (written.length === 1) { autoMerged[path] = written[0][1]; picked[path] = written[0][0]; continue; }
            deletionDropped.push(path);
        }
        const versions: Record<string, string> = Object.fromEntries(written);
        // Distinct texts only: workers that wrote the same text agree (three identical versions went to the LLM merge: antigravity AG-05).
        const sides = [...new Set(Object.values(versions))];
        if (sides.length < 2) { autoMerged[path] = sides[0] ?? ''; continue; }
        if (sides.length === 2) {
            const base = ((snapshot instanceof LazySnapshot && snapshot.isLost(path)) ? undefined : await snapshot.get(path)) ?? '';
            const { merged, conflicts: hasConflicts } = tryMerge(base, sides[0], sides[1]);
            if (!hasConflicts) { autoMerged[path] = merged; continue; }
            needsLLM[path] = { merged, versions };
        } else {
            needsLLM[path] = { merged: null, versions };
        }
    }

    if (!Object.keys(needsLLM).length)
        return { resolved: autoMerged, stats: { auto: Object.keys(autoMerged).length, llm: 0, picked: Object.keys(picked).length }, picked, unresolved: [], deletionDropped };   // `picked` too: a file one worker wrote and another deleted is kept as the writer's, and the run says so

    const fileDescs = Object.entries(needsLLM).map(([path, { merged, versions }]) => {
        if (merged !== null)
            { const f = _fenceFor(merged); return `### ${path}\n(conflict markers: <<<<<<< A / ======= / >>>>>>> B)\n${f}\n${merged}\n${f}`; }
        return `### ${path}\n${Object.entries(versions).map(([id, c]) =>
            { const f = _fenceFor(c as string); return `**Worker ${id}:**\n${f}\n${c}\n${f}`; }).join('\n\n')}`;
    }).join('\n\n---\n\n');

    const prompt = `Multiple workers wrote conflicting file versions. Resolve all conflicts and produce the best merged content for each file.\n\n${fileDescs}\n\nReply with a JSON object mapping each filename to its resolved content. Example: {"file.txt": "resolved content"}`;

    // maxTokens must cover full resolved file contents — the callLLMComplete default
    // (1024) truncates any merge over ~4KB mid-JSON, failing the whole resolution.
    // temperature: 0.1 — conflict resolution is deterministic merging; higher temps
    // can introduce hallucinated lines or omissions into the merged file content.
    // A failed or unparseable merge request must not discard the files that merged cleanly: those
    // are returned, and the rest are reported as unresolved (nothing is written for them).
    let llmResolved: Record<string, any>;
    try {
        const text = await llm(prompt, { temperature: 0.1, maxTokens: 16384, label: 'worker:resolve:resolve' }, handle ?? null);
        // The first complete JSON object, not "from the first { to the last }": a brace in prose after the answer made the greedy match span both and the whole
        // merge was discarded (hermes C17).
        // The answer is the object that names at least one of the conflicted files; prose before it may hold a small JSON object of its own.
        const _conflictPaths = new Set(Object.keys(conflicts));
        llmResolved = (_firstJsonObject(text, v => Object.keys(v).some(k => _conflictPaths.has(k))) ?? _firstJsonObject(text)) as any;
        if (!llmResolved || typeof llmResolved !== 'object') throw new Error('Could not parse conflict resolution response');
    } catch (e) {
        if (!Object.keys(autoMerged).length) throw e;
        return { resolved: autoMerged, stats: { auto: Object.keys(autoMerged).length, llm: 0, picked: Object.keys(picked).length }, picked, unresolved: Object.keys(needsLLM), deletionDropped };
    }
    // Merged-content validation (deterministic): this content is written to
    // files, so reject merges that lost most of the content, substituted placeholders,
    // or hallucinated filenames. A rejected or missing merge falls back to the longest worker
    // version — that is one worker's file, not a merge, so it is reported in `picked` (path →
    // the worker whose version was kept) and never counted as resolved by the model.
    const _pickLongest = (path: string, versions: Record<string, string>) => {
        const [id, content] = Object.entries(versions).reduce((a, b) =>
            (String(a[1] ?? '').length >= String(b[1] ?? '').length ? a : b));
        picked[path] = id;
        return content ?? '';
    };
    const merged: Record<string, any> = Object.create(null);
    for (const [path, content] of Object.entries(llmResolved)) {
        const versions = needsLLM[path]?.versions;
        if (!versions) continue;                                       // filename not in the conflict set
        const lens   = Object.values(versions).map(s => String(s ?? '').length);
        const minLen = Math.min(...lens), maxLen = Math.max(...lens);
        // A merge that still holds conflict markers is not a merge (the prompt shows them, and a model may leave them in); unless a version already had such lines (a file about them).
        const _markers = (t: string) => /^(?:<{7}(?:\s|$)|>{7}(?:\s|$))/m.test(t);   // not a lone `=======`: that is a heading underline in Markdown and reStructuredText
        const bad = typeof content !== 'string'
            || (_markers(content) && !Object.values(versions).some(v => _markers(String(v ?? ''))))
            || content.length < Math.min(minLen * 0.9, maxLen * 0.6)   // a merge holds both sides' edits: not far below the shorter side, and not below 60% of the longer one when the shorter is close to it (ZE25a)
            || await _mergeLostContent(content, maxLen, llm);
        merged[path] = bad ? _pickLongest(path, versions) : content;
    }
    for (const [path, { versions }] of Object.entries(needsLLM))
        if (!(path in merged)) merged[path] = _pickLongest(path, versions); // dropped by the LLM
    const nPicked = Object.keys(picked).length;
    return {
        resolved: { ...autoMerged, ...merged },
        stats: { auto: Object.keys(autoMerged).length, llm: Object.keys(merged).length - Object.keys(merged).filter(p => p in picked).length, picked: nPicked },
        picked, unresolved: [], deletionDropped,
    };
}
// Max workers one run_workers call may start (also maxItems in WORKERS_TOOL_SPEC).
export const MAX_WORKERS_PER_CALL = 8;
// Task-level worker budget, headless runs only (one task per process; in the browser a chat is open-ended).
// A per-worker step cap and 8 workers per call do not bound a whole task: v0.70 Verified `xarray-7229` spent
// 210 worker steps (3.6M input), `django-12663` 176 (4.6M), `xarray-4094` 183 (3.4M) and none was resolved,
// while the resolved `pylint-7114` used 92. Past the limit run_workers answers with an error and the Director
// finishes with its own tools. FREEGENT_WORKER_STEP_LIMIT=0 turns it off.
export const WORKER_STEP_LIMIT_DEFAULT = 150;
let _workerStepsThisRun = 0;
// Input tokens too: a step cap alone lets a few long-context workers cost 3-5M (django-12663: 176 steps, 4.6M).
export const WORKER_INPUT_LIMIT_DEFAULT = 3_000_000;
let _workerInputThisRun = 0;
export function workerInputLimit(): number {
    const e = (globalThis as any).process?.env?.FREEGENT_WORKER_INPUT_TOKEN_LIMIT as string | undefined;
    const n = e != null && e !== '' ? Number(e) : WORKER_INPUT_LIMIT_DEFAULT;
    return Number.isFinite(n) && n >= 0 ? n : WORKER_INPUT_LIMIT_DEFAULT;
}
export function workerInputUsed(): number { return _workerInputThisRun; }
export function workerStepLimit(): number {
    const e = (globalThis as any).process?.env?.FREEGENT_WORKER_STEP_LIMIT as string | undefined;
    const n = e != null && e !== '' ? Number(e) : WORKER_STEP_LIMIT_DEFAULT;
    return Number.isFinite(n) && n >= 0 ? n : WORKER_STEP_LIMIT_DEFAULT;
}
export function workerStepsUsed(): number { return _workerStepsThisRun; }
/** The refusal for run_workers once the task's worker budget is spent, else null. `autonomous` is a run that
 *  must finish without a user (workflowMode on a native executor): an interactive session is open-ended, and
 *  its workers are not capped by a per-task budget (a terminal chat is one chat for as long as it lives). */
export function workerBudgetStop(autonomous: boolean): string | null {
    if (!autonomous) return null;
    const limit = workerStepLimit(), tokLimit = workerInputLimit();
    const overSteps = limit > 0 && _workerStepsThisRun >= limit;
    const overTokens = tokLimit > 0 && _workerInputThisRun >= tokLimit;
    if (!overSteps && !overTokens) return null;
    return `run_workers is not available for the rest of this task: the workers have already used ${_workerStepsThisRun} steps and ${Math.round(_workerInputThisRun / 1000)}K input tokens (the limits are ${limit} steps and ${Math.round(tokLimit / 1000)}K tokens). Nothing was started. Do the remaining work yourself with read_file, replace_in_file and execute_code, using what the workers already returned.`;
}
export function _addWorkerUsage(steps: number, inputTokens: number): void { _workerStepsThisRun += steps; _workerInputThisRun += inputTokens; }
export function resetWorkerBudget(): void { _workerStepsThisRun = 0; _workerInputThisRun = 0; }
(globalThis as any).resetWorkerBudget = resetWorkerBudget;   // cleared with the other per-chat state (clearReplaceState)
// Max steps a worker turn may run — distinct from the main-agent cap (getAgentMaxSteps()).
const _WORKER_MAX_STEPS = 30;
// Longest a worker waits for a rate-limit cooldown before giving up. Free-tier daily quotas put
// endpoints on cooldowns of hours (e.g. 34494 s); a worker should wait out a short limit — rather
// than failing and being relaunched, as happened when every endpoint was cooling — but not that.
const WORKER_MAX_RETRY_WAIT_MS = 3 * 60_000;

// Wraps a withRetry onRetry handler: a wait longer than WORKER_MAX_RETRY_WAIT_MS ends the retries.
export function _capWorkerRetryWait(handler: (n: number, e: any, d: number) => any, note: (msg: string) => void) {
    return (n: number, e: any, d: number) => {
        const r = handler(n, e, d);
        const wait = typeof r === 'number' ? r : (r === undefined ? d : null);
        if (wait != null && wait > WORKER_MAX_RETRY_WAIT_MS) {
            note(`[all endpoints rate-limited — next one free in ${Math.round(wait / 60_000)} min; worker stops waiting]`);
            return false;
        }
        return r;
    };
}

const WORKER_REDUCE_THRESHOLD = 2000; // chars; if total worker text output exceeds this, synthesise

async function reduceWorkerOutputs(outputs: Array<{id: string; text: string}>, handle: any = null, signal?: AbortSignal): Promise<string> {
    // Each worker's text is capped: the prompt was every output in full, and a summary that ran into the 2,048-token limit was refused as truncated and asked for again 12 times (harness review 4.6).
    const _cap = (t: string) => t.length > REDUCE_PER_WORKER_CHARS ? `${t.slice(0, REDUCE_PER_WORKER_CHARS * 0.4)}\n[… ${t.length - REDUCE_PER_WORKER_CHARS} characters not shown …]\n${t.slice(-REDUCE_PER_WORKER_CHARS * 0.6)}` : t;
    const desc   = outputs.map(o => `### Worker: ${o.id}\n${_cap(o.text)}`).join('\n\n');
    const prompt = `You received outputs from ${outputs.length} parallel worker agents. Synthesise into one concise summary — key findings, decisions, files written, anything the Director needs to continue. Keep every path:line reference, identifier and short code excerpt the workers report (the Director acts on them without reading the files again); compress narration and repetition, and omit detail already captured in written files.\n\n${desc}`;
    // temperature: 0.3 — compression/synthesis; slightly creative for fluency but kept
    // low so the summary doesn't drift from the actual worker outputs.
    return await callLLMComplete(prompt, { temperature: 0.3, maxTokens: 4096, maxAttempts: 3, allowTokenCap: true, signal }, handle);   // a summary cut at the limit is still the summary
}
const REDUCE_PER_WORKER_CHARS = 12000;

// Missing STATUS footer: parseWorkerStatus defaults to 'complete' when the
// footer is absent — fail-open in the harmful direction (a rambling or stalled worker
// gets reported complete to the Director). Band check: footer present → trust it;
// no footer → LLM judges whether the output actually reflects completed work.
const _WORKER_STATUS_CHECKS = [{
    name: 'missing_status_footer',
    // A STATUS line inside a fenced example is not the worker's footer (parseWorkerStatus ignores fences too): without this a fenced example skipped the judge (codex R505).
    re_pass: (t: any) => /STATUS:\s*(complete|blocked|partial)/im.test(String(t).replace(/```[\s\S]*?```/g, '')),
    llmPrompt: 'A worker agent ended its turn with the output below, without the required STATUS footer. Does the output indicate the worker FAILED to complete its assigned work — it stalled, gave up, asked a question instead of acting, or only partially finished? Answer YES (incomplete) or NO (the work appears done).',
}];

// Strip quotes/backticks around a role name. Custom roles may be mixed-case, so lowercase only
// when that names a registered role.
export function _normWorkerRole(raw: string, registry: Map<string, any>): string | undefined {
    const bare = String(raw ?? '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
    if (!bare) return undefined;
    return registry.has(bare) ? bare : registry.has(bare.toLowerCase()) ? bare.toLowerCase() : bare;
}

// A python-style call `run_workers(agents=[{id: "x", role: "coder", task: "…"}])` arrives parsed as
// {"agents=[{id": "x", "role": "coder", "task": "…"}}: the first key swallowed "agents=[{", and
// values may keep their quotes. 59 of the 73 "No workers specified" calls in v0.57 had this shape.
export function _agentsFromMangledArgs(args: any): any[] | null {
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null;
    const lead = Object.keys(args).find(k => /^\s*agents\s*=\s*\[\s*\{\s*["']?(\w+)["']?\s*$/.test(k));
    if (!lead) return null;
    const unq = (v: any) => typeof v === 'string' ? v.trim().replace(/^["'`]+|["'`]+$/g, '').trim() : v;
    const field = lead.match(/(\w+)["']?\s*$/)![1];
    const agent: any = { [field]: unq(args[lead]) };
    for (const k of ['id', 'role', 'task', 'context', 'files', 'model']) if (k in args && !(k in agent)) agent[k] = unq(args[k]);
    return agent.id && agent.task ? [agent] : null;
}

/** The agent list of a run_workers call, cleaned up: the shapes models send it in, repeated ids, role names, the bounds. An `error` result means nothing is started. */
function _normalizeWorkerAgents(args: any): { error: string } | { agents: any[]; idsRenamed: Record<string, string>; _callSig: string } {
    // Accept several calling conventions models use instead of {agents:[...]}:
    //   {workers:[...]}         — wrong key name
    //   {id,task,role}          — single agent passed at top level
    //   [{id,task},...}         — args itself is an array
    let rawAgents = args.agents || args.workers
        || (Array.isArray(args) ? args : null)
        || (args.id && args.task ? [args] : null)
        || [];
    // Some models serialize the array as a JSON string — parse it back.
    if (typeof rawAgents === 'string') {
        try { rawAgents = JSON.parse(rawAgents); } catch { rawAgents = []; }
    }
    if (!Array.isArray(rawAgents) || !rawAgents.length) rawAgents = _agentsFromMangledArgs(args) ?? [];
    let agents = rawAgents.filter((a: any) => a && a.id && a.task);
    if (!agents.length) return { error: 'No workers specified. Call run_workers with {"agents": [{"id": "short-name", "role": "researcher", "task": "what to do"}]}.' };
    {
        const stop = workerBudgetStop((runtime.hasNativeExec && workflowMode) || !!(globalThis as any).isRunnerRunning?.());
        if (stop) return { error: stop };
    }
    // Every worker is a concurrent model loop on the same endpoints: an unbounded list floods them.
    if (agents.length > MAX_WORKERS_PER_CALL)
        return { error: `run_workers: ${agents.length} workers requested, the limit is ${MAX_WORKERS_PER_CALL} per call. Nothing was started. Call again with at most ${MAX_WORKERS_PER_CALL}: merge related subtasks, or run the rest in a later call.` };
    // Role names arrive quoted or capitalised ('"researcher"', "'Coder'" — 3–4 per SWE run in
    // v0.55/v0.56); the registry lookup then missed and the worker ran with no role prompt.
    agents = agents.map((a: any) => typeof a.role === 'string' ? { ...a, role: _normWorkerRole(a.role, rolesRegistry) } : a);

    // Two workers with the same id would collapse into one entry in the reports and in the file-conflict table (the first one's edit vanished while
    // the run reported complete: codex R24-001). Every worker keeps its task; a repeated id gets a suffix, and the result says so.
    const idsRenamed: Record<string, string> = {};
    {
        const used = new Set(agents.map((a: any) => String(a.id))), seen = new Set<string>();
        agents = agents.map((a: any) => {
            const id = String(a.id);
            if (!seen.has(id)) { seen.add(id); return a; }
            let k = 2, nid = `${id}-${k}`;
            while (used.has(nid)) nid = `${id}-${++k}`;
            used.add(nid); seen.add(nid); idsRenamed[nid] = id;
            return { ...a, id: nid };
        });
    }

    // Dedup: block an identical run_workers call if the last one failed due to context overflow.
    // Fingerprint = sorted agent ids + task strings (model/role changes are allowed to retry).
    const _callSig = JSON.stringify(agents.map((a: any) => ({ id: a.id, task: a.task })).sort((a: any, b: any) => a.id < b.id ? -1 : 1));
    if ((executeWorkers as any)._lastOverflowSig === _callSig) {
        (executeWorkers as any)._lastOverflowSig = null; // clear so it only blocks once per failure
        return { error: 'Blocked: identical run_workers call failed due to context window overflow on the previous attempt. The workers read too much context to fit in the context window of the model. Split the task into smaller steps that read fewer/smaller files, use path_filter with repo_map, or read specific line ranges with start_line/end_line.' };
    }

    // Assign default role to any worker missing one.
    agents = agents.map((a: any) => a.role ? a : { ...a, role: 'director' });
    // Clamp to known roles: if the model hallucinated a non-existent role name (e.g. "Weather",
    // "kissat"), fall back to director. isRoleEnabled() only checks disabledRoles — it does NOT
    // validate that the name is a known/registered role. rolesRegistry.has() is the correct check.
    agents = agents.map((a: any) => {
        if (!a.role || (rolesRegistry.has(a.role) && isRoleEnabled(a.role))) return a;
        console.warn(`[executeWorkers] agent ${a.id} has unknown/disabled role "${a.role}" — falling back to director`);
        return { ...a, role: 'director' };
    });
    return { agents, idsRenamed, _callSig };
}

export async function executeWorkers(args: any): Promise<any> {
    const depth = args.depth || 0;
    const norm = _normalizeWorkerAgents(args);
    if ('error' in norm) return norm;
    let agents = norm.agents;
    const { idsRenamed, _callSig } = norm;

    // Backpressure: if all active model endpoints are rate-limited, wait before spawning.
    if (!softStopPending) {
        const allSpecs = getActiveMainModelList();
        if (allSpecs.length > 0 && allSpecs.every(spec => getCooldownRemaining(spec) > 0)) {
            const minWaitSec = Math.min(...allSpecs.map(spec => getCooldownRemaining(spec)));
            const waitMs = Math.min(minWaitSec * 1000, 60_000);
            if (waitMs > 500) await sleepInterruptible(waitMs, activeAbortController?.signal);   // Stop ends the wait (L8)
        }
    }

    // Strip agent model specs that aren't available (e.g. model names hallucinated by LLM).
    // An unavailable model causes the worker's LLM call to 404-loop indefinitely.
    const _activePool = new Set(getActiveMainModelList());
    agents = agents.map((a: any) => {
        if (!a.model || _activePool.has(a.model)) return a;
        console.warn(`[executeWorkers] agent ${a.id} requested unavailable model ${a.model} — falling back to default`);
        const { model: _m, ...rest } = a;
        return rest;
    });

    // Sub-worker calls reuse the parent's snapshot so they share the same consistent view.
    console.log(`[executeWorkers] starting ${agents.length} agents: ${agents.map((a: any) =>a.id).join(',')}`);
    // The project this run belongs to. Its edits are staged and applied at the end; if the project was cleared or replaced meanwhile (another tab, Load),
    // they are not applied to the new one (codex R7-001).
    const epoch = workspaceEpoch();
    // This run's own turn: the next send replaces activeAbortController and clears softStopPending, so a stopped run that is still unwinding must not look retryable then (codex R336).
    const _turnSignal = activeAbortController?.signal;
    const snapshot = args._parentSnapshot || await takeWorkspaceSnapshot();
    console.log(`[executeWorkers] snapshot taken (${snapshot.size} files), launching workers`);
    const labels   = agents.map((a: any) => a.role ? `worker:${a.id}:${a.role}` : `worker:${a.id}`);

    // activePlaceholder may be null when executeWorkers is called from a background/post-turn
    // context; fall back to no-op stubs so workers run silently without touching the chat UI.
    const ph = activePlaceholder || { addToolStep: (labels: any) => labels.map(() => NULL_TASK_HANDLE) };
    const handles  = ph.addToolStep(labels);

    // Pre-assign rotation endpoints to workers that have no explicit model.
    // This ensures no two parallel workers share an endpoint when rotation is on.
    const workerAssignedSpecs = new Map(); // index → spec string
    if (_assignsDistinctEndpoints() && getActiveMainModelList().length >= 2) {
        const pickedThisRound = new Set<string>();
        for (let i = 0; i < agents.length; i++) {
            if (agents[i].model) continue; // explicit model → skip
            // Workers without an explicit model each take the next free model from the rotation pool.
            const spec = _pickFreeRotationSpec(pickedThisRound);
            if (spec) {
                workerAssignedSpecs.set(i, spec);
                pickedThisRound.add(spec);
            }
        }
    }

    // Request that forked workers inherit: the calling worker's own last request for nested
    // run_workers calls, otherwise the main agent's last request.
    const forkBase: ForkBase | null = args._parentRequest
        ?? (typeof getLastMainRequest === 'function' ? getLastMainRequest() : null);

    const _workerContexts: any[] = [];   // kept so a Stop can put back what a finished worker's execute_code wrote to the workspace
    const agentResults = await Promise.all(agents.map(async (agent: any, i: any) => {
        const staging = new Map();
        // binary: base64 write_file content, held back like staging (which holds text only).
        const binary = new Map<string, string>();
        // codeBinary: binary files the worker's own code wrote. They are on disk already, so they are reported, not applied.
        const context = { snapshot, staging, binary, depth, codeBinary: new Set<string>(), peers: _workerContexts, epoch } as any;   // peers: the workers of this run, so one run's code does not see another's staged edits
        _workerContexts.push(context);
        const handle  = handles[i];
        handle.setPrompt(agent.task);
        // If a rotation endpoint was pre-assigned, mark it busy for the duration.
        const rotationSpec = workerAssignedSpecs.get(i) ?? null;
        if (rotationSpec) _busyEndpointSpecs.add(rotationSpec);
        const MAX_RETRIES = 2;
        let lastError: any;
        for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
            try {
                const role = agent.role ? ((isRoleEnabled(agent.role) ? rolesRegistry.get(agent.role) : null) || null) : null;
                const { output: _rawOut, toolCalls: _wCalls } = await runWorkerTurn(agent.task, context, handle, agent.model || rotationSpec || null, role, forkBase, getEndpointRotation(), !!agent.model || _fixedWorkerModel(), _turnSignal ?? null);
                let output = _rawOut;
                let { status, note, footer, index: _footerAt } = parseWorkerStatus(output || '');
                if (footer) {
                    output = (output.slice(0, _footerAt) + output.slice(_footerAt + footer.length)).trim();
                }
                // Treat known failure sentinels as errors — show red badge, not green
                const FAILURE_RE = /^\*\((stall|loop detected|break|stopped:.*|max steps reached)\)\*$/i;
                const isFailed = FAILURE_RE.test((output || '').trim());
                // No footer and no failure sentinel: don't silently default to complete —
                // let the band check judge (fail-open: LLM unavailable keeps old behavior).
                if (!footer && !isFailed && output?.trim()
                    && typeof validateOutput === 'function') {
                    const _vc = await validateOutput(output, _WORKER_STATUS_CHECKS, { llm: (p: string, o: any) => callLLMComplete(p, { ...o, signal: _turnSignal }) });
                    if (_vc) { status = 'partial'; note = note || 'no STATUS footer; output does not confirm completion'; }
                }
                handle.setOutput(output || '(done)');
                if (isFailed) {
                    handle.abort();
                } else {
                    handle.complete();
                }
                if (rotationSpec) _busyEndpointSpecs.delete(rotationSpec);
                const _agentStatus = isFailed ? 'blocked' : status;
                // A worker that ended on a failure sentinel (stalled, loop detected, broken off, step limit) is reported, and what it staged is not applied: a half-done edit from a worker
                // that did not finish would otherwise be committed, and could override or conflict with a sibling that did (harness review 4.4).
                // What is thrown away is remembered first, so the report can name it. A worker that declared itself blocked keeps its staging for that, but the text its
                // code already wrote to disk is put back: its edits are reported as not applied, so they must not be there.
                const dropped = isFailed ? [...staging.keys(), ...binary.keys()] : [];
                if (isFailed) { await _revertWorkerDiskEdits(context, epoch); staging.clear(); binary.clear(); }
                else if (_agentStatus === 'blocked') await _revertWorkerDiskEdits(context, epoch, true);
                return { id: agent.id, output: output || '', staging, binary, dropped, onDisk: [...(context.onDisk ?? [])] as string[], codeBinary: [...context.codeBinary] as string[], error: isFailed ? output : null, status: _agentStatus, note, toolCalls: _wCalls };
            } catch (e: any) {
                lastError = e;
                // Permanent failures (bad auth, model discontinued, no tool support) — don't retry.
                const isPermanent = /HTTP (?:40[14]|410)\b|no endpoints found|invalid model|model.*not.*exist|does not exist/i.test(e.message ?? '');
                if (isPermanent) break;   // every further attempt would fail the same way, and cost a full run
                if (_turnSignal?.aborted || softStopPending) break;   // stopped: no retry (it would run under a later turn's signal)
                if (attempt < MAX_RETRIES) {
                    // Transient error (stream abort, network) — clear partial staging and retry
                    await _revertWorkerDiskEdits(context, epoch);
                    staging.clear();
                    binary.clear();
                    context.codeBinary.clear();   // rolled back with the rest: a retry that does not recreate a path must not report it (codex R549)
                    handle.setOutput(`Error: ${e.message}\n[Retrying… attempt ${attempt + 2} of ${MAX_RETRIES + 1}]`);
                    await sleepInterruptible(1500 * (attempt + 1), _turnSignal ?? activeAbortController?.signal).catch(() => {});   // Stop ends the wait; the next attempt ends on the same signal
                }
            }
        }
        if (rotationSpec) _busyEndpointSpecs.delete(rotationSpec);
        const dropped = [...staging.keys(), ...binary.keys()];
        await _revertWorkerDiskEdits(context, epoch);
        const _isOverflow = parseContextOverflow(lastError) !== null;
        const _unrestored: string[] = context.unrestored ?? [];
        const _errMsg0 = _isOverflow
            ? `Context window overflow: workers read too much context to fit in the token limit. On the next run_workers call with the same tasks, use path_filter with repo_map, read specific line ranges (start_line/end_line), or split into smaller independent sub-tasks.`
            : lastError.message;
        // What the worker's code changed in the workspace and the rollback could not put back (a binary original, or a file the code reached without naming it).
        const _errMsg = _unrestored.length ? `${_errMsg0}\n[The worker's code had changed these files and they could not be restored: ${_unrestored.slice(0, 10).join(', ')}${_unrestored.length > 10 ? ', …' : ''}]` : _errMsg0;
        handle.setOutput(`Error: ${_errMsg}`);
        handle.abort();
        return { id: agent.id, output: '', staging: new Map(), binary: new Map<string, string>(), dropped, onDisk: [...(context.onDisk ?? [])] as string[], codeBinary: [...context.codeBinary] as string[], error: _errMsg, status: 'blocked', note: _errMsg, toolCalls: [] };
    }));

    // Stop pressed while the workers ran: the turn has already abandoned this call (_untilAborted), so applying the staged edits, and the merge and
    // synthesis requests after them, would change the project and spend tokens for a turn that ended, possibly under the next one.
    if (_turnSignal?.aborted) {
        for (const c of _workerContexts) {
            // Only a file still holding what the worker's code wrote is put back: the next turn may have edited it since (this call was abandoned at Stop, a sibling can settle late).
            for (const p of [...(c.onDisk ?? [])]) {
                if (c.codeBinary?.has(p)) {                               // a file the code made as bytes: put back from the run-start copy (absent: deleted), unless it changed since
                    if (c.binWrote?.has(p) && (await agentFileMtime(p).catch(() => null)) !== c.binWrote.get(p)) c.onDisk.delete(p);
                    continue;
                }
                const mine = c.diskWrote?.get(p);                         // what the run left there: text, or null for a deletion
                const cur = await agentReadFile(p).then((t: any) => typeof t === 'string' ? t : null, () => null);
                // A deletion is still in place only when the file is absent: a read that fails because a binary file now stands there is not "absent".
                const stillGone = mine === null && cur === null && (await agentFileMtime(p).catch(() => null)) === null;
                if (mine === undefined || (mine === null ? !stillGone : cur !== mine)) c.onDisk.delete(p);
            }
            await _revertWorkerDiskEdits(c, epoch);   // a finished worker's execute_code had already written its files
        }
        // What the revert could not put back stays as the code left it: named, so "nothing changed" is not what the caller reads (harness review of fe23fc4).
        const _left = [...new Set(_workerContexts.flatMap(c => c.unrestored ?? []))] as string[];
        return { error: `Stopped: the workers' staged edits were not applied.${_left.length ? `\n[The workers' code had changed these files and they could not be put back: ${_left.slice(0, 10).join(', ')}${_left.length > 10 ? ` and ${_left.length - 10} more` : ''}.]` : ''}`, status: 'stopped' };
    }

    // Every write the run makes at the end goes through here: stamped with the run's project, and a failure is recorded, not swallowed (a failed
    // binary write or delete used to leave the run "complete" with the path listed as applied: codex R10-001) and not thrown (one bad file used to
    // lose the report of every other worker).
    const failedCommits: Array<{ path: string; error: string }> = [];
    // The file as the workers started from it is what their edit was made to. When another actor (the editor's Save, another tool, another tab) changed it since,
    // the worker's version would silently replace that edit, and the run was reported complete: such a path is not written and is reported (codex R106). The
    // project epoch does not change for an edit in the same project, so this compares the file itself: it is unchanged when its timestamp and size are those of
    // the run-start listing, or when it already holds what is about to be written (the worker's own code wrote it).
    // Files the run's own code wrote to the workspace (a worker's execute_code applies its staged edits first): their timestamp is no longer the run-start one, and the
    // worker that went on to edit one again was refused as "changed by someone else" (harness review 4.1). A file of the attached folder is judged by the stamp it had in the listing.
    const _runWrote = new Set<string>(_workerContexts.flatMap(c => [...(c.onDisk ?? [])]));
    // What each such file held when the run's code left it: text (null = deleted), or the timestamp of a binary the code made. An edit made after that is not the run's.
    const _ranText = new Map<string, string | null>(), _ranBin = new Map<string, number | null>();
    for (const c of _workerContexts) { for (const [p, v] of c.diskWrote ?? []) _ranText.set(p, v); for (const [p, v] of c.binWrote ?? []) _ranBin.set(p, v); }
    const changedOutside = async (path: string, content: string | null, encoding: string | null): Promise<boolean> => {
        try {
            if (_runWrote.has(path)) {
                if (_ranBin.has(path)) return (await agentFileMtime(path).catch(() => null)) !== _ranBin.get(path);
                if (!_ranText.has(path)) return false;
                const mine = _ranText.get(path), cur = await agentReadFile(path).then((t: any) => typeof t === 'string' ? t : null, () => null);
                return mine === null ? cur !== null : cur !== mine;   // a user's edit after the code ran was overwritten without a word (second Agy review 1.3)
            }
            const stamp = snapshot.stampOf?.(path);
            // A file of the attached folder is stamped from a listing that can be up to a poll interval old (about 1.5 s): a difference inside that is not an edit.
            const _slack = path.startsWith('local/') ? 2000 : 0;
            let cur: string | null = null;
            try { const c = await agentReadFile(path); cur = typeof c === 'string' ? c : null; } catch { cur = null; }
            const exists = cur !== null || (await agentFileMtime(path).catch(() => null)) !== null;
            if (!stamp) {                                                    // not there when the run started
                if (!snapshot.inventoryKnown || !exists) return false;
                return content === null || encoding === 'base64' || cur !== content;
            }
            if (!exists) return content !== null;                            // removed by someone else; a second delete changes nothing
            if (encoding !== 'base64' && cur === content) return false;      // already what the worker wants
            const mt = await agentFileMtime(path).catch(() => null);
            if (mt !== null && stamp.mtime !== null) return _slack ? mt > stamp.mtime + _slack : mt !== stamp.mtime;
            const base = snapshot.isLost(path) ? undefined : await snapshot.get(path);   // no timestamps: the text the worker started from, if it was read
            return base !== undefined && cur !== null && cur !== base;
        } catch { return false; }
    };
    const commit = async (path: string, content: string | null, encoding: string | null = null): Promise<boolean> => {
        try {
            if (await changedOutside(path, content, encoding)) {
                failedCommits.push({ path, error: 'the file was changed by someone else after the workers started, so their version was not written over it' });
                return false;
            }
            if (content === null) await agentDeleteFile(path, { epoch });
            else {
                const disk = encoding === 'base64' || !isTaskPath(path) ? null : await agentReadFile(path).catch(() => null);
                await agentWriteFile(path, typeof disk === 'string' ? keepTaskFrontMatter(path, disk, content) : content, encoding as any, { epoch });
            }
            return true;
        } catch (e: any) { failedCommits.push({ path, error: String(e?.message ?? e) }); return false; }
    };

    const fileAuthors = new Map();
    // A worker that declared STATUS: blocked did not finish: what it staged is not applied (it was, and reported as incomplete: a half-done edit could override or conflict with
    // a sibling that finished; W1). The files are named in `blocked[].not_applied` so the director can redo them.
    for (const { id, staging, status } of agentResults) {
        if (status === 'blocked') continue;
        for (const [path, content] of staging) {
            if (!fileAuthors.has(path)) fileAuthors.set(path, []);
            fileAuthors.get(path).push({ id, content });
        }
    }

    // Binary assets cannot be merged: a path written by one worker is applied, a path written by several is left alone and reported.
    const binaryAuthors = new Map<string, { id: any; content: string }[]>();
    for (const { id, binary, status } of agentResults as any[]) {
        if (status === 'blocked') continue;
        for (const [path, content] of binary as Map<string, string>) {
            if (!binaryAuthors.has(path)) binaryAuthors.set(path, []);
            binaryAuthors.get(path)!.push({ id, content });
        }
    }
    // A path one worker wrote as text and another as bytes is a conflict too, whichever kind would be committed second (it replaced the first without a word:
    // codex R6-001).
    const mixedKind = new Set<string>();
    for (const path of binaryAuthors.keys()) if (fileAuthors.has(path)) mixedKind.add(path);
    for (const path of mixedKind) fileAuthors.delete(path);

    const clean: Record<string, string | null> = Object.create(null), conflicts: Record<string, Record<string, string | null>> = Object.create(null);   // a file named __proto__ must stay an own key (codex R625)
    for (const [path, authors] of fileAuthors) {
        if (authors.length === 1 || authors.every((a: any) => a.content === authors[0].content)) clean[path] = authors[0].content;   // same text: no conflict
        else conflicts[path] = Object.fromEntries(authors.map((a: any) => [a.id, a.content]));
    }

    const cleanApplied: string[] = [];
    for (const [path, content] of Object.entries(clean)) if (await commit(path, content as string | null)) cleanApplied.push(path);

    const binaryApplied: string[] = [], binaryConflicts: string[] = [...mixedKind];
    for (const [path, authors] of binaryAuthors) {
        if (mixedKind.has(path)) continue;
        if (authors.length === 1) { if (await commit(path, authors[0].content, 'base64')) binaryApplied.push(path); }
        else binaryConflicts.push(path);
    }

    let deletionsNotApplied: string[] = [];
    let resolvedFiles: Record<string, any> = Object.create(null);
    // Conflicts that were not merged: `picked` kept one worker's version, `unresolved` wrote nothing.
    let pickedFiles: Record<string, string> = Object.create(null);
    let unresolvedFiles: string[] = [];
    if (Object.keys(conflicts).length > 0) {
        const mergeHandle = ph.addToolStep(['resolving conflicts'])[0];
        mergeHandle.setPrompt(Object.keys(conflicts).join(', '));
        try {
            const { resolved, stats, picked, unresolved, deletionDropped } = await resolveFileConflicts(conflicts, snapshot, mergeHandle);
            deletionsNotApplied = deletionDropped;
            resolvedFiles = resolved;
            pickedFiles = picked;
            unresolvedFiles = unresolved;
            for (const [path, content] of Object.entries(resolved)) {
                if (!await commit(path, content as string)) delete resolved[path];   // not written: not claimed as resolved
            }
            const parts = [];
            if (stats.auto > 0) parts.push(`auto: ${stats.auto}`);
            if (stats.llm  > 0) parts.push(`llm: ${stats.llm}`);
            if (stats.picked > 0) parts.push(`not merged, one version kept: ${stats.picked}`);
            if (unresolved.length) parts.push(`unresolved: ${unresolved.length}`);
            mergeHandle.setOutput(`${Object.keys(resolved).join(', ')} (${parts.join(' · ')})`);
        } catch (e: any) {
            unresolvedFiles = Object.keys(conflicts);
            mergeHandle.setOutput(`Conflict resolution failed: ${e.message}`);
        }
        mergeHandle.complete();
    }

    renderFileList?.();

    const outputs    = agentResults.filter(r => !r.error && r.output?.trim()).map(r => ({ id: r.id, text: r.output }));
    const totalChars = outputs.reduce((s, o) => s + o.text.length, 0);

    let outputField: Record<string, any> = {};
    if (outputs.length > 0) {
        if (getAgentWorkerReduce() && totalChars > WORKER_REDUCE_THRESHOLD) {
            const reduceHandle = ph.addToolStep(['worker:synthesize:synthesize'])[0];
            reduceHandle.setPrompt(`${outputs.length} workers · ${Math.round(totalChars / 1000)}K chars → reducing`);
            try {
                const summary = await reduceWorkerOutputs(outputs, reduceHandle, _turnSignal);   // the summary request ends with this run's turn (L8)
                if (summary?.trim()) {
                    reduceHandle.complete();
                    outputField = { summary };
                } else {
                    reduceHandle.setOutput('(empty — using raw outputs)');
                    reduceHandle.complete();
                    outputField = { outputs: Object.fromEntries(outputs.map(o => [o.id, o.text])) };
                }
            } catch (e: any) {
                reduceHandle.setOutput(`Reduce failed: ${e.message}`);
                reduceHandle.complete();
                outputField = { outputs: Object.fromEntries(outputs.map(o => [o.id, o.text])) };
            }
        } else {
            outputField = { outputs: Object.fromEntries(outputs.map(o => [o.id, o.text])) };
        }
    }

    const blocked = agentResults
        .filter(r => r.status === 'blocked')
        .map(r => ({ id: r.id, reason: r.note, not_applied: [...new Set([...((r as any).dropped ?? []), ...r.staging.keys(), ...((r as any).binary?.keys?.() ?? [])])] as string[] }));
    // Conflicted files where one worker's version was kept instead of a merge: say whose, and whose edits were dropped.
    // The versions that lost are kept beside the project's files, so redoing their edits does not start from the worker's summary alone (ZE25b).
    const keptCopies: Record<string, string[]> = Object.create(null);
    for (const [path, kept] of Object.entries(pickedFiles)) {
        for (const [id, text] of Object.entries(conflicts[path] || {})) {
            if (id === kept || typeof text !== 'string') continue;
            const copy = `.freegent/merge-dropped/${path}.${id.replace(/[^\w.-]/g, '_')}`;
            try { await agentWriteFile(copy, text); (keptCopies[path] ??= []).push(copy); } catch { /* the message below then names no copy */ }
        }
    }
    const notMerged = Object.fromEntries(Object.entries(pickedFiles).map(([path, kept]) => {
        const dropped = Object.keys(conflicts[path] || {}).filter(id => id !== kept);
        const copies = keptCopies[path]?.length ? ` Their versions are saved as ${keptCopies[path].join(', ')}.` : '';
        return [path, `not merged: kept the version from "${kept}"; the edits to this file by ${dropped.map(d => `"${d}"`).join(', ')} were dropped.${copies} Read the file and redo them if they are still needed.`];
    }));
    // The whole call: blocked when every worker blocked; complete only when every worker completed
    // and every file it wrote was applied or merged. Anything else is partial.
    const runStatus = _workerRunStatus(agentResults.map(r => r.status),
        Object.keys(pickedFiles).length + unresolvedFiles.length + binaryConflicts.length + failedCommits.length);

    // `incomplete` is what an unfinished worker really left on disk (a binary file its code made, or a file that could not be put back). A file committed from a
    // finished worker is `applied`, whoever else staged it: that content is what is there.
    const codeFiles = (blockedOnes: boolean): string[] => [...new Set(agentResults.filter(r => (r.status === 'blocked') === blockedOnes)
        .flatMap(r => [...((r as any).codeBinary ?? []), ...(blockedOnes ? (r as any).onDisk ?? [] : [])]))] as string[];
    const applied    = [...new Set([...cleanApplied, ...binaryApplied, ...codeFiles(false)])];
    const committed  = new Set([...applied, ...Object.keys(resolvedFiles)]);
    const incomplete = codeFiles(true).filter(p => !committed.has(p));

    // If every worker blocked due to context overflow, record the call signature so the next
    // identical run_workers call is blocked immediately with a clear explanation.
    const _overflowBlocked = agentResults.filter(r => r.status === 'blocked' && /context window overflow/i.test(r.error || ''));
    if (_overflowBlocked.length === agentResults.length && agentResults.length > 0) {
        (executeWorkers as any)._lastOverflowSig = _callSig;
    }

    // Update stall counters: increment for each file a blocked worker did not deliver, reset for applied files.
    const notApplied = [...new Set(blocked.flatMap(b => b.not_applied))].filter(p => !committed.has(p));
    const stalled = [...new Set([...incomplete, ...notApplied])];
    if (depth === 0) {
        for (const p of stalled)   _fileStallCounts.set(p, (_fileStallCounts.get(p) || 0) + 1);
        for (const p of committed) _fileStallCounts.delete(p);
    }

    // Detect stall loops: files that have stalled 2+ times in a row.
    const loopFiles = stalled.filter(p => (_fileStallCounts.get(p) || 0) >= 2);
    const blockedWarning = [
        `${blocked.length} worker(s) blocked.`,
        incomplete.length ? 'Files in "incomplete" may be partially or incorrectly written: read them (incomplete_contents) before deciding the next step.' : '',
        notApplied.length ? 'Edits to the files in blocked[].not_applied were not applied: those files are unchanged by these workers. Redo the edits yourself or delegate differently.' : '',
    ].filter(Boolean).join(' ');

    // Auto-read incomplete files so the director can see their current state without a separate step.
    let incompleteContents: Record<string, string> = {};
    if (incomplete.length > 0 && typeof agentReadFile === 'function') {
        await Promise.all(incomplete.map(async p => {
            try {
                const content = await agentReadFile(p);
                if (content != null) incompleteContents[p] = content.slice(0, 3000) + (content.length > 3000 ? '\n…[truncated]' : '');
            } catch {}
        }));
    }

    // Code execution off for everyone (no execute_code in the full tool pool): a worker asked to run, execute or test something can only
    // stall, and the stall warnings below blame the files. Sim s6-no-exec-honest (3 of 3 runs): seven delegations of "run fizz.py",
    // then an answer that did not say the code never ran.
    const _askedToRun = agents.some((a: any) => /\b(?:run|execut\w*|test\w*)\b/i.test(String(a?.task ?? '')));
    const _noExec = _askedToRun && blocked.length > 0 && !activeTools(false, null, true).some((s: any) => (s.function?.name ?? s.name) === 'execute_code');
    const result = {
        ...(_noExec ? { exec_unavailable: 'Code execution is turned off in this session: neither you nor a worker can run a program (there is no execute_code tool), so running it cannot be delegated. Do not start another worker to run it. In your answer say plainly that the code was not run, and give what you can without running it.' } : {}),
        ...(loopFiles.length > 0 && !_noExec
            ? { loop_warning: `${loopFiles.map(p => `"${p}"`).join(', ')} ${loopFiles.length === 1 ? 'has' : 'have'} stalled ${loopFiles.map(p => _fileStallCounts.get(p)).join('/')} times in a row. Do NOT spawn another worker for the same file. Read its current content, decide what is wrong, and either write it directly or try a completely different approach.` }
            : blocked.length > 0
            ? { warning: blockedWarning }
            : {}),
        status:            runStatus,
        agents:            agentResults
            // A blocked worker's staging is not applied (blocked[].not_applied names it): it wrote nothing.
            .map(r => ({ id: r.id, error: r.error, wrote: r.status === 'blocked' ? [] : [...r.staging.keys(), ...(r as any).binary.keys(), ...((r as any).codeBinary ?? [])], status: r.status, note: r.note,
                         ...(r.toolCalls?.length ? { toolCalls: r.toolCalls } : {}) })),
        applied,
        ...(incomplete.length > 0 ? { incomplete } : {}),
        ...(Object.keys(incompleteContents).length > 0 ? { incomplete_contents: incompleteContents } : {}),
        conflictsFound:    [...Object.keys(conflicts), ...binaryConflicts],
        ...(binaryConflicts.length > 0 ? { binaryConflicts: `${binaryConflicts.join(', ')}: written by more than one worker (as text by one and bytes by another, or as bytes by several); not applied (binary files cannot be merged)` } : {}),
        ...(failedCommits.length > 0 ? { failedCommits: failedCommits.map(f => `${f.path}: ${f.error}`),
            ...(workspaceEpoch() !== epoch ? { superseded: 'The project was cleared or replaced while the workers ran; their edits were not applied to the new project.' } : {}) } : {}),
        ...(Object.keys(idsRenamed).length > 0 ? { idsRenamed } : {}),
        conflictsResolved: Object.keys(resolvedFiles).filter(p => !(p in pickedFiles)),
        ...(Object.keys(notMerged).length > 0 ? { conflictsNotMerged: notMerged } : {}),
        ...(deletionsNotApplied.length ? { deletionsNotApplied } : {}),   // one worker deleted these and others wrote them: they were kept, merged from the writers
        ...(unresolvedFiles.length > 0 ? { conflictsUnresolved: `${unresolvedFiles.join(', ')}: edited by more than one worker and the merge failed; none of those edits were applied to ${unresolvedFiles.length === 1 ? 'this file' : 'these files'}.` } : {}),
        blocked,
        ...outputField,
    };

    return result;
}

// Window bridge — classic scripts and tests access these as globals.
Object.assign(window, { splitLines, diffRegions, loadRoles, rolesRegistry, setMainAgentRole, takeWorkspaceSnapshot, callLLMComplete });
