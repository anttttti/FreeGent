// system-prompt.js — FreeGent: main-agent system prompt builder
// Depends on config.js globals (agentsContext, skillsRegistry, activeSkills, _hasBashOrCode,
//   getSearchProvider, getSandboxProvider, getAgentConcisePrompts,
//   getAgentPlanMode, getAgentPromptTemplate, getContextThreshold,
//   getImageModel, getAudioModel, getVideoModel) and state.js (mainAgentRole).
import { _filterRoleBody } from './workers.js';
import { mcpServerInstructionsBlock } from './mcp.js';
import { _skillRequiresUnmet, skillBody, _skillExcludedForRole, _skillExcludedForMode } from './skill-guidance.js';
import { runtime } from './runtime.js';
import { renderRoleTemplate } from './role-template.js';
import { getRoleBodyTpl, getSandboxProvider, isToolActive, getRoleBody, getImageModel, getAudioModel, getVideoModel, getSearchProvider, getAgentPromptTemplate, skillsRegistry, activeSkills, getMode } from './config.js';
import { mainAgentRole, _sessionToolFilter } from './state.js';

// Shared environment detection helpers — called by buildSystemPrompt and exported for workers.ts.

export function _buildWorkspaceDesc(): string {
    const _n = runtime.hasNativeExec;
    if (_n && typeof fgTargetContainer !== 'undefined' && fgTargetContainer) {
        return `Files are in the task container filesystem. \`read_file\`, \`write_file\`, and \`execute_code\` all operate inside the container — use paths as-is (e.g. \`/testbed/file.py\`, \`repo/main.py\`). No "local/" prefix.`;
    }
    if (_n) {
        return `Files are on the native filesystem at relative paths from the workspace root. \`read_file\`, \`write_file\`, and \`execute_code\` access the real filesystem directly. No "local/" prefix needed.`;
    }
    // "local/" paths only exist while a folder is synced via the File System Access API —
    // instructing the prefix unconditionally sent models writing to local/… and failing
    // with "No local folder open" when nothing was synced (fg-chat 2026-07-16).
    const _localSynced = typeof hasLocalFolder === 'function' && hasLocalFolder();
    if (_localSynced) {
        // Only a live folder handle writes to disk; an imported snapshot is browser-only until the user exports or reconnects it (codex R343).
        const _disk = typeof hasFsaFolder === 'function' ? hasFsaFolder() : true;
        return `Files live in the user's browser (IndexedDB). "local/" files are ${_disk ? 'in a folder from the user\'s filesystem — changes write to disk' : 'an imported copy of a folder from the user\'s filesystem — changes stay in the browser, not on disk, until the user exports them or reconnects the folder'}. Use "local/" prefix for all local paths (e.g. "local/src/main.js").`;
    }
    // WASM bash: workspace files are pre-loaded at /workspace; bash is the primary file tool.
    if (typeof getSandboxProvider === 'function' && getSandboxProvider() === 'wasm' && browserBashAvailable()) {
        return 'Files live in the browser workspace. Use plain relative paths everywhere: `src/main.js` names the same file in read_file/write_file, check_page and the preview, and in bash, Python and JavaScript, which all start in the workspace directory (mounted at `/workspace`, so `/workspace/src/main.js` also works). Changes made by code sync back to the workspace automatically.';
    }
    // Check if the individual file tools are enabled (they're OPT_IN, off by default).
    if (isToolActive('read_file')) {
        return `Files live in the user's browser workspace (IndexedDB) — list_files, read_file, and write_file operate on it with plain relative paths (e.g. "src/main.js", "index.html"). No local folder is synced: "local/…" paths do not exist and will fail.`;
    }
    return `Files live in the user's browser workspace (IndexedDB) at plain relative paths (e.g. "src/main.js"). No local folder is synced: "local/…" paths do not exist and will fail.`;
}

export function _buildLangsDesc(): string {
    if (typeof _hasBashOrCode !== 'function' || !_hasBashOrCode()) return '';
    const _n = runtime.hasNativeExec;
    const _inContainer = _n && typeof fgTargetContainer !== 'undefined' && fgTargetContainer;
    if (_inContainer) return 'Languages: **python**, **bash**, **javascript** (Node.js). All run inside a task container — execute_code bash commands and file operations (read_file, write_file) route to the container filesystem.';
    if (_n) return 'Languages: **python** (python3, pip3), **bash** (shell + npm), **javascript** (Node.js) — all run in the workspace with real filesystem access.';
    const _l = typeof getSandboxProvider === 'function' && getSandboxProvider() === 'local';
    if (_l) return 'Languages: **python**, **bash**, **javascript** — run via local sandbox with workspace files at relative paths.';
    const _p = typeof pyodideStatus !== 'undefined' && (pyodideStatus === 'ready' || pyodideStatus === 'loading');
    const _wasm = typeof getSandboxProvider === 'function' && getSandboxProvider() === 'wasm' && browserBashAvailable();
    if (_wasm && _p) return 'Languages: **bash** (browser shell with Unix tools and curl/wget; starts in the workspace — use relative paths; builds, links and ownership changes require native execution), **python** (Pyodide via execute_code — files pre-loaded, writes sync back, micropip for extras), **javascript** (browser sandbox — Node-style fs/path over the same /workspace files as bash and python, no npm). Note: `python3` inside bash is also Pyodide and also starts in the workspace — use relative paths (`open(\'foo\')`).';
    if (_wasm)       return 'Languages: **bash** (browser shell with Unix tools and curl/wget; starts in the workspace — use relative paths; builds, links and ownership changes require native execution), **javascript** (browser sandbox — Node-style fs/path over the same /workspace files as bash, fetch, no npm).';
    if (_p) return 'Languages: **python** (Pyodide — files pre-loaded, writes sync back, micropip for extras) and **javascript** (browser sandbox — Node-style fs/path over the same /workspace files as python, no npm).';
    // Only what the configuration has: this line named bash and python in the branch that has neither (prompt review 2026-11-21 §1, item 7).
    return 'Languages: **javascript** (browser sandbox — Node-style fs/path over the /workspace files, no npm). Written files sync back to workspace.';
}

export function _buildEnvContext(): string {
    const _n = runtime.hasNativeExec;
    if (!_n) return '';
    const _inContainer = typeof fgTargetContainer !== 'undefined' && fgTargetContainer;
    const _langs = _buildLangsDesc();
    return _inContainer
        ? `\n## Environment\nRunning inside a Docker task container. \`read_file\`/\`write_file\`/\`execute_code\` operate on container paths — no "local/" prefix.${_langs ? `\n${_langs}` : ''}`
        : `\n## Environment\nRunning headless with native filesystem access. Use relative workspace paths.${_langs ? `\n${_langs}` : ''}`;
}

// Detect device input capabilities from browser media queries and navigator APIs.
// Called at prompt-build time so it reflects the actual device accessing the WebUI.
export function _buildDeviceContext(): string {
    // Only relevant in the browser (system-prompt.ts is also imported by headless workers).
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return '';

    const _mq = (q: string) => { try { return window.matchMedia(q).matches; } catch { return false; } };

    // Touch screen present?
    const _hasTouch = (typeof navigator !== 'undefined' && navigator.maxTouchPoints > 0)
        || _mq('(pointer: coarse)');

    // Primary pointer type: fine = mouse/trackpad/stylus (otherwise finger touch).
    const _pointerFine   = _mq('(pointer: fine)');

    // Hover capability: hover = mouse/trackpad present; none = touch-only.
    const _canHover = _mq('(hover: hover)');

    // Screen size category (logical pixels).
    const _w = typeof screen !== 'undefined' ? screen.width : 0;
    const _h = typeof screen !== 'undefined' ? screen.height : 0;
    // Headless (CLI, TUI; JSDOM reports a made-up screen) or no screen: there is no user device to describe.
    if ((window as any)._fgHeadless || !_w || !_h) return '';
    const _short = Math.min(_w, _h);  // shorter dimension = device width in portrait
    const _screenCat = _short < 600 ? 'phone' : _short < 1024 ? 'tablet' : 'desktop';

    // Synthesise a human-readable device summary.
    // A touch device with no hover = no physical keyboard or mouse.
    // A touch device that also has hover = tablet/laptop with attached input.
    const _inputParts: string[] = [];
    if (_hasTouch) _inputParts.push('touch screen');
    if (_pointerFine && _canHover) _inputParts.push('mouse or trackpad');
    else if (_pointerFine) _inputParts.push('stylus or fine pointer');
    const _inputDesc = _inputParts.join(' + ') || 'unknown input';

    const _kbNote = (_hasTouch && !_canHover)
        ? 'No physical keyboard or mouse detected — touch-only device.'
        : (_hasTouch && _canHover)
            ? 'Touch screen and pointing device (keyboard likely present).'
            : 'Mouse/trackpad input (keyboard assumed present).';

    const _screenDesc = `${_screenCat} screen (${_w}×${_h} logical px)`;

    return `\n## User's device\nInput: ${_inputDesc}. ${_kbNote} Screen: ${_screenDesc}.\n`
        + `When building apps or tools: use touch-friendly tap targets (≥44 px) on touch-only devices, `
        + `avoid keyboard shortcuts or hover-only interactions as the primary interface on touch-only devices.`;
}

/**
 * The text of a role's body. Precedence: saved JS source > saved plain text > built-in body_fn > static body.
 * Saved JS source is the full body_fn.toString() edited and saved via Settings → Roles: its function body is run so it has
 * the window globals (enabledTools, rolesRegistry, isToolActive …) exactly like body_fn does.
 */
export function parallelHintBlock(): string {
    return `\n## Batching calls
Put independent calls in the same reply (for example several read_file calls); they run together and save turns.`;
}

// Experiment lean_change: the smallest complete change (adapted from the "ponytail" lazy-senior-dev prompt, 2026-11-18). Round-two refcompare: the agent's
// change was a median 4.2 times the reference fix in changed lines (1.2 in runs that passed everything, 4.6 in the others).
export function leanChangeBlock(): string {
    return `\n## The smallest complete change
Before you write, read the task and the code it touches, and list every place the change must reach: callers, tests, fixtures, config, exports. Check what it could break. For a bug fix, search_workspace for every caller of the function you change before you edit, then fix the root cause once, in the shared code.
Then take the first option that fully works: (1) skip what nobody asked for, and name it in one line; (2) reuse what the codebase already has, the way nearby code does; (3) the standard library or the platform; (4) a dependency already installed, never a new one for a few lines; (5) otherwise the minimum code.
- Be lazy about the solution, never about the change: finish every part the task needs, including the callers, tests and fixtures your change breaks.
- No abstraction, wrapper, option, config or "for later" code nobody asked for. Deletion beats addition. Keep the structure and conventions the code already has. Code you move keeps its error handling and validation.
- The shortest working diff wins once you know everything it must touch. Between options of equal size, take the one that is right on edge cases.
- New non-trivial logic (a branch, a loop, a parser, money or security) gets one small test or assert-based check. Trivial changes need none.
- Never cut: validation at trust boundaries, error handling that prevents data loss, security, anything the user asked for.
Before COMPLETED, add one or two lines: what you skipped or did not check, and any risk the user must know.`;
}

export function resolveRoleBody(role: any): string {
    // A dynamic role's saved text is a template (role-template.ts): rendered against the tools that are on, never run as code. JavaScript an older version saved under
    // fg_role_body_fn_<name> is not run any more (it was evaluated with new Function in the page origin on every request).
    const tpl = getRoleBodyTpl(role.name);
    if (tpl) return renderRoleTemplate(tpl, (t: string) => typeof isToolActive === 'function' ? isToolActive(t) : false);
    return (typeof getRoleBody === 'function' ? getRoleBody(role.name) : null)
        || (typeof role.body_fn === 'function' ? role.body_fn() : (role.body || ''));
}

export function buildSystemPrompt(): string {
    // Date-only (no time) — placed at the END of the prompt so all preceding static content
    // stays in the vLLM prefix cache. Current time is injected on-demand by the 'datetime' rule
    // when the user's message contains time-related words.
    const _date = new Date().toLocaleDateString('sv-SE');   // the user's local date (YYYY-MM-DD); toISOString() is the UTC date, a day off for hours of every day (exploration F04)
    const _dateCtx = `\nCurrent date: ${_date}\n`;
    if (!mainAgentRole) return '';
    const _imgM = typeof getImageModel === 'function' ? getImageModel() : '';
    const _audM = typeof getAudioModel === 'function' ? getAudioModel() : '';
    const _vidM = typeof getVideoModel === 'function' ? getVideoModel() : '';
    // Only advertise run_workers model routing when run_workers is actually available —
    // the guidance is meaningless (and potentially confusing) when the tool is disabled.
    const _mediaCtx = (isToolActive('run_workers') && (_imgM || _audM || _vidM))
        ? `\n## Configured media models\n${_imgM ? `- Image: \`${_imgM}\`\n` : ''}${_audM ? `- Audio: \`${_audM}\`\n` : ''}${_vidM ? `- Video: \`${_vidM}\`\n` : ''}Use these as the \`model\` field in \`run_workers\` to route media-processing tasks to the right model.\n`
        : '';
    // Effective tool set = role.tools ∩ active-mode tools.  Passed to _filterRoleBody so that a
    // role whose .tools ceiling excludes a tool gets its body filtered even if that tool is
    // globally enabled — the model should only see tools it can actually call.
    const _effectiveToolSet: Set<string> | undefined = mainAgentRole.tools
        ? new Set([...mainAgentRole.tools].filter((t: string) => isToolActive(t)))
        : undefined;
    const _rawRoleBody = resolveRoleBody(mainAgentRole);
    const _mrBody = (typeof _filterRoleBody === 'function' ? _filterRoleBody : (b: string) => b)(_rawRoleBody, _effectiveToolSet);
    const _envCtx = _buildEnvContext();
    // Browser path (_buildEnvContext returns ''): still include workspace location and langs.
    // _buildLangsDesc is called inside _buildEnvContext for native paths, so only call it
    // here in the browser path (where _envCtx is '') to avoid a redundant second call.
    const _langsDesc = !_envCtx ? _buildLangsDesc() : '';
    const _wsCtx = !_envCtx
        ? `\n\n${_buildWorkspaceDesc()}${_langsDesc ? `\n${_langsDesc}` : ''}`
        : '';
    // Search-provider note — lets the model know which backend is active.
    const _sp  = typeof getSearchProvider === 'function' ? getSearchProvider() : 'auto';
    const _spNote = isToolActive('web_search') && _sp !== 'auto'
        ? `\n\n${_sp === 'wikipedia' ? 'web_search is Wikipedia only — no live web access.'
           : _sp === 'tavily'     ? 'web_search uses Tavily.'
           : _sp === 'brave'      ? 'web_search uses Brave Search.'
           : ''}`
        : '';
    const _honesty = '\n## Honesty\nOnly report what your tools actually return. Never fabricate file contents, search results, or code output.\nThink and reason in the language of the user\'s request (English unless they write otherwise) — never switch languages mid-task.';
    // The Settings "prompt template" (and the text the Free/Paid profiles ship in it): the main agent's own standing instructions. It had a getter, a
    // field and a place in every profile, and nothing read it (opencode §5).
    const _tpl = (typeof getAgentPromptTemplate === 'function' ? String(getAgentPromptTemplate() ?? '') : '').trim();
    const _tplCtx = _tpl ? `\n## Instructions from your settings\n${_tpl}\n` : '';
    const _deviceCtx = _buildDeviceContext();
    const _skillsCtx = (() => {
        const parts = [];
        for (const s of skillsRegistry.values()) {
            if (!activeSkills.has(s.name)) continue;
            if (s.requires_tools && s.requires_tools.split(',').some((t: string) => !isToolActive(t.trim()) || (_effectiveToolSet && !_effectiveToolSet.has(t.trim())))) continue;   // and inside the role's own tool ceiling (W3)
            if (_skillExcludedForRole(s, mainAgentRole.name?.toLowerCase() ?? null) || _skillExcludedForMode(s)) continue;   // an always-on skill is excluded for a role or a mode like a triggered one (W3)
            if (_skillRequiresUnmet(s)) continue;   // a required setting is off: the same rule as for a triggered skill (codex R37-001)
            // skillBody: a dynamic (body_fn) skill has body '' and is rendered by its function (a saved body still wins). buildTriggeredGuidance skips the
            // always-on ones, so reading s.body here left a body_fn skill switched on in neither place.
            const _sb = (typeof _filterRoleBody === 'function' ? _filterRoleBody : (b: string) => b)(skillBody(s) ?? '', _effectiveToolSet);
            if (!_sb.trim()) continue; // nothing to say: skip rather than emit an empty header
            parts.push(`\n### Always-on ${s.type === 'rule' ? 'rule' : 'skill'}: ${s.name}\n${_sb}`);
        }
        return parts.join('\n');
    })();
    // Cowork mode: inject task-management context into the system prompt.
    // Self-contained: the detailed `tasks` skill is a workspace file (skills/tasks/SKILL.md),
    // absent from a fresh or empty workspace — then turn-context.ts cannot seed it and this
    // block is all the model gets (fg-chat 2026-09-27-00-54-06: no tasks were created).
    // Skip if the user has manually added the tasks skill to activeSkills — it already
    // appears in the system prompt via the always-on skill loop above.
    const _tasksSkillAlwaysOn = typeof activeSkills !== 'undefined' && activeSkills.has('tasks');
    const _coworkCtx = (typeof getMode === 'function' && getMode() === 'cowork' && !_tasksSkillAlwaysOn)
        ? '\n## Cowork mode\nFor complex or multi-step requests (building an app, a game, a large refactor), your **first** tool calls create the task files — before any implementation file. One `fg-tasks/NNN-slug.md` per major step (NNN zero-padded, continuing after the highest id in `fg-tasks/ledger.md` if it exists; slug lowercase-hyphenated), each with `status: open`:\n```\n---\nid: NNN\ntitle: Short imperative title\nstatus: open\npriority: Medium\n---\n# Short imperative title\nWhat to do and what done looks like.\n## Acceptance Criteria\n- [ ] criterion\n## Log\n```\nThen work through them in order. Use `update_task_status(path, status)` to track progress: `"in-progress"` when starting a task, `"done"` or `"failed"` when finishing. Only one task may be in-progress at a time — finish the current one before starting the next. Do not edit `fg-tasks/ledger.md`; it updates automatically.\nAfter writing or changing a web page or game, run `check_page` on it (click its start button, press or hold a control key, probe the state that should change) and fix any errors before marking the task done.\nKeep each file write small (well under 300 lines): split an app into several files (e.g. index.html, style.css, and game code split by feature) rather than writing it in one call — very large tool calls stall and are lost.'
        : '';
    // Separate from _coworkCtx so it applies even when the tasks skill is always-on.
    const _coworkSummary = (typeof getMode === 'function' && getMode() === 'cowork')
        ? '\n## Cowork turn summary\nIf this turn created, changed, or updated the status of any task, your final message (before COMPLETED / BLOCKED) must end with a summary:\n- **Changes**: the files created or modified, one line each on what changed.\n- **Tasks added**: id, title, and status of each task created this turn.\n- **Tasks worked on**: id, title, the status each ended in, and what was done or what remains.\nOmit a section that would be empty. Skip the summary when the turn did not touch any task.'
        : '';
    // MCP servers' published usage notes, for servers with tools this role can call.
    const _mcpCtx = typeof mcpServerInstructionsBlock === 'function'
        ? mcpServerInstructionsBlock((n: string) => !mainAgentRole.tools || mainAgentRole.tools.has(n))
        : '';
    const _browserCtx = typeof browserPromptGuidance === 'function'
        ? browserPromptGuidance((n: string) => !mainAgentRole.tools || mainAgentRole.tools.has(n)) : '';
    // Experiment parallel_hint: why and how to put independent calls in one reply (the role bodies carry one terse line; local models made
    // 1 call per step in 22,331 SWE-bench steps, 27% of them read-only).
    const _batchCtx = runtime.experiment('parallel_hint') ? parallelHintBlock() : '';
    const _leanCtx = runtime.experiment('lean_change') ? leanChangeBlock() : '';
    // Most stable first, so a server's cached prefix survives as long as it can: what changes with the page's state (the browser bridge, the workspace and Pyodide status, the window size)
    // comes last, before the date (harness review 3.1; the browser block used to open the prompt, and any change in it re-read every token after).
    return `${_mrBody}${_envCtx}${_spNote}${_mediaCtx}${_honesty}${_tplCtx}${_skillsCtx}${_mcpCtx}${_coworkCtx}${_coworkSummary}${_batchCtx}${_leanCtx}${_wsCtx}${_browserCtx}${_deviceCtx}${_dateCtx}`;
}

// Window bridge for classic scripts.
Object.assign(window, { buildSystemPrompt });
