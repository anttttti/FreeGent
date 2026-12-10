// skills.js — FreeGent: skills loading, rendering, toggle, install, create form, autocomplete
// Depends on: config.js, workspace.js

import { runtime } from './runtime.js';
import { buildFrontmatter, splitFrontmatter } from './frontmatter.js';
import { onPrefChange } from './prefs.js';
const TOOL_LABELS = {
    list_files:                'List Files (list_files)',
    read_file:                 'Read File (read_file)',
    write_file:                'Write File (write_file)',
    undo_write:                'Undo Write (undo_write)',
    replace_in_file:           'Replace in File (replace_in_file)',
    apply_patch:               'Apply Patch (apply_patch)',
    delete_file:               'Delete File (delete_file)',
    append_file:               'Append to File (append_file)',
    update_task_status:        'Update Task Status (update_task_status)',

    web_search:                'Web Search (web_search)',
    deep_research:             'Deep Research (deep_research)',
    academic_search:           'Academic Search (academic_search)',
    package_search:            'Package Search (package_search)',
    fetch_url:                 'Fetch URL (fetch_url)',
    execute_code:              'Execute Code (execute_code)',
    run_workers:               'Run Workers (run_workers)',
    repo_map:                  'Repo Map (repo_map)',
    search_workspace:          'Grep Workspace (search_workspace)',
    context7_docs:             'Context7 Docs (context7_docs)',
    run_git:                   'Run Git (run_git)',
    ast_query:                 'AST Query (ast_query)',
    generate_image:            'Generate Image (generate_image)',
    check_page:                'Check Page (check_page)',
};
const TOOL_DESCRIPTIONS = {
    list_files:                'List all files in workspace',
    read_file:                 'Read file contents',
    write_file:                'Create or overwrite a file',
    undo_write:                'Revert the last write to a file (session only)',
    replace_in_file:           'Replace exact text in a file (targeted edit)',
    apply_patch:               'Apply a unified diff patch to a file',
    delete_file:               'Delete a workspace file',
    append_file:               'Append text to a file',
    update_task_status:        'Update task status and optionally log a note',

    web_search:                'Search the internet; source param selects engine (web, tavily, brave, wikipedia, hackernews, github, stackoverflow, devto, gdelt, duckduckgo)',
    deep_research:             'Multi-round research: plan, search, read sources, synthesize a cited report',
    academic_search:           'Search academic papers; source param selects database (arxiv, semantic_scholar, crossref, pubmed)',
    package_search:            'Search package registries; registry param selects npm or pypi',
    fetch_url:                 'Fetch a web page or JSON API as text',
    execute_code:              'Execute Python, Bash, or JavaScript code in a sandbox',
    run_workers:               'Run multiple parallel worker agents',
    repo_map:                  'Get a compact symbol map of all workspace code files',
    search_workspace:          'Search all workspace files for a literal string or regex',
    context7_docs:             'Look up library docs from Context7',
    run_git:                   'Run git commands in the workspace',
    ast_query:                 'List symbols, calls or references of a source file (regex based, not a parser)',
    generate_image:            'Generate an image via Hugging Face Inference API',
    check_page:                'Load an HTML page in a hidden sandbox; report errors and console output, click/press keys, probe state (browser only)',
};


const DIRECT_TASK_PATHS = `**Direct task path** (first message is a concrete request): THAT is your task. Missing fg-tasks/ledger.md is not a blocker. If the message names an existing fg-tasks/NNN-*.md file (a task started from the Tasks board), that file is the task: read it, work against it and set its status — do not create current.md. Otherwise, before your first code edit, write the task to fg-tasks/current.md:
1. write_file("fg-tasks/current.md", ...) — verbatim request, concrete acceptance criteria, empty ## Attempts section. Overwrite it without reading it first: an existing current.md is left over from an earlier chat. Never touch the status of a task that is not yours.
2. Work: read, edit, verify
3. After each edit attempt, append_file under ## Attempts: what changed (file:line), whether resolved
current.md is only your scratch note: never set its status with update_task_status; finish by telling the user what you did.

**Autonomous path** (first message points at ledger): read fg-tasks/ledger.md. Pick highest-priority open task (High > Medium > Low; lowest ID first).

`;
const KANBAN_RULES = `### Kanban rules
open → **in-progress** → **in-review** → **done**
- update_task_status(path, status) updates both the task file and ledger — do NOT also call replace_in_file.
- Failure reason must specify: file, line, what was changed, why it did not resolve.
- List_files only when task filenames are unknown.
- Ledger shows open but task file says done → ledger is stale. Sync with update_task_status and investigate.`;

const BUILTIN_SKILLS = [
    {
        name: 'debug',
        description: 'Systematically diagnose an error — trace to root cause, apply minimal fix, verify.',
        trigger_on_tool: 'execute_code=>exit_code!=0&&stdout==',
        trigger_on_completion: 'triggered',

        body: `A command or test just failed. Diagnose it before changing anything:

### Step 1 — Gather context
Parse the error: type, file, line number, stack trace. Call list_files to orient yourself. Read the file(s) named in the stack trace, plus any direct dependencies or config files that affect the failure path.

### Step 2 — State the root cause hypothesis
Before touching any code: write one sentence — "This fails because X when Y." If uncertain, list 2–3 hypotheses ranked by likelihood and mark which you'll investigate first.

### Step 3 — Trace to root cause
Follow the call chain backward from the error site. Common culprits: off-by-one, null/undefined not handled, wrong type, missing await, stale closure, mutation of shared state. Fix the root cause, not the symptom.

### Step 4 — Apply a minimal fix
Read the file before editing. Change only what is necessary. If the fix is non-obvious, add a one-line comment explaining WHY (not what).

### Step 5 — Verify
If execute_code is available, reproduce the original error first, then confirm the fix resolves it. If not, describe the condition under which the fix is correct and what would need to be tested manually.`
    },
    {
        name: 'test',
        description: 'Generate tests for existing code, matched to the project\'s framework and conventions.',
        trigger_on_filetype: '.test.js, .spec.js, .test.ts, .spec.ts, .test.py, _test.py, _test.go',
        body: `When writing or extending tests for a file or function:

### Step 1 — Read the target and existing tests
Read the file to test. Look for an existing test file (same name with .test/.spec suffix, or under tests/ or __tests__/) — if found, read it and match its style exactly.

### Step 2 — Detect the test framework
Check package.json / pyproject.toml for: Jest, Vitest, Mocha, pytest, unittest. If none configured: default to Vitest for JS/TS, pytest for Python.

### Step 3 — Write tests
For each public function or class method:
- **Happy path**: normal input → expected output
- **Edge cases**: empty input, boundary values, null/undefined, empty collections, max values
- **Error paths**: invalid input, exceptions that should be thrown

Name tests descriptively: \`it('returns null when input is empty')\` / \`def test_parse_returns_none_on_empty_string\`.
Test the public contract, not internal implementation details.

### Step 4 — Write the file
Save to the conventional location for the detected framework. If execute_code is available, run the tests and fix any failures before reporting.

Report: how many tests written, what cases are covered, anything that would need mocking infrastructure not available in the workspace.`
    },
    {
        name: 'search',
        requires_tools: 'run_workers',
        // Excluded for the 'agent' role because agent workers have no run_workers access —
        // spawning a sub-worker from an already-spawned worker is disallowed by the role ceiling.
        exclude_roles: 'agent',
        description: 'Delegate code location to a disposable-context search worker instead of grepping and reading in the main loop.',
        // Reactive only. A keyword trigger would overlap code-first's, and the guidance is
        // worth its tokens exactly when the main loop is already grinding through files —
        // which is what these repeat counts detect.
        trigger_on_repeat: 'search_workspace x4, read_file x6',
        body: `You are locating code by grepping and reading files in the main loop. That burns
your context on material you will not need again. Delegate the search instead.

Spawn one worker via \`run_workers\` with the following task (fill in the bracketed parts):

\`\`\`
Find all code and files relevant to this task: [task description]

You are a search worker. Your context window is disposable — read as many files and run as many searches as you need. Only your final report reaches the main agent.

Search strategy:
1. Run \`list_files\` and \`repo_map\` in parallel to orient. Note file names and all exported symbols.
2. Extract 3–6 keywords or symbol names from the task. Run \`search_workspace\` calls in parallel for each.
3. For every file with hits: read the full file or the relevant section (use offset+limit for large files). Do not skip files to save tokens — you have plenty.
4. If grep returns nothing or truncated results: try broader patterns, partial names, related terms, or read the most likely files directly based on repo_map output.
5. Repeat up to 3 rounds, narrowing in. Stop when you have found the relevant code or confirmed it does not exist.

Return this exact format:

## Found

**path/to/file.js:42–67** — [one sentence: what this code does and why it is relevant to the task]
\`\`\`
[exact code excerpt — trim to what matters, keep enough context to understand it]
\`\`\`

(repeat for each relevant location)

## Not found
[List anything specifically searched for that was not found, so the main agent does not search again.]
\`\`\`

After the worker returns, use its findings to proceed with the task. Do not follow up with read_file or search_workspace in the main loop for the same files.`,
        // Short text (skill-guidance.ts): the text given when the repeat trigger fires.
        reactive: () => `You are locating code by grepping and reading files in the main loop, which fills your context with material you will not need again. Delegate the search: spawn one worker via \`run_workers\` with the task "Find all code and files relevant to: [task description, with the names and paths you already know]. Search broadly and read what you find. Report each relevant location as path:line-range, one sentence on why it matters, and the exact code excerpt; then list what you searched for and did not find." Then work from its report — do not read or search the same files again yourself.`
    },
    {
        name: 'task-setup',
        description: 'Initialize a new task: task file creation, kanban rules.',
        exclude_mode: 'container',
        trigger_on_file_present: 'fg-tasks/',
        // In Cowork mode the plan is the fg-tasks/NNN-*.md files (system prompt); the scratch-note procedure made the model plan into current.md and
        // ledger.md and leave the board empty (kanbanflow 2026-11-08: 5 of 8 planning turns in the last round).
        body_fn: () => (typeof getMode === 'function' && getMode() === 'cowork' ? '' : DIRECT_TASK_PATHS) + KANBAN_RULES,

    },
    {
        // Chat mode has no standing board text (Cowork's prompt has it): the model answered "create tasks" with a list in its reply or a notes file and the board stayed empty.
        name: 'kanban-board',
        description: 'Creating tasks means writing Tasks board files (fg-tasks/NNN-slug.md).',
        exclude_mode: 'container',
        trigger: 'create tasks, create a task, add tasks, add a task, new task, tasks board, task board, kanban, backlog, to-do list, todo list, into tasks',
        body_fn: () => typeof getMode === 'function' && getMode() === 'cowork' ? '' :
            'The Tasks board shows the files `fg-tasks/NNN-slug.md` (front matter `id`, `title`, `status: open`, `priority`; then `# title`, what to do, `## Acceptance Criteria`). To create tasks, write those files, numbered after the highest id there, not a list in your reply or a notes file, and say they are on the board. Asking for tasks is the whole request: no `current.md`. Move one with `update_task_status(path, status)` when it is available.',
    },
    {
        name: 'execution-workflow',
        description: 'Plan→Execute→Verify pattern for mid-task work, and completion format.',
        exclude_mode: 'container',
        trigger_on_file_present: 'fg-tasks/',
        body: `### Plan
Read task file. If ## Execution Plan absent/incomplete and the task is non-trivial (multiple files, unclear scope, or parallel steps), write the plan yourself inline before proceeding. For simple single-file tasks write the plan inline too. After planning, note the plan summary.

### Execute
Set in-progress. For each step:
- **Simple** (one file, one edit, completable in one pass): read_file + replace_in_file directly — do not spawn.
- **Parallel** (independent subtasks with no shared state): batch into one run_workers call.
- **Long-horizon** (many sequential steps, or deep search that would exhaust main-loop context): spawn a worker with a specific scoped target.

### Verify
Read changed files to confirm expected lines present. Code-based: read the file, confirm the change is present. If correct, mark done — do not wait for runtime confirmation.

### Failure recovery
- Direct edit fails (old_string not found): re-read the file, copy exact text, retry once. If still fails, rewrite function with write_file.
- Worker stalls: re-read changed file yourself. If fix is present, verification passed.
- Worker stalls after 2 retries: spawn replanning via run_workers([{id:"replan", task:"Plan in <task-path> failed at step N. Revise ## Execution Plan.", role:"director"}]). Max 2 replan attempts → update_task_status(path, "failed", <reason>).

### Re-entering a failed task
Read task file for prior attempt notes. If a prior log entry names the exact change (file + line), read that file to confirm whether it is present. Do not re-investigate what is already recorded.

### Completion message
\`\`\`
### Task NNN complete — <title>
**Goal:** One sentence.
**Approach:** 2–3 sentences on what was done and why.
**Changes:** list of file — what changed
**Outcome:** One sentence on what the user can now observe.
\`\`\`
End with COMPLETED. If BLOCKED instead: BLOCKED: <exact blocker — what is missing, what was attempted>`
    },
    {
        name: 'deep-research',
        description: 'Guidance for multi-source research: call deep_research ONCE; web_search is for quick facts only.',
        requires_tools: 'deep_research',
        exclude_mode: 'container',
        trigger: 'research, deep dive, find information about',
        body: `Call deep_research ONCE with the question. It plans, searches, reads, and synthesizes a cited report. Do NOT chain web_search calls for deep questions — web_search is for single quick facts only.

deep_research takes a "query" string (the research question) and returns a structured report with citations. Use it for "research X", "deep dive on Y", or any question needing multiple web sources.`
    },
    {
        name: 'failure-recovery',
        description: 'Tool failure recovery tactics: corrected args, re-read exact text, smaller steps, worker replanning, loop detection.',
        trigger_on_failure: 'replace_miss x2, tool_error x2, http_error x1',
        // No "execute_code x10": ten shell calls among the last twenty is ordinary work, not a loop.
        // It caused 162 of the 272 injections in v0.57 (OS, SQL, Bash included), each opening with
        // replace_in_file advice. Real loops are caught by the content-aware repeat/stuck detectors.
        trigger_on_repeat: 'read_file x8, replace_in_file x5, write_file x3',
        body: '',
        // Only the paragraphs for tools this session has.
        body_fn: () => {
            const has = (t: string) => typeof isToolActive !== 'function' || isToolActive(t);
            const parts: string[] = [];
            if (has('replace_in_file')) parts.push(`**replace_in_file fails** (old_string not found): re-read the file first (read_file), copy the exact current text around the target, then retry. If it still fails, use one short, distinctive line as old_string, or make the change with a short execute_code script. Do not rewrite the whole file with write_file for a small change.`);
            if (has('execute_code')) parts.push(`**execute_code fails**: narrow the step — test one line at a time, print intermediate values. If a command times out, add a shorter timeout or break into smaller steps.`);
            parts.push(`**Same tool repeated** without progress: you may be in a loop. Stop repeating the same approach. Re-read the task, check what information you already have, and try a fundamentally different tactic.${has('run_workers') ? ' If stuck, delegate to a worker for a fresh perspective via run_workers([{id:"fresh-perspective", task:"<current task and what was tried>", role:"director"}]).' : ''}`);
            if (has('run_workers')) parts.push(`**Worker stalls**: re-read the changed file yourself with read_file. If the fix is present it is applied, not verified: run the relevant check yourself, or say that it could not be run. If still failing after 2 stalls, spawn replanning:
run_workers([{id:"replan", task:"Plan in <task-path> failed at step N because <reason>. Revise ## Execution Plan.", role:"director"}])
Max 2 replan attempts.${has('update_task_status') ? ' If still failing → update_task_status(path, "failed", "<reason>").' : ''}`);
            parts.push(`**General**: The core's after-fail rule applies — a failed tool is not a stopping condition. If you cannot proceed, state BLOCKED with the exact blocker.`);
            return parts.join('\n\n');
        },
        // Short text (skill-guidance.ts): only the paragraph for what set it off.
        reactive: (cause: string) => {
            const has = (t: string) => typeof isToolActive !== 'function' || isToolActive(t);
            if (cause === 'replace_miss') return `**replace_in_file fails** (old_string not found): re-read the file first (read_file), copy the exact current text around the target, then retry. If it still fails, use one short, distinctive line as old_string, or make the change with a short execute_code script. Do not rewrite the whole file with write_file for a small change.`;
            if (cause === 'repeat') return `**Same tool repeated** without progress: you may be in a loop. Stop repeating the same approach. Re-read the task, check what information you already have, and try a fundamentally different tactic.${has('run_workers') ? ' If stuck, delegate to a worker for a fresh perspective via run_workers([{id:"fresh-perspective", task:"<current task and what was tried>", role:"director"}]).' : ''}`;
            return `**A tool call failed**: that is not a stopping condition. Read the error, then correct the call or reach the same result another way. If you cannot proceed, state BLOCKED with the exact blocker.`;
        },
    },
];

// Built-in rules — standing context injected when triggered, not invoked procedurally.
// Rules with a body_fn field compute their body dynamically at injection time (see buildTriggeredGuidance).
// Analogous to .cursor/rules or .claude/rules in other tools.
// image skill bodies — the generate_image parts only when that tool is enabled.
const _IMG_CHARTS = `**Data visualization (charts, plots, graphs)** — use \`execute_code\` with matplotlib, seaborn, or plotly. Any image file your Python code writes (e.g. \`plt.savefig("chart.png")\`, \`fig.write_image("chart.svg")\`) is **automatically displayed inline** in the tool output — no extra encoding needed. After the code runs, the tool result contains \`[IMAGE:filename]\` in stdout — copy that exact marker into your chat reply to embed it (e.g. write \`[IMAGE:chart.png]\`). **Never write \`![alt](filename)\`** — a bare workspace filename is not a URL and will show as a broken image. **Never \`print("[IMAGE:filename]")\` from inside the Python code** — the marker is added automatically by the tool infrastructure; printing it yourself results in a broken image because the image won't be in the display store.`;
const _IMG_SVG = `**SVG diagrams / illustrations** — generate SVG code and paste the raw \`<svg>...</svg>\` XML directly in your reply. The chat renders it inline. Do NOT base64-encode SVGs — write the XML directly.`;
const _IMG_NEVER = `**Never** compute or fabricate base64 image data — only use \`[IMAGE:key]\` markers with keys from tool results or files your code actually wrote.`;
const _imageHead = (paths: string) => `## Image Generation & Visual Output\n\n### Displaying images inline\nThe chat renders visual output directly. ${paths} paths depending on the task:`;
const _IMAGE_BODY = [
    _imageHead('Three'), _IMG_CHARTS, _IMG_SVG,
    `**AI-generated raster images (photos, artwork)** — call \`generate_image\`, then embed the result with \`[IMAGE:key]\` where key is from the tool's \`display\` field.`,
    _IMG_NEVER,
    `### Tool: generate_image (no key needed)
\`\`\`
generate_image({ prompt: "a photorealistic sunset over snow-capped mountains, golden hour", filename: "sunset.png" })
\`\`\`
Returns \`{ success, path, model, prompt, display }\`: write the \`display\` marker (\`[IMAGE:key]\`) in your reply. The file is saved in the workspace under \`filename\`. Be specific: subject, style, lighting, medium. If a call fails, retry once; if it fails again, say so, and offer an SVG or a chart instead.`,
].join('\n\n');
const _IMAGE_BODY_NO_GEN = [_imageHead('Two'), _IMG_CHARTS, _IMG_SVG, _IMG_NEVER, `### Workflow
**Diagram/SVG request:** generate SVG code, paste raw \`<svg>...</svg>\` XML in your reply.`].join('\n\n');

const BUILTIN_RULES = [
    {
        name: 'datetime',
        type: 'rule',
        description: 'Injects current date and time when the user asks about time-sensitive information.',
        exclude_mode: 'container',  // benchmarks already get date via system prompt; time-of-day is irrelevant
        // Narrow set: only phrases that genuinely require knowing the current time.
        // Broad words (when, date, year, week, month, age, duration, calendar) were removed
        // because they fire on unrelated queries ("date format", "what year was X invented?")
        // and bust the shared prefix cache with a per-minute timestamp for no benefit.
        trigger: 'what time, current time, right now, at the moment, local time, what day, what date, today, tonight, yesterday, tomorrow, this morning, this afternoon, this evening, hour, minute, o\'clock, timezone, utc, gmt, time zone, schedule, deadline, how long ago, how soon, time elapsed, time remaining, timestamp',
        body: '',
        body_fn: () => {
            const n = new Date();
            const pad = x => String(x).padStart(2, '0');
            const tz = n.toTimeString().match(/GMT[+-]\d{4}/)?.[0] ?? '';
            return `Current date and time: ${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())} ${pad(n.getHours())}:${pad(n.getMinutes())} local (${tz})`;
        },
    },
    {
        name: 'location',
        type: 'rule',
        description: 'Injects approximate user location (timezone + locale) when the user asks about location-sensitive information.',
        exclude_mode: 'container',  // location context is only meaningful in interactive (WebUI/TUI) sessions
        trigger: 'near me, nearby, my location, my city, my country, my region, my area, where am i, my timezone, my language, my locale, in my country, in my city, around me, closest, nearest, weather, forecast, temperature outside, humidity, wind, rain, snow, sunny, cloudy, restaurant, shop, store, cafe, hotel, hospital, pharmacy, airport, train station, bus stop, directions, navigate, map, open now, delivery',
        body: '',
        body_fn: () => {
            const tz   = Intl.DateTimeFormat().resolvedOptions().timeZone ?? '';
            const lang = typeof navigator !== 'undefined' ? (navigator.language ?? '') : '';
            const geo  = typeof getGeoCache === 'function' ? getGeoCache() : null;
            const parts: string[] = [];
            if (geo?.city)     parts.push(`city: ${geo.city}`);
            if (geo?.region)   parts.push(`region: ${geo.region}`);
            if (geo?.country)  parts.push(`country: ${geo.country}`);
            parts.push(`timezone: ${(geo?.timezone || tz) || '(unknown)'}`);
            if (lang)          parts.push(`locale: ${lang}`);
            if (geo?.org)      parts.push(`ISP/org: ${geo.org}`);
            return `User approximate location — ${parts.join('; ')}`;
        },
    },
    {
        name: 'image',
        type: 'rule',
        description: 'Image rendering and generation rules — how to display SVG, charts, and AI-generated images inline.',
        trigger: 'generate image, create image, draw, illustrate, visualize, make a picture, a photo of, an image of, generate a picture, paint, artwork, render an image, image generation, text to image, stable diffusion, flux, svg, chart, diagram, plot, visualization, graph, matplotlib, seaborn, plotly, histogram, scatter, bar chart, pie chart, heatmap, logo, icon, infographic',
        trigger_on_tool: 'execute_code=>[IMAGE:, generate_image',
        // :msg — only when the message names such a file. Matching workspace files fired this in
        // every SWE-bench task (repos ship .png assets).
        trigger_on_filetype: '.svg:msg, .png:msg, .jpg:msg, .jpeg:msg, .gif:msg, .webp:msg, .bmp:msg, .ico:msg, .avif:msg',
        trigger_on_media: 'image',
        body: '',
        body_fn: () => enabledTools.has('generate_image') ? _IMAGE_BODY : _IMAGE_BODY_NO_GEN,
    },
    {
        name: 'audio',
        type: 'rule',
        description: 'Audio: attached audio files, transcription, and what the agent can and cannot do with speech.',
        trigger: 'transcribe, transcript, transcription, speech to text, text to speech, read aloud, read it out, dictate, tts, stt, podcast, mp3, wav, audio file',
        trigger_on_media: 'audio',
        body: `## Audio

You have no tool that listens or speaks. FreeGent itself does both for the user: the microphone button types what they say (speech input), and **Settings → Multimedia** turns on spoken replies and chooses the speech models. For "read this aloud" or "let me dictate", point them there instead of pretending to do it.

### Converting and inspecting files

bash \`ffmpeg\` and \`ffprobe\` (downloaded on first use): \`ffmpeg -y -i in.mp4 -vn -ar 16000 -ac 1 out.wav\` extracts speech audio; \`ffprobe -v error -show_entries format=duration:stream=codec_name -of json in.m4a\` reports duration and codecs; \`-ss 10 -t 5\` cuts. Output files are written to the workspace by the path given. Encoders that work: mp3, aac, opus, vorbis, flac, pcm. Python reads and writes WAV, FLAC and OGG with \`soundfile\`; JavaScript: \`await tool("ffmpeg")\` → \`run(args, {"in.wav": bytes})\` returns \`{code, files, stderr}\`.

### Audio Input

If an audio file is attached to this message:

**If you can directly perceive the audio** (Gemini, NVIDIA Omni, or other audio-capable model):
- Transcribe speech content if asked, or if no specific task is given
- Note language, number of speakers, tone, and any background sounds
- For music or sound effects: describe tempo, genre, instruments, mood, or what the sound resembles
- Be specific about what you hear

**If you cannot perceive the audio** (text-only provider):
- Acknowledge the file: name, format, size
- Do NOT guess or fabricate what the audio contains
- Suggest the user switch to Gemini or another audio-capable model for direct analysis
- If Whisper or a speech-to-text tool is available, offer to transcribe via \`execute_code\`

Be explicit about what you can and cannot perceive from the file.`
    },
    {
        name: 'video',
        type: 'rule',
        description: 'Video: attached clips, and what the agent can and cannot do with video.',
        trigger: 'video, videos, mp4, mov, webm, footage, screencast, screen recording, movie',
        trigger_on_media: 'video',
        body: `## Video

You have no tool that generates video (ffmpeg below converts, cuts and extracts from a file that exists). Do not claim to have generated a video, and do not invent a file name for one. For a request to make one, say so and offer what you can do: a storyboard or script, still frames with \`generate_image\`, or an animation built in code (SVG/CSS animation or canvas in an HTML page, checked with \`check_page\`).

### Converting and inspecting files

bash \`ffmpeg\` and \`ffprobe\` (downloaded on first use, single thread: keep to short clips). Frames for a model that cannot see video: \`ffmpeg -y -i in.mp4 -vf fps=1,scale=640:-1 f%03d.png\`. Others: \`-vn\` audio only, \`-t 5 -vf fps=10,scale=320:-1 out.gif\`, \`-ss 3 -t 4 -c copy cut.mp4\`. Encoders that work: H.264 (\`libx264\`), VP8, MPEG-4, Theora, GIF, PNG, WebP. **JPEG needs \`-strict unofficial\`** (it hangs without); VP9 crashes; HEVC and AV1 are not available. \`await tool("ffmpeg")\` does the same in JavaScript: \`run(args, {"in.mp4": bytes})\` returns \`{code, files, stderr}\`.

### Video Input

If a video is attached to this message:
- **If you can directly perceive video** (Gemini or another video-capable model): describe what happens in order, with approximate timestamps; transcribe speech if asked; note on-screen text.
- **If you cannot perceive it** (text-only provider): say what the file is (name, format, size) and that you cannot see its content. Do NOT guess or invent what it shows. Suggest a video-capable model (**Settings → Multimedia → Media Model Routing → Video input**), or ask for a few still frames or a transcript.

Be explicit about what you can and cannot perceive from the file.`
    },
    {
        name: 'pdf',
        type: 'rule',
        description: 'PDF document processing — how to handle attached PDFs depending on provider capability.',
        trigger_on_media: 'pdf',
        body: `## PDF Input

Attached PDFs are extracted into text blocks in the user message. Use that text
for summaries, questions, and data extraction; preserve table structure when possible.
An "Original file" path names the saved workspace copy if further processing is needed.
Extracted text does not preserve scanned images, page layout, or every table boundary.
If extraction failed or no text was found, explain the limitation rather than claiming
that you read the document. Use the available execution tools for additional extraction,
or ask for a readable text or image version when those tools cannot process it.`
    },
    {
        name: 'data-files',
        type: 'rule',
        description: 'SQL on CSV, JSON, Parquet and SQLite files: DuckDB and SQLite in the browser sandbox.',
        exclude_mode: 'container',
        trigger: 'duckdb, parquet, sqlite, sql on csv, query the csv, query csv, query the data, read_csv, sql query on the file',
        trigger_on_filetype: '.parquet, .sqlite, .sqlite3, .duckdb',
        body: '',
        body_fn: () => runtime.hasNativeExec
            ? '## SQL on files\n\n`pip3 install duckdb` for SQL on CSV, JSON and Parquet; `sqlite3` (Python stdlib or the CLI) for .sqlite files.'
            : `## SQL on files (browser)

- **bash**: \`duckdb "select region, sum(x) from 'sales.csv' group by 1"\` reads CSV, JSON and Parquet by file name (\`-csv\` or \`-json\` changes the output); \`duckdb "copy (select …) to 'out.parquet'"\` writes a file. Each call starts an empty database, so create tables and query them in the same call.
- **SQLite**: \`sqlite3 db.sqlite "…"\` in bash is SQLite 3.26 (no RETURNING, no newer JSON functions); Python's \`sqlite3\` is 3.39, use it for newer syntax.
- **JavaScript**: \`const db = await tool("duckdb"); await db.registerFile("a.csv", new Uint8Array(fs.readFileSync("a.csv"))); const rows = await db.query("select …")\` returns plain objects; \`await db.readFile("out.parquet")\` gives the bytes of a file written with COPY. \`const SQL = await tool("sql.js"); const d = new SQL.Database(bytes)\` opens a .sqlite file, \`d.export()\` returns its bytes.
- **Python**: \`sqlite3\` and pandas; duckdb, polars and pyarrow are not available (use the bash command for Parquet).
- A binary file over about 7 MB is not copied into Python and JavaScript runs; bash reads it directly.`,
    },
    {
        name: 'ocr',
        type: 'rule',
        description: 'Text from images and scanned documents: tesseract in the browser sandbox.',
        exclude_mode: 'container',
        trigger: 'ocr, scanned, scan of, text in the image, text from the image, text in the screenshot, text from a screenshot, read the text in, handwriting, handwritten',
        body: '',
        body_fn: () => runtime.hasNativeExec
            ? '## OCR\n\n`tesseract image.png stdout` if the program is installed (`which tesseract`).'
            : `## OCR (browser)

- bash: \`tesseract page.png stdout\`, or \`tesseract page.png out\` which writes out.txt. English only; PNG, JPEG, BMP, GIF, WebP. About 7 MB download on first use.
- JavaScript: \`const t = await tool("tesseract"); const {text, confidence} = await t.recognize(new Uint8Array(fs.readFileSync("page.png")))\`.
- A scanned PDF: render the pages first, \`pymupdf\` in Python: \`page.get_pixmap(dpi=200).save("p1.png")\`, then OCR the PNGs. Use 200–300 dpi; small, skewed or low-contrast text reads badly (check \`confidence\`).
- If the result is empty or garbled, say so; do not fill in text you did not get.`,
    },
    {
        name: 'sql',
        type: 'rule',
        description: 'SQL and database guidance — schema inspection, value quoting, and identifier accuracy.',
        trigger: 'sql, mysql, sqlite, postgresql, postgres, database, insert, create table, group by, order by',
        body: `## SQL / Database

**Schema first.** Before writing any INSERT, UPDATE, or SELECT: run \`DESCRIBE table_name\` (MySQL) or \`PRAGMA table_info(table_name)\` (SQLite) to get exact column names and types. Never guess column names from prose — the actual name may include spaces, parentheses, or units (e.g. \`Tonnage (GRT)\`).

**Quoting by column type:**
- \`text\`, \`varchar\`, \`char\` → always single-quote: \`'value'\`
- \`int\`, \`bigint\`, \`decimal\`, \`float\` → numeric literal: \`42\`, not \`'42'\`
- Dates → quote as strings: \`'2024-01-15'\`

**Identifiers.** Always backtick-quote ALL table and column names in INSERT and UPDATE statements — every column, even simple single-word names like \`\\\`Character\\\`\`, \`\\\`Team\\\`\`, \`\\\`Score\\\`\`. In SELECT and WHERE, backtick names that contain spaces, parentheses, or reserved words: \`\\\`Tonnage (GRT)\\\`\`.

**Value accuracy.** Copy values from the source data exactly — preserve formatting characters (commas in numbers, \`%\` suffixes, unit strings) if that is how the source stores them. Do NOT use \`CAST\` in SELECT output when a formatted string is stored: \`CAST('32,502' AS UNSIGNED)\` returns \`32\`, not \`32,502\`. Only CAST for sorting/comparison, never to produce the final answer.

**Date format.** Copy date and time strings exactly as written in the source (task description or existing rows) — do not reformat to ISO 8601 or any other standard. If the task says "August 11, 2021", use \`'August 11, 2021'\` in VALUES/WHERE, not \`'2021-08-11'\`. Inspect existing rows to confirm format when unclear.

**INSERT vs UPDATE.** Choose by the task's verb, not by row existence. "Record", "add", "was recorded", "the data includes" → INSERT. "Update", "change", "set X to Y" → UPDATE. Use SELECT only to learn the stored value format, not to decide which statement to use.

**Aggregation.** "Total number of X" or "how many" → \`COUNT(*)\`, not \`SUM\`. "Total / sum of X" → \`SUM(column)\`. Never swap these.

**Numeric-stored-as-text.** When ordering or comparing a column that stores numbers as text, cast it: \`ORDER BY CAST(column AS DECIMAL)\`, not \`ORDER BY column\` (text sort gives wrong order: '13' < '5').

**MySQL via bash.** Always use single quotes for the \`-e\` argument — backtick identifiers inside double quotes trigger shell command substitution and produce empty output:
- Correct: \`mysql -u root db -e 'SELECT \\\`Column\\\` FROM \\\`table\\\`'\`
- Wrong: \`mysql -u root db -e "SELECT \\\`Column\\\` FROM \\\`table\\\`"\` ← bash runs \`Column\` as a command`
    },
    {
        name: 'code-first',
        type: 'rule',
        exclude_roles: 'director',
        description: 'File navigation, code-search strategy, and workspace orientation.',
        trigger: 'search, look at, what does, how does, where is, list files, codebase, workspace, source code, repository',
        trigger_on_filetype: '.js, .py, .ts, .go, .rs, .java, .cpp, .c, .rb, .php, .cs, .swift, .kt, .vue, .jsx, .tsx',
        trigger_on_turn: 'first',
        body: '',
        // repo_map is opt-in and was never called in 361 user logs, yet this rule told every run to start with it: named only when it is on.
        body_fn: () => {
            const rm = typeof isToolActive !== 'function' || isToolActive('repo_map');
            return `## Working in the codebase
0. **Code-first.** When a question is about what this project does, has, or lacks — read workspace files before consulting external sources. Verify with search_workspace or read_file first. External research anchors wrong assumptions.
1. **Orient once.** ${rm ? 'Use **repo_map** for code tasks (file structure + symbols), or **list_files** for doc/data tasks.' : 'Use **list_files** (and **search_workspace** for code) to see what is there.'} Never call either again if already in context. **Never read a file twice** unless it changed since (a file under "local/" is the attached folder's copy, not the workspace file of the same name).
2. **File search hard stops:**
   - NEVER use execute_code to list or search. Use list_files or search_workspace — faster, no sandbox startup.
   - NEVER grep or read files sequentially. "The grep was truncated, let me read the file" — forbidden.
   - NEVER re-read a file already in context.
   - In a new session: treat all files as unknown. Start with ${rm ? '\`repo_map\` or ' : ''}\`search_workspace\` — never open a file speculatively without a grep hit.
   - NEVER read a whole file to find a function. Use line-range read_file or search_workspace.
   - CORRECT PATTERN: \`run_workers\` with one worker — (1) ${rm ? 'repo_map + search_workspace in parallel' : 'search_workspace'}, (2) read freely, (3) return excerpts with file:line. One call; nothing else.
3. **Before writing a new file:** read one similar existing file first and match it — import style, naming, error handling, type-annotation depth. Do not invent a house style.
4. **Write complete code.** No pseudocode and no \`TODO: implement\` stubs. If the real logic is not yet known, write a stub that returns a typed placeholder and say so — never leave a comment where code belongs.
For code execution, deletions, or multi-file refactors use a **coder** worker.`;
        },
    },
    {
        name: 'debug-strategy',
        type: 'rule',
        description: 'Stack trace and error debugging — how to trace to root cause efficiently.',
        trigger: 'error, exception, traceback, TypeError, AttributeError, NameError, SyntaxError, undefined is not, is not defined, failed, bug, broken, crash, wrong output, unexpected result',
        // A stack frame is `at fn (file:line…)` or `at file:line:col`: a bare `\bat \w` matched "at the top level" in AgentBench's
        // wrapper, and all 60 OS questions got stack-trace advice (v0.97).
        trigger_on_message_pattern: 'Traceback|TypeError|AttributeError|NameError|SyntaxError|ReferenceError|at line \\d|\\bError:|Exception:|FAILED\\b|stack trace|\\bat [\\w$.<>]+ \\([^)\\s]+:\\d+|\\bat [^\\s()]+:\\d+:\\d+',
        // No trigger_on_failure 'tool_error': tool-level errors (file not found, refused read, HTTP
        // error from fetch_url) carry no stack trace to search for. All 101 v0.57 injections came
        // from it, 82 in AutomationBench.
        body: `**Debugging errors / stack traces:** Immediately call **search_workspace** for ALL function names and identifiers in the trace (in parallel). Never start with list_files. Use line-range **read_file** with exact line numbers from the trace — never read a whole file to find an error. If errors reference about:srcdoc line numbers that don't match any standalone JS file, check the HTML file that embeds the script.`
    },
    {
        name: 'write-verify',
        type: 'rule',
        exclude_roles: 'director',
        description: 'Verify file writes and worker output immediately after any write.',
        trigger_on_tool: 'write_file, replace_in_file, apply_patch',
        body: `**After any file write:** immediately verify with the fastest available check — execute_code syntax/compile check for Python and typed languages. Do NOT re-write the file as verification — \`{success: true}\` means the content was written; trust it. Never re-write unless you have read the file back and found it incorrect. A worker reporting \`"wrote": ["file.py"]\` is not a correctness guarantee.

**run_workers with blocked workers:** if the result contains \`"incomplete"\` files or a \`"warning"\` field, read back every file in \`"incomplete"\` and verify before proceeding. Never declare success when any worker blocked.

**Python — verify before reporting:** Before telling the user about a suspected Python syntax error, confirm with py_compile. If it compiles clean it is NOT a bug.`
    },
    {
        name: 'code-fix-done',
        type: 'rule',
        description: 'Definition of done for code fixes — stop when the fix is verified, not later.',
        trigger: 'failing, assert, reproduce, regression, pytest, unittest, jest, mocha, test suite, test case, test file, test script',
        trigger_on_tool: 'replace_in_file=>success==true, apply_patch=>success==true, write_file=>success==true',
        trigger_on_completion: 'triggered',
        body: `**Code fix definition of done:** If an edit was needed: (1) confirm it is applied — read the changed lines back with read_file (or, if \`git\` works in this shell and the project is a repository, \`git diff --stat\` shows the change; if git is missing, do not retry it), (2) your reproduction or targeted check passes, (3) the nearest existing tests pass. If the investigation concluded no change was required, say so in your answer together with the findings the task asked for (the answer is the deliverable; do not shorten it to the conclusion) and end with COMPLETED. Do not continue exploring once all affected locations are verified fixed, or a no-change conclusion is confirmed — that is budget waste, not diligence. Re-check the original task statement before finishing — your own test cases are not the spec.

**If the package cannot be imported** (missing build artifacts, uncompiled C extensions, missing optional dependencies): (1) try importing only the specific changed module(s) directly — \`import sys; sys.path.insert(0, '/workspace'); from package.module import TargetClass\` — and test that; (2) if even that fails after one attempt, declare \`BLOCKED: <import error>\` — do not try to rebuild the package, patch build guards, or install missing dependencies; (3) never run tests against an installed package as a substitute for verifying the workspace source — installed versions may have different APIs and do not test your patch.`,
        // Short text (skill-guidance.ts): the text given after the first successful edit. The whole body is still
        // given at the start of a turn whose message matches \`trigger\`, and at the completion gate.
        reactive: () => `**Code fix definition of done:** (1) the edit is applied — read the changed lines back with read_file (or \`git diff --stat\`, if git works here), (2) your reproduction or targeted check passes, (3) the nearest existing tests pass. Stop exploring once every affected location is verified. Re-check the original task statement before finishing — your own test cases are not the spec. If the package cannot be imported, import and test only the changed module from the workspace source; never test an installed copy instead.`
    },
    {
        name: 'ops-verify',
        type: 'rule',
        description: 'Verify the effect of system/configuration changes by reading state back.',
        trigger: 'permission, chmod, chown, install, uninstall, configure, systemctl, service, daemon, cron, environment variable, user account, useradd, mount, firewall, symlink, alias',
        trigger_on_completion: 'triggered',
        body: `**System/configuration changes:** verify the effect with a command that reads the state back (ls -l, id, stat, getent, service status, env, readlink) — the exit status of the command that made the change is not verification. Before COMPLETED, re-read the original task and confirm each explicitly stated requirement is satisfied, including negative ones (e.g. "but NOT user X").`
    },
    {
        name: 'artifact-check',
        type: 'rule',
        description: 'Verify task-specified output files exist before declaring completion.',
        trigger: 'save to, write to, output file, submission, save the, export to, save results, output to, create a file, generate a file, save as',
        trigger_on_completion: 'triggered',
        body: `**The task names an output artifact** (a file to save, write, or submit). Before COMPLETED: verify the artifact exists at the exact required path with plausible content — list_files or read it back. A findings summary in chat is NOT the deliverable; the file is.`
    },
    {
        name: 'analysis-output',
        type: 'rule',
        description: 'For data analysis tasks: require actual results in the final response, not just "analysis complete".',
        trigger: 'analyze, analysis, data, dataset, csv, result, score, accuracy, compute, calculate, model, train, fit, evaluate, metric, compare, correlation, cluster, classify, plot, figure, chart, prediction, forecast',
        trigger_on_completion: 'triggered',
        body: `**Include key results in your final response.** Before COMPLETED: state the actual outcome — numbers, rankings, key findings, or a summary table. Writing results to a file is fine; also state the main values inline (e.g. "Best accuracy: 87.3%"). Do not end with just "analysis complete" or a bare COMPLETED without results.`
    },
    {
        name: 'api-request-shape',
        type: 'rule',
        description: 'When a service API rejects request parameters, find the documented request shape instead of guessing names.',
        // v0.59 TAC: 9 runs got these errors 37 times; qa-escalate-emergency tried flat {rid, text},
        // {rid, message}, {roomId, message} … for 30 steps — v0.58 found the nested form by step 10.
        // v0.60 AutomationBench: "Missing field \"tool\"" answered 640 POSTs sent with no body (often
        // the payload sat in a `params` argument), and runs re-sent the same call until a repeat stop.
        trigger_on_tool: 'execute_code=>must be provided, execute_code=>error-invalid-params, execute_code=>missing required, execute_code=>required parameter, fetch_url=>must be provided, fetch_url=>error-invalid-params, fetch_url=>missing required, fetch_url=>required parameter, fetch_url=>Missing field',
        body: `**An API rejected the request's parameters.** Don't cycle through parameter names. Read the error literally — it often names the object a field belongs in (e.g. "the 'rid' property on the message object" means \`{"message": {"rid": …, "msg": …}}\`, nested, not top-level). Then get the documented shape: recall the API's documented request for this endpoint, look for docs or an OpenAPI/info endpoint on the service, or find a working example in the workspace. If the error says a field is missing from the body, check that your call has a \`body\` argument at all — with fetch_url the request payload goes in \`body\` (a JSON object), not in \`params\` or the URL. Try the corrected shape once; if a different endpoint does the same job more simply (e.g. a post-message endpoint taking a room and text), use that.`
    },
    {
        name: 'blocked-verify',
        type: 'rule',
        description: 'Before declaring BLOCKED because a value cannot be found, retry with normalized formats.',
        trigger_on_completion: 'blocked',
        body: `**Before declaring BLOCKED because a value, row, or file cannot be found:** re-check with normalized and alternative forms — dates in multiple orderings ("August 15, 2000" / "15 August 2000" / "2000-08-15"), case-insensitive comparison, trimmed whitespace, partial/LIKE matching, singular/plural variants. Only declare BLOCKED after at least one normalized re-check has also failed; state which forms you tried.`
    },
    {
        name: 'verify-with-tests',
        type: 'rule',
        description: 'After editing code, use the project\'s own test suite to verify changes (pytest, unittest, npm test, etc.) when tests exist for the affected files.',
        trigger_on_file_present: 'tests/, test/, spec/, __tests__/',
        trigger_on_completion: 'triggered',
        requires_tools: 'execute_code',
        body: `## Verify before declaring complete

A test suite is present. Before COMPLETED:

1. **Run the full test file** for any file you edited — \`python -m pytest tests/test_foo.py\`, \`npm test\`, etc. Never use \`-k\` to exclude tests: filters hide regressions the evaluator will catch. A passing run across the full file is required. Code review, diff inspection, and "the logic looks correct" are not substitutes.
2. **If the environment blocks execution after one genuine attempt** (no compiler, pytest not installed, C extension import fails, missing system library, tests fail to collect because of tool versions): check the changed code directly with a short script instead, and say the suite could not run here. If even that can't run, declare \`BLOCKED: <specific reason>\` — e.g. \`BLOCKED: C extensions require gcc which is not installed\`. One attempt is enough to confirm the environment limit; do not try to rebuild, patch build systems, or install missing dependencies.
3. **Never edit test or packaging setup to make tests run** — \`conftest.py\`, \`pytest.ini\`, \`tox.ini\`, \`setup.cfg\`, \`setup.py\`, \`pyproject.toml\`, or a package's \`__init__.py\` — unless the task asks for it. Those edits ship with your change, and a graded run in a properly set-up environment then fails on them.`,
    },
    {
        name: 'task-continuity',
        type: 'rule',
        exclude_roles: 'director',
        description: 'Task ledger: read before starting, append when done, use update_task_status.',
        trigger_on_file_present: 'fg-tasks/',
        trigger_on_event: 'task-start',
        trigger: 'ledger, kanban, in-progress, backlog',
        body: `## Task Ledger
Task files live in \`fg-tasks/NNN-slug.md\`; \`fg-tasks/ledger.md\` indexes them by ID, status, and title. Use \`update_task_status\` to change status — the ledger updates automatically. Call it as your **first action** when starting any task, and **last action** when finishing.

**Task continuity:** read \`fg-tasks/ledger.md\` before any tool calls — it records what has already been confirmed done. After confirming a fix works, add a one-line entry \`DONE [timestamp]: description\` to the **task's own file** (under its Progress or notes section), never to \`ledger.md\`, which is rebuilt automatically. This prevents re-investigating already-resolved bugs.`
    },
    {
        name: 'workers',
        type: 'rule',
        description: 'Worker orchestration rules, roles, and delegation strategy.',
        trigger: 'worker, parallel, delegate, researcher, coder, in parallel, multiple tasks, run_workers',
        trigger_on_history_tool: 'run_workers',
        body_fn: () => {
            const webTools = [enabledTools.has('web_search') ? 'web_search' : '', enabledTools.has('fetch_url') ? 'fetch_url' : ''].filter(Boolean);
            return `## Workers

**Spawn a worker when the subtask meets one or more of these:**
- **Parallelizable** — independent pieces that don't need each other's output; batch them into one \`run_workers\` call
- **Long-horizon** — many sequential steps that would exhaust main-loop context or attention
- **Isolated context** — benefits from a clean window, free from accumulated history (e.g. summarising a large document)
- **Specialisation** — needs a distinct role or tool set (researcher, coder)
- **Fault isolation** — failure must not corrupt parent state; validate result before merging

**Do not spawn** for single-step actions, simple lookups, tasks needing tight back-and-forth with parent state, or when coordination overhead exceeds the benefit.

**Default rule:** if you can complete it in one focused pass without losing track of state, do it yourself.

**Operational rules:**
1. **One step = one \`run_workers\` call** — all independent pieces in a single call, never sequential.
2. **Workers need a specific target** — never broad sweeps; never spawn a worker just to list files.
3. **Blocked worker → act directly** — don't spawn a follow-up for the same subtask.

**Worker roles and their tools** (set the \`role\` field):
- **researcher** — read_file, repo_map, search_workspace${webTools.length ? ', ' + webTools.join(', ') + ', academic_search, package_search, context7_docs' : ''}
- **coder** — read_file, write_file, replace_in_file, apply_patch, execute_code, search_workspace, repo_map, run_workers
- **director** — autonomous orchestrator: reads ledger, delegates to coder/researcher workers, drives tasks end-to-end
Omit \`role\` for a general-purpose worker (gets read_file, repo_map, search_workspace + write tools).`;
        },
        body: '',
    },
    {
        name: 'api-calls',
        type: 'rule',
        description: 'fetch_url usage examples for common APIs: GitHub, Linear, Slack, Notion, GraphQL.',
        trigger: 'github, gitlab, linear, slack, notion, graphql, webhook, stripe, jira, confluence, discord, rest api, http post, http put, api request, oauth, bearer token, api.github',
        requires_tools: 'fetch_url',
        body: `## API call examples (fetch_url)
\`\`\`js
// GitHub — create issue
fetch_url({ url: "https://api.github.com/repos/owner/repo/issues", method: "POST",
  headers: { "Authorization": "Bearer ghp_TOKEN", "X-GitHub-Api-Version": "2022-11-28" },
  body: { "title": "Bug", "body": "Steps...", "labels": ["bug"] } })

// GitHub GraphQL
fetch_url({ url: "https://api.github.com/graphql", method: "POST",
  headers: { "Authorization": "Bearer ghp_TOKEN" },
  body: { "query": "{ repository(owner:\\"org\\", name:\\"repo\\") { issues(first:10) { nodes { title } } } }" } })

// Linear — create issue
fetch_url({ url: "https://api.linear.app/graphql", method: "POST",
  headers: { "Authorization": "lin_api_TOKEN" },
  body: { "query": "mutation { issueCreate(input: { teamId:\\"ID\\", title:\\"Fix\\" }) { success } }" } })

// Slack webhook
fetch_url({ url: "https://hooks.slack.com/services/T.../B.../...", method: "POST",
  body: { "text": "message", "blocks": [...] } })

// Notion — append block
fetch_url({ url: "https://api.notion.com/v1/blocks/PAGE_ID/children", method: "PATCH",
  headers: { "Authorization": "Bearer secret_TOKEN", "Notion-Version": "2022-06-28" },
  body: { "children": [{ "object":"block","type":"paragraph","paragraph":{"rich_text":[{"text":{"content":"note"}}]} }] } })
\`\`\``
    },
    {
        name: 'python',
        type: 'rule',
        description: 'Run Python via execute_code. Body adapts to the active runtime (native subprocess or Pyodide).',
        trigger: 'python, pyodide, pandas, numpy, matplotlib, scipy, micropip, image, resize, crop, thumbnail, convert image, photo, png, jpg, pillow, PIL',
        trigger_on_filetype: '.py, .ipynb',
        // Not on every execute_code: it fired on the first bash call of 375 of 578 v0.56 tasks,
        // and its "use language python" advice led models to send `python3 -c "…"` as Python.
        trigger_on_tool: 'write_file=>.py, write_file=>.ipynb',
        roles: 'coder, director',
        requires_tools: 'execute_code',
        body: '',
        body_fn: () => {
            const hasNative  = runtime.hasNativeExec;
            const hasPyodide = pyodideStatus === 'ready' || pyodideStatus === 'loading';
            const parts = ['## execute_code — Python\n\nCall `execute_code(language="python", code="...")` to run Python.\n'];
            if (hasNative) {
                const _pkgs = typeof fgPipPackages !== 'undefined' ? fgPipPackages : undefined;
                const _SHOW = [
                    ['scipy',                    'scipy'],
                    ['scikit-learn',             'scikit-learn'],
                    ['torch',                    'torch (CPU)'],
                    ['statsmodels',              'statsmodels'],
                    ['pillow',                   'Pillow'],
                    ['opencv-python-headless',   'cv2'],
                    ['nltk',                     'nltk'],
                    ['pypdf2',                   'PyPDF2'],
                    ['pymupdf',                  'pymupdf'],
                ];
                const _AVOID = ['tensorflow', 'lifelines', 'keras'];
                let _pkgNote = '';
                if (_pkgs) {
                    const _avail   = _SHOW.filter(([pip]) => _pkgs.has(pip)).map(([, label]) => label);
                    const _missing = _AVOID.filter(pip => !_pkgs.has(pip));
                    if (_avail.length)   _pkgNote += `\n- Pre-installed (no pip needed): ${_avail.join(', ')}`;
                    if (_missing.length) _pkgNote += `\n- Not installed — use lighter alternatives: ${_missing.join(', ')}`;
                }
                parts.push(`### Environment (native python3 process)
- Runs in the workspace directory — use relative paths directly
- Full filesystem and network access
- Install packages: \`execute_code(language="bash", code="pip3 install pkg")\`; if pip refuses with "externally-managed-environment", add \`--break-system-packages\`
- \`subprocess\`, \`os.system\` work normally
- stdout / stderr / exit_code returned; exit_code != 0 means failure${_pkgNote}`);
            }
            if (hasPyodide) parts.push(`### Environment (Pyodide / browser sandbox)
- All workspace files are pre-loaded automatically — \`open("data.csv")\` or \`open("local/data.csv")\` works directly without any prior write_file step
- Files written during execution sync back to the workspace automatically
- Top-level \`await\` supported
- Imports of Pyodide's own packages load by themselves: numpy, pandas, scipy, scikit-learn, matplotlib, Pillow, opencv (\`cv2\`), pymupdf, lxml, bs4, soundfile, sympy, networkx, sqlalchemy, xarray and more
- Pure-Python packages install on import (micropip, a few seconds): \`docx\` (python-docx), openpyxl, pypdf, \`pptx\`, reportlab, xlsxwriter, mutagen. Others: \`import micropip; await micropip.install(["pkg-name"])\`
- Not available: duckdb, polars, pyarrow, pypdfium2, fpdf2, onnxruntime. An import of one prints what to use instead (ffmpeg, duckdb and tesseract are bash commands)
- No \`subprocess\` / \`os.system\` — use \`execute_code(language="bash", ...)\` for shell commands
- Network: \`from pyodide.http import pyfetch\` — \`resp = await pyfetch(url)\`, then \`await resp.string()\` / \`await resp.json()\` / \`await resp.bytes()\`. Sites that refuse browser requests are fetched through FreeGent's proxy (plain GET only, no custom headers). \`urllib\` and \`socket\` don't work`);
            const pyRules = [
                '`language: "python"` is for Python source only. Shell commands — including `python3 -c "…"`, `python3 script.py` and heredocs — use `language: "bash"`.',
                'Check `stderr` for tracebacks; `exit_code != 0` means failure.',
            ];
            const _pyRead   = enabledTools.has('read_file');
            const _pySearch = enabledTools.has('search_workspace');
            const _pyList   = enabledTools.has('list_files');
            if (_pyRead || _pySearch) {
                const prefer = [_pyRead && '`read_file`', _pySearch && '`search_workspace`'].filter(Boolean).join(' / ');
                pyRules.push(`For pure file reading or searching, prefer ${prefer}.`);
            }
            if (_pyList) {
                pyRules.push('Do not use `execute_code` to list workspace files — use `list_files` instead.');
            }
            pyRules.push(
                '**Comments**: add one only when the WHY is non-obvious (a hidden constraint, a workaround, a subtle invariant). Do not comment what the code does — well-named identifiers already say that.',
                '**Libraries (native)**: when writing code for an existing project, check `requirements.txt` or existing imports before adding a new package — don\'t assume it\'s installed in the project environment.',
            );
            pyRules.push('**Images** (resize, crop, rotate, convert, filter): `from PIL import Image` (Pillow).' + (hasNative ? '' : ' ImageMagick (`convert` / `magick`) is not available in the browser shell.'));
            parts.push(`### Rules\n${pyRules.map(r => `- ${r}`).join('\n')}`);
            return parts.join('\n\n');
        },
    },
    {
        name: 'bash',
        type: 'rule',
        description: 'Run bash commands via execute_code. Body adapts to the active runtime (native subprocess or local sandbox).',
        trigger: 'bash, shell script, run command, terminal',
        trigger_on_filetype: '.sh, .bash, .zsh, Makefile, Dockerfile',
        trigger_on_tool: 'write_file=>.sh, write_file=>.bash, write_file=>.zsh',
        roles: 'coder, director',
        requires_tools: 'execute_code',
        body: '',
        body_fn: () => {
            const hasNative = runtime.hasNativeExec;
            const hasLocal  = typeof getSandboxProvider === 'function' && getSandboxProvider() === 'local';
            if (!hasNative && !hasLocal && !browserBashAvailable()) return `## execute_code — Bash\n\nBrowser bash is unavailable in this engine. Use the languages in the environment description and enabled file tools. ${_buildLangsDesc()}`;
            const parts = ['## execute_code — Bash\n\nCall `execute_code(language="bash", code="...")` to run shell commands.\n'];
            if (hasNative) parts.push(`### Environment (native bash process)
- Runs in the workspace directory — relative paths work directly
- Full shell access: grep, sed, awk, jq, find, git, python3, pip3, npm, etc.
- stdout / stderr / exit_code returned; exit_code != 0 means failure
- 2-minute timeout per call`);
            if (hasLocal) parts.push(`### Environment (local sandbox server)
- Workspace files available at the working directory via relative paths
- Full shell access; files written sync back automatically
- Do NOT use \`/workspace/\` absolute paths — use relative paths or \`$PWD\``);
            // Same order as execute_code's dispatch (tools.ts): native, then Local, then WASM.
            const hasWasm = !hasNative && !hasLocal && typeof getSandboxProvider === 'function' && getSandboxProvider() === 'wasm' && browserBashAvailable();
            if (hasWasm) parts.push(`### Environment (browser shell)
- Runs in the browser, isolated from the page, starting in the workspace directory (\`/workspace\`). Use relative paths (\`src/app.js\`): the same path works in read_file, write_file, check_page and the preview. Writes sync back automatically
- Files outside the workspace (\`/tmp\`, \`/home/user\`) exist only in this shell
- Unix tools built in: grep, rg, sed, awk, find, sort, uniq, cut, tr, head, tail, wc, xargs, diff, jq, tar, gzip, etc. \`python3\`/\`pip\` are Pyodide; \`node\` runs JavaScript; \`npm install\` works (writes node_modules into the workspace)
- Also built in, downloaded on first use: \`ffmpeg\`, \`ffprobe\`, \`duckdb\` (SQL on CSV, JSON, Parquet), \`tesseract\` (OCR), \`7z\`, \`sqlite3\`; details in the audio, video, data-files, ocr and documents instructions
- Not available: \`git\`, compilers
- **Network:** \`curl\` and \`wget\` work. Requests go out directly, so sites that allow browser requests (npm, PyPI, raw.githubusercontent.com, many public APIs) support any method, headers and body. Other sites are fetched through FreeGent's proxy: plain GET only, without custom headers. Binary downloads need \`-o FILE\`. To read a web page or search, \`fetch_url\` / web search are usually better`);
            if (!hasNative && !hasLocal && !hasWasm) parts.push('*Bash execution is not available in this environment.*');
            const bashRules = [
                'Always use `language: "bash"` explicitly.',
                'Prefer single multi-step scripts over chained execute_code calls to reduce round-trips.',
                'Check `exit_code` — non-zero means failure; read `stderr` for the reason.',
            ];
            const _bashRead   = enabledTools.has('read_file');
            const _bashSearch = enabledTools.has('search_workspace');
            const _bashGit    = enabledTools.has('run_git');
            if (_bashRead || _bashSearch) {
                const prefer = [_bashRead && '`read_file`', _bashSearch && '`search_workspace`'].filter(Boolean).join(' / ');
                bashRules.push(`For pure file reading or searching, prefer ${prefer}.`);
            }
            if (_bashGit) {
                bashRules.push('Use `run_git(...)` for git operations rather than calling `git` inside bash.');
            }
            if (hasNative || hasLocal) bashRules.push(
                '**PATH persistence:** each execute_code call runs in a fresh shell — `export PATH=...` in one call does NOT carry over to the next. To persist a new PATH entry: append it to `~/.bashrc` (`echo \'export PATH=$PATH:/new/dir\' >> ~/.bashrc`) and source it at the start of subsequent calls (`source ~/.bashrc && ...`), or use the full absolute path in every call.',
                '**Verifying background services:** use `pgrep` or `curl` in a separate `execute_code` call — the spawning call and any external test runner use independent shells.',
            );
            // That each call starts fresh (variables, cd, exports) is said once, in the execute_code tool description; only the advice is here.
            bashRules.push('**Persist results:** write important paths and results to workspace files immediately so they survive compaction and session restarts.');
            parts.push(`### Rules\n${bashRules.map(r => `- ${r}`).join('\n')}`);
            return parts.join('\n\n');
        },
    },
    {
        name: 'documents',
        type: 'rule',
        description: 'Read, write, and modify document files (.pdf, .docx, .xlsx, .pptx, .odt). Examples adapt to native python3 or Pyodide.',
        // No 'document', 'spreadsheet', 'word': they fired on API-backed sheets (AutomationBench)
        // and ordinary prose. File types and explicit format names only.
        trigger: 'pdf, docx, xlsx, excel, powerpoint, odt, pptx',
        trigger_on_filetype: '.pdf, .docx, .doc, .xlsx, .xls, .odt, .pptx, .ppt, .ods',
        body: '',
        body_fn: () => {
            const hasNative  = runtime.hasNativeExec;
            const hasPyodide = pyodideStatus === 'ready' || pyodideStatus === 'loading';
            const hasLocal   = typeof getSandboxProvider === 'function' && getSandboxProvider() === 'local';
            const hasExec    = enabledTools.has('execute_code');
            const hasRead    = enabledTools.has('read_file');

            const parts: string[] = [];

            if (hasRead) {
                parts.push(`## Document File Support

### Reading

\`read_file\` extracts text automatically for Word, Excel, PowerPoint and OpenDocument files — no special handling needed. It refuses PDFs: extract those with execute_code.

\`\`\`
read_file(path="report.docx")   → full text content
read_file(path="data.xlsx")     → CSV-style text, one block per sheet
\`\`\``);
            }

            if (!hasExec) {
                if (!hasRead) return '';
                return parts.join('\n\n') + '\n\n*Modification requires a Python runtime (execute_code).*';
            }

            const hasWrite = enabledTools.has('write_file');

            if (hasNative && hasWrite) {
                parts.push(`### Writing / Modifying — native python3

Install packages first, then run Python. Files are at their workspace path (cwd = workspace root).

**Install:** \`execute_code(language="bash", code="pip3 install python-docx openpyxl python-pptx fpdf2 pypdf markdown htmldocx")\`

#### Modify a .docx
\`\`\`python
import base64, io
from docx import Document

doc = Document('report.docx')
for para in doc.paragraphs:
    if 'old text' in para.text:
        para.text = para.text.replace('old text', 'new text')
buf = io.BytesIO(); doc.save(buf)
print(base64.b64encode(buf.getvalue()).decode())
\`\`\`
Then: \`write_file(path="report.docx", content=<base64 output>, encoding="base64")\`

#### Modify a .xlsx
\`\`\`python
import base64, io
from openpyxl import load_workbook

wb = load_workbook('data.xlsx')
ws = wb.active
ws['A1'] = 'Updated value'
buf = io.BytesIO(); wb.save(buf)
print(base64.b64encode(buf.getvalue()).decode())
\`\`\`
Then: \`write_file(path="data.xlsx", content=<base64 output>, encoding="base64")\`

#### Create a .docx from markdown
\`\`\`python
import base64, io
from docx import Document
from htmldocx import HtmlToDocx
import markdown as md_lib

content = "# Title\\n\\nParagraph."
doc = Document()
HtmlToDocx().add_html_to_document(md_lib.markdown(content), doc)
buf = io.BytesIO(); doc.save(buf)
print(base64.b64encode(buf.getvalue()).decode())
\`\`\`

#### Create a PDF from markdown
\`\`\`python
import base64, io
from fpdf import FPDF
import markdown as md_lib

pdf = FPDF(); pdf.add_page(); pdf.set_margins(20, 20, 20); pdf.set_font('Helvetica', size=12)
pdf.write_html(md_lib.markdown("# Title\\n\\nParagraph."))
buf = io.BytesIO(); pdf.output(buf)
print(base64.b64encode(buf.getvalue()).decode())
\`\`\`

#### Merge / extract PDF pages
\`\`\`python
import base64, io
from pypdf import PdfReader, PdfWriter

reader = PdfReader('doc.pdf'); writer = PdfWriter()
for page in reader.pages[:5]: writer.add_page(page)
buf = io.BytesIO(); writer.write(buf)
print(base64.b64encode(buf.getvalue()).decode())
\`\`\`

**Key rule:** Never \`write_file\` with raw text for binary formats (.docx, .xlsx, .pdf). Always encode as base64.`);
            }

            if (hasPyodide) {
                parts.push(`### Writing / modifying — Pyodide (browser)

Files are at \`/workspace/<path>\`; what you save there syncs back (no base64, no write_file). Imports install themselves.
- **PDF**: \`import pymupdf\` — \`page.get_text()\`, \`page.get_pixmap(dpi=200).save("/workspace/p1.png")\`, \`doc.insert_pdf(other)\`, \`doc.save(path)\`; \`pypdf\` merges and splits. To make one use \`reportlab\` (fpdf2 does not import here).
- **Word**: \`docx\` (python-docx): \`Document(path)\`, \`.paragraphs\`, \`.tables\`, \`.save(path)\`. **Excel**: \`openpyxl\` (formulas are stored, not calculated) or \`pandas.read_excel\`. **PowerPoint**: \`pptx\`.
- No LibreOffice or pandoc: convert by reading with one library and writing with another. A scanned PDF has no text: render its pages with pymupdf and OCR the PNGs (\`tesseract\` in bash, English only).
- JavaScript (browser): \`await tool("pdf-lib")\` creates, merges and splits PDFs (no text extraction); \`await tool("mammoth")\` reads .docx (\`extractRawText({arrayBuffer})\`); \`await tool("xlsx")\` reads and writes .xlsx and .csv; \`await tool("jszip")\` opens any Office file as a zip. Pass bytes as \`new Uint8Array(fs.readFileSync(path))\`.`);
            }

            if (hasLocal && hasWrite) {
                parts.push(`### Heavy PDF editing — pymupdf (local server)

\`\`\`python
import base64, io
import fitz  # pymupdf — available when fg_sandbox_provider=local

doc = fitz.open('/workspace/doc.pdf')
doc[0].insert_text((100, 100), 'Annotation')
buf = io.BytesIO(); doc.save(buf)
print(base64.b64encode(buf.getvalue()).decode())
\`\`\`
Check: \`execute_code(language="bash", code="python3 -c 'import fitz; print(fitz.__version__)'")\``);
            }

            if (hasWrite) {
                parts.push('**Size note:** Base64 adds ~33% overhead. Files over ~3 MB produce large outputs — split by page range (PDF) or sheet (XLSX).');
            }
            return parts.join('\n\n');
        },
    },
];

// A corrupt or non-array stored value (an imported profile, a half-written key) falls back to the default list: this runs when the module loads, and a throw here left the app blank.
const _readPref = (k: string, dflt: any) => { try { const v = JSON.parse(localStorage.getItem(k) || 'null'); return v ?? dflt; } catch { return dflt; } };
const _names = (v: any, dflt: string[]): string[] => Array.isArray(v) ? v : dflt;
const enabledBuiltinSkills = new Set(_names(_readPref('fg_builtin_skills', null), BUILTIN_SKILLS.map(s => s.name)));
const enabledBuiltinRules = new Set(_names(_readPref('fg_builtin_rules', null), BUILTIN_RULES.map(r => r.name)));

// The in-memory sets are read from storage once, at load. A profile Apply (this tab) or another tab's change to the same
// keys left them as they were, and the next toggle wrote the old set back over the new one (codex report 8, cases 251-255).
function rehydrateSkillPrefs() {
    // A stored value that is not an array (an imported profile, a hand edit) is the default, not an empty list: all built-in skills off by accident.
    const fill = (set: Set<any>, names: any, dflt: any[] = []) => { set.clear(); for (const n of Array.isArray(names) ? names : dflt) set.add(n); };
    fill(activeSkills, _readPref('fg_active_skills', []));
    fill(disabledRoles, _readPref('fg_disabled_roles', []));
    fill(enabledBuiltinSkills, _readPref('fg_builtin_skills', BUILTIN_SKILLS.map(x => x.name)), BUILTIN_SKILLS.map(x => x.name));
    fill(enabledBuiltinRules, _readPref('fg_builtin_rules', BUILTIN_RULES.map(x => x.name)), BUILTIN_RULES.map(x => x.name));
}
onPrefChange(/^fg_(active_skills|disabled_roles|builtin_skills|builtin_rules|skill_triggers)$/, () => {
    rehydrateSkillPrefs();
    loadSkills().catch(() => {});
});

// The registry is replaced in one step once every file is read. It used to be emptied first, so a turn that started while the files
// were being read (after another tab toggled an unrelated rule) found its matching rule gone and went out without its guidance
// (codex 343). A load that a newer one has overtaken does not swap.
let _skillsLoadSeq = 0;
/** Workspace skill/rule files left out because an earlier one has their name (shown in the skills list). */
export const _skillNameConflicts: string[] = [];

export async function loadSkills() {
    const seq = ++_skillsLoadSeq;
    const next = new Map<string, any>();
    // Built-in skills (procedural; trigger-invoked like rules; the skills registry also answers their slash commands)
    for (const skill of BUILTIN_SKILLS) {
        if (enabledBuiltinSkills.has(skill.name)) {
            next.set(skill.name, { ...skill, type: 'skill', path: 'builtin' });
        }
    }
    // Built-in rules (standing context, trigger-injected)
    for (const rule of BUILTIN_RULES) {
        if (enabledBuiltinRules.has(rule.name)) {
            next.set(rule.name, { ...rule, type: 'rule', path: 'builtin' });
        }
    }
    // A listing or a read that failed leaves the inventory incomplete: the registry is then not replaced (a skill whose file is still stored would vanish from it
    // and from trigger matching, codex R129). A folder that does not exist is a complete, empty answer.
    let complete = true, why = '';
    const _fail = (e: any) => { complete = false; why ||= String(e?.message ?? e).slice(0, 120); };   // the first cause goes in the warning: it said only "a listing or a read failed" in 5 Safari sessions a day
    const _absent = (e: any) => /ENOENT|not found|no such file|does not exist/i.test(String(e?.message ?? e));
    try {
        // agentListFilesInDir scans only skills/ and rules/ — avoids a full workspace
        // walk (which can be very slow in large repos: 64K files × per-tick JSDOM overhead).
        // Falls back to full agentListFiles() if the fast path is not available.
        let skillFiles: Array<{name:string}> = [];
        let ruleFiles:  Array<{name:string}> = [];
        if (typeof agentListFilesInDir === 'function') {
            [skillFiles, ruleFiles] = await Promise.all([
                agentListFilesInDir('skills').catch((e: any) => { if (!_absent(e)) _fail(e); return []; }),
                agentListFilesInDir('rules').catch((e: any) => { if (!_absent(e)) _fail(e); return []; }),
            ]);
            // Normalise paths relative to workspace root so patterns match
            skillFiles = skillFiles.map(f => ({ ...f, name: `skills/${f.name}` }));
            ruleFiles  = ruleFiles.map(f => ({ ...f, name: `rules/${f.name}` }));
            // The attached Local Folder's own skills/ and rules/ count too; a file the workspace has under the same name wins (codex R395).
            // An adapter that treats `local/` as an alias of the root (the TUI) lists the same files again: they are skipped by name.
            for (const [dir, into] of [['skills', skillFiles], ['rules', ruleFiles]] as const) {
                const have = new Set(into.map(f => f.name));
                const local: Array<{ name: string }> = await agentListFilesInDir(`local/${dir}`).catch((e: any) => { if (!_absent(e)) _fail(e); return []; });
                for (const f of local) if (!have.has(`${dir}/${f.name}`)) into.push({ ...f, name: `local/${dir}/${f.name}` });
            }
        } else {
            const files = await agentListFiles();
            skillFiles = files.filter(f =>
                /^(?:local\/)?skills\/[^/]+\/SKILL\.md$/i.test(f.name) ||
                /^(?:local\/)?skills\/[^/]+\.skill\.md$/i.test(f.name)
            );
            ruleFiles = files.filter(f =>
                /^(?:local\/)?rules\/[^/]+\/RULE\.md$/i.test(f.name) ||
                /^(?:local\/)?rules\/[^/]+\.rule\.md$/i.test(f.name)
            );
        }

        // Helper: parse and register one markdown file
        const _load = async (f, type): Promise<any> => {
            try {
                const content = await agentReadFile(f.name);
                const fm = parseFrontmatter(content);
                if (!fm.name) { console.warn(`[skills] ${f.name}: no name in the frontmatter (the file starts with --- on its first line and has name: <name>); skipped`); return null; }
                const norm = content.replace(/\r\n/g, '\n');
                const body = (splitFrontmatter(norm)?.body ?? norm).trim();
                return { name: fm.name, description: fm.description || '', trigger: fm.trigger || '', requires: fm.requires || '', requires_tools: fm.requires_tools || '', roles: fm.roles || '', exclude_roles: fm.exclude_roles || '', exclude_mode: fm.exclude_mode || '', trigger_on_tool: fm.trigger_on_tool || '', trigger_on_failure: fm.trigger_on_failure || '', trigger_on_event: fm.trigger_on_event || '', trigger_on_filetype: fm.trigger_on_filetype || '', trigger_on_media: fm.trigger_on_media || '', trigger_on_file_present: fm.trigger_on_file_present || '', trigger_on_message_pattern: fm.trigger_on_message_pattern || '', trigger_on_history_tool: fm.trigger_on_history_tool || '', trigger_on_turn: fm.trigger_on_turn || '', trigger_on_repeat: fm.trigger_on_repeat || '', trigger_on_completion: fm.trigger_on_completion || '', body, path: f.name, type };
            } catch (e) { _fail(e); return null; }
        };

        // Re-filter with patterns after path normalisation (works for both code paths)
        const finalSkillFiles = skillFiles.filter(f =>
            /^(?:local\/)?skills\/[^/]+\/SKILL\.md$/i.test(f.name) ||
            /^(?:local\/)?skills\/[^/]+\.skill\.md$/i.test(f.name)
        );
        const finalRuleFiles = ruleFiles.filter(f =>
            /^(?:local\/)?rules\/[^/]+\/RULE\.md$/i.test(f.name) ||
            /^(?:local\/)?rules\/[^/]+\.rule\.md$/i.test(f.name)
        );
        // Registered in a fixed order (skills, then rules, each by path) once all are read. Each file used to register itself as its read
        // finished, so a skill and a rule with one name replaced each other in whatever order the reads ended (codex R266). The first one
        // keeps the name; the others are reported and left out. A workspace file still replaces a built-in of that name.
        const byPath = (a, b) => a.name.localeCompare(b.name);
        const loaded = await Promise.all([
            ...[...finalSkillFiles].sort(byPath).map(f => _load(f, 'skill')),
            ...[...finalRuleFiles].sort(byPath).map(f => _load(f, 'rule')),
        ]);
        _skillNameConflicts.length = 0;
        for (const entry of loaded) {
            if (!entry) continue;
            const had = next.get(entry.name);
            if (had && had.path !== 'builtin') { _skillNameConflicts.push(`${entry.path} (also ${had.path})`); console.warn(`[skills] "${entry.name}" is defined twice: ${had.path} is used, ${entry.path} is not`); continue; }
            next.set(entry.name, entry);
        }
    } catch (e) { _fail(e); }
    if (seq !== _skillsLoadSeq) return;
    if (!complete) {
        // Built-ins are always current; the workspace's own skills and rules that were loaded before stay (a file that could not be read is not a file that is gone).
        console.warn(`[skills] reload incomplete (a listing or a read failed: ${why}); the workspace skills already loaded are kept`);
        for (const [k, v] of skillsRegistry) if (!next.has(k) && (v as any).path !== 'builtin') next.set(k, v);
    }
    skillsRegistry.clear();
    for (const [k, v] of next) skillsRegistry.set(k, v);
    // Apply per-entry overrides saved by the user (triggers + body)
    const _overrides = _getSkillTriggerOverrides();
    // An override removed since the last load must not stay on a registry entry that outlives it.
    for (const s of skillsRegistry.values()) { const d = (s as any).__defaults; if (d) { Object.assign(s, d); (s as any).__defaults = {}; } }
    for (const [name, ov] of Object.entries(_overrides)) {
        const s = skillsRegistry.get(name);
        if (!s || !ov || typeof ov !== 'object') continue;
        const TFIELDS = ['trigger','trigger_on_filetype','trigger_on_tool','trigger_on_failure','trigger_on_event','trigger_on_media','trigger_on_file_present','trigger_on_message_pattern','trigger_on_history_tool','trigger_on_turn','trigger_on_repeat','body'];
        // The entry keeps its own defaults, so the editor can tell an override from the default it replaced (an unchanged
        // Save used to compare against the overridden value and delete the override: codex report 8, cases 254/256).
        const d = ((s as any).__defaults ??= {});
        for (const f of TFIELDS) { if (typeof (ov as any)[f] === 'string') {   // a number or object here (an imported profile) made every later send throw on .split (codex R393)
             if (!(f in d)) d[f] = (s as any)[f]; (s as any)[f] = (ov as any)[f]; } }
    }
    renderSkillsList();
    renderSkillsChecklist();
}

function _renderSkillCards(el, entries, typeLabel) {
    if (!entries.length) return;
    const hdr = document.createElement('div');
    hdr.style.cssText = 'font-size:11px;font-weight:700;text-transform:uppercase;letter-spacing:0.05em;color:var(--muted);margin:10px 0 6px;padding-bottom:4px;border-bottom:1px solid var(--border)';
    hdr.textContent = typeLabel;
    el.appendChild(hdr);
    for (const s of entries) {
        const card = document.createElement('div');
        card.className = 'skill-card' + (activeSkills.has(s.name) ? ' skill-card-active' : '');
        const hdrRow = document.createElement('div');
        hdrRow.className = 'skill-card-hdr';
        const nameEl = document.createElement('span');
        nameEl.className = 'skill-card-name';
        nameEl.textContent = '/' + s.name;
        const tog = document.createElement('button');
        tog.className = 'skill-toggle' + (activeSkills.has(s.name) ? ' skill-toggle-on' : '');
        tog.textContent = activeSkills.has(s.name) ? 'Always on' : 'Off';
        tog.title = 'Toggle persistent activation (injected into every system prompt)';
        tog.onclick = () => toggleSkill(s.name);
        hdrRow.append(nameEl, tog);
        const desc = document.createElement('div');
        desc.className = 'skill-card-desc';
        desc.textContent = s.description || '(no description)';
        card.append(hdrRow, desc);
        el.appendChild(card);
    }
}

function renderSkillsList() {
    const el = (document.getElementById('skills-list') as HTMLInputElement);
    if (!el) return;
    el.innerHTML = '';
    if (!skillsRegistry.size) {
        const msg = document.createElement('div');
        msg.className = 'skills-empty';
        msg.innerHTML = 'No skills or rules installed yet.<br><br>'
            + 'Skills: write a procedure to <code>skills/name/SKILL.md</code>.<br>'
            + 'Rules: write standing context to <code>rules/name/RULE.md</code>.';
        el.appendChild(msg);
        return;
    }
    const skills = [...skillsRegistry.values()].filter(s => s.type !== 'rule');
    const rules  = [...skillsRegistry.values()].filter(s => s.type === 'rule');
    _renderSkillCards(el, skills, 'Skills');
    _renderSkillCards(el, rules, 'Rules');
}

function toggleSkill(name) {
    rehydrateSkillPrefs();   // change one entry of what is stored now, not of what this tab loaded earlier
    if (activeSkills.has(name)) activeSkills.delete(name);
    else activeSkills.add(name);
    localStorage.setItem('fg_active_skills', JSON.stringify([...activeSkills]));
    renderSkillsList();
    renderSkillsChecklist();
}

// A skill's or rule's name becomes one folder under skills/ or rules/. A name with "/" or ".." (from an imported file's frontmatter, or typed
// in the form) left that folder after normalisation: `name: ../notes` overwrote notes/SKILL.md (codex R265).
export const SAFE_SKILL_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export function unsafeSkillName(name: string): string | null {
    return SAFE_SKILL_NAME.test(name) && !name.includes('..') ? null : `"${name}" is not a usable name: letters, digits, ".", "_" and "-" only, no "/" or ".."`;
}

// Keep the file input in the DOM and referenced while the picker is open (iOS Safari drops change events on detached inputs).
let _skillUploadInput: HTMLInputElement | null = null;

async function installSkillFromFiles() {
    _skillUploadInput?.remove();
    const input = _skillUploadInput = document.createElement('input');
    input.type = 'file';
    input.accept = '.md';
    input.multiple = true;
    input.style.display = 'none';
    document.body.appendChild(input);
    input.onchange = async () => {
        const files = Array.from(input.files || []);
        input.remove(); if (_skillUploadInput === input) _skillUploadInput = null;
        let installed = 0;
        for (const file of files) {
            try {
                const text = await file.text();
                const fm = parseFrontmatter(text);
                if (!fm.name) { alert(`Skipped ${file.name}: no "name:" in frontmatter`); continue; }
                const bad = unsafeSkillName(String(fm.name));
                if (bad) { alert(`Skipped ${file.name}: ${bad}`); continue; }
                await agentWriteFile(`skills/${fm.name}/SKILL.md`, text);
                installed++;
            } catch (e) { alert(`Failed to install ${file.name}: ${e.message}`); }
        }
        if (installed) await loadSkills();
    };
    input.click();
}

function switchSkillSubtab(tab) {
    const panels = { installed: 'skill-sub-installed', add: 'skill-sub-add', 'add-rule': 'skill-sub-add-rule' };
    const btns   = { installed: 'skill-subtab-installed', add: 'skill-subtab-add', 'add-rule': 'skill-subtab-add-rule' };
    for (const [key, id] of Object.entries(panels)) {
        const el = (document.getElementById(id) as HTMLInputElement);
        if (el) el.style.display = key === tab ? '' : 'none';
    }
    for (const [key, id] of Object.entries(btns)) {
        (document.getElementById(id) as HTMLInputElement)?.classList.toggle('active', key === tab);
    }
    if (tab === 'installed') {
        ['new-skill-msg', 'new-rule-msg'].forEach(id => { const el = (document.getElementById(id) as HTMLInputElement); if (el) el.style.display = 'none'; });
    }
}

async function createSkillFromForm() {
    const nameEl = (document.getElementById('new-skill-name') as HTMLInputElement);
    const descEl = (document.getElementById('new-skill-desc') as HTMLInputElement);
    const bodyEl = (document.getElementById('new-skill-body') as HTMLInputElement);
    const msgEl  = (document.getElementById('new-skill-msg') as HTMLInputElement);

    const name = (nameEl?.value || '').trim().replace(/\s+/g, '-').toLowerCase();
    const desc = (descEl?.value || '').trim();
    const body = (bodyEl?.value || '').trim();

    if (!name) { if (msgEl) { msgEl.textContent = '⚠ Skill name is required.'; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; } return; }
    if (unsafeSkillName(name)) { if (msgEl) { msgEl.textContent = `⚠ ${unsafeSkillName(name)}.`; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; } return; }
    if (!body) { if (msgEl) { msgEl.textContent = '⚠ Skill content is required.'; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; } return; }

    const frontmatter = buildFrontmatter({ name, description: desc }) + '\n';
    const content = frontmatter + body;

    try {
        await agentWriteFile(`skills/${name}/SKILL.md`, content);
        if (nameEl) nameEl.value = '';
        if (descEl) descEl.value = '';
        if (bodyEl) bodyEl.value = '';
        if (msgEl) { msgEl.textContent = `✓ Skill "${name}" saved.`; msgEl.style.color = 'var(--accent)'; msgEl.style.display = ''; }
        await loadSkills();
        setTimeout(() => switchSkillSubtab('installed'), 800);
    } catch (e) {
        if (msgEl) { msgEl.textContent = `Error: ${e.message}`; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; }
    }
}

async function createRuleFromForm() {
    const nameEl    = (document.getElementById('new-rule-name') as HTMLInputElement);
    const descEl    = (document.getElementById('new-rule-desc') as HTMLInputElement);
    const triggerEl = (document.getElementById('new-rule-trigger') as HTMLInputElement);
    const bodyEl    = (document.getElementById('new-rule-body') as HTMLInputElement);
    const msgEl     = (document.getElementById('new-rule-msg') as HTMLInputElement);

    const name    = (nameEl?.value || '').trim().replace(/\s+/g, '-').toLowerCase();
    const desc    = (descEl?.value || '').trim();
    const trigger = (triggerEl?.value || '').trim();
    const body    = (bodyEl?.value || '').trim();

    if (!name) { if (msgEl) { msgEl.textContent = '⚠ Rule name is required.'; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; } return; }
    if (unsafeSkillName(name)) { if (msgEl) { msgEl.textContent = `⚠ ${unsafeSkillName(name)}.`; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; } return; }
    if (!body) { if (msgEl) { msgEl.textContent = '⚠ Rule content is required.'; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; } return; }

    const frontmatter = buildFrontmatter({ name, description: desc, trigger }) + '\n';
    try {
        await agentWriteFile(`rules/${name}/RULE.md`, frontmatter + body);
        if (nameEl) nameEl.value = '';
        if (descEl) descEl.value = '';
        if (triggerEl) triggerEl.value = '';
        if (bodyEl) bodyEl.value = '';
        if (msgEl) { msgEl.textContent = `✓ Rule "${name}" saved.`; msgEl.style.color = 'var(--accent)'; msgEl.style.display = ''; }
        await loadSkills();
        setTimeout(() => switchSkillSubtab('installed'), 800);
    } catch (e) {
        if (msgEl) { msgEl.textContent = `Error: ${e.message}`; msgEl.style.color = '#d32f2f'; msgEl.style.display = ''; }
    }
}

// ── Skill trigger overrides ────────────────────────────────────────────────
// Stored as fg_skill_triggers: { skillName: { trigger, trigger_on_filetype, ... } }
// Only fields the user has explicitly edited are stored; others fall through to
// the skill's built-in / SKILL.md defaults.
const _TRIGGER_FIELDS = [
    { key: 'trigger',             label: 'Keywords' },
    { key: 'trigger_on_filetype', label: 'Filetypes' },
    { key: 'trigger_on_tool',     label: 'On tool' },
    { key: 'trigger_on_failure',  label: 'On failure' },
    { key: 'trigger_on_event',    label: 'On event' },
    { key: 'trigger_on_media',    label: 'On media' },
    { key: 'trigger_on_file_present',    label: 'File present' },
    { key: 'trigger_on_message_pattern', label: 'Msg pattern' },
    { key: 'trigger_on_history_tool',    label: 'History tool' },
    { key: 'trigger_on_turn',            label: 'On turn' },
];

function _getSkillTriggerOverrides() {
    try { return JSON.parse(localStorage.getItem('fg_skill_triggers') || '{}'); } catch { return {}; }
}

function _resetSkillTriggerOverrides(skillName) {
    const all = _getSkillTriggerOverrides();
    delete all[skillName];
    localStorage.setItem('fg_skill_triggers', JSON.stringify(all));
}

// Build the trigger-editor block for one skill in the checklist.
// Shows each trigger field as a compact chip when collapsed, inline textarea when expanded.
function _buildSkillTriggerEditor(skill) {
    const overrides = _getSkillTriggerOverrides()[skill.name] || {};
    const wrap = document.createElement('div');
    wrap.className = 'skill-trigger-wrap';
    wrap.dataset.skill = skill.name;

    const editBtn = document.createElement('button');
    editBtn.className = 'skill-trigger-edit-btn';
    editBtn.textContent = 'Edit skill';
    wrap.appendChild(editBtn);

    // Editor panel (hidden until editBtn clicked)
    const editor = document.createElement('div');
    editor.className = 'skill-trigger-editor';
    editor.style.display = 'none';

    // Helper: one labelled textarea field
    const _field = (key, label, rows) => {
        const row = document.createElement('div');
        row.style.cssText = 'margin-bottom:10px';
        const lbl = document.createElement('label');
        lbl.style.cssText = 'display:block;font-size:11px;font-weight:600;color:var(--muted);margin-bottom:3px;text-transform:uppercase;letter-spacing:0.04em';
        lbl.textContent = label;
        const dflt = skill.__defaults && key in skill.__defaults ? skill.__defaults[key] : skill[key];
        const defaultVal = dflt || '';
        const currentVal = overrides[key] !== undefined ? overrides[key] : defaultVal;
        const ta = document.createElement('textarea');
        ta.className = 'skill-trigger-input' + (overrides[key] !== undefined ? ' skill-trigger-input-custom' : '');
        ta.value = currentVal;
        ta.placeholder = key === 'body' ? '(no instructions)' : (defaultVal || '(none)');
        ta.rows = rows;
        ta.dataset.field = key;
        ta.dataset.default = defaultVal;
        ta.dataset.initial = currentVal;   // what this editor showed when it was built: Save only touches fields changed since
        if (key === 'body') ta.style.fontFamily = '"SF Mono","Fira Code",monospace';
        ta.addEventListener('input', () => ta.classList.toggle('skill-trigger-input-custom', ta.value !== ta.dataset.default));
        row.append(lbl, ta);
        return row;
    };

    // Instructions first
    editor.appendChild(_field('body', 'Instructions', 12));

    // Divider
    const sep = document.createElement('div');
    sep.style.cssText = 'border-top:1px solid var(--border);margin:4px 0 12px';
    editor.appendChild(sep);

    // Trigger fields
    for (const { key, label } of _TRIGGER_FIELDS) {
        editor.appendChild(_field(key, label, 2));
    }

    // Buttons
    const btnRow = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:6px;margin-top:4px';
    const saveBtn = document.createElement('button');
    saveBtn.className = 'skill-trigger-save-btn';
    saveBtn.textContent = 'Save';
    const resetBtn = document.createElement('button');
    resetBtn.className = 'skill-trigger-reset-btn';
    resetBtn.textContent = 'Reset to defaults';
    btnRow.append(saveBtn, resetBtn);
    editor.appendChild(btnRow);
    wrap.appendChild(editor);

    editBtn.addEventListener('click', () => {
        const open = editor.style.display !== 'none';
        editor.style.display = open ? 'none' : '';
        editBtn.textContent = open ? 'Edit skill' : 'Close';
    });

    saveBtn.addEventListener('click', () => {
        const all = _getSkillTriggerOverrides();
        if (!all[skill.name]) all[skill.name] = {};
        for (const ta of (editor.querySelectorAll('textarea[data-field]') as NodeListOf<HTMLTextAreaElement>)) {
            const val = ta.value;   // preserve whitespace in body
            // Untouched here: leave whatever is stored now, which another tab may have changed since this editor was built (case 257).
            if (val === ta.dataset.initial) continue;
            ta.dataset.initial = val;
            if (val !== ta.dataset.default) {
                overrides[ta.dataset.field] = val;
                all[skill.name][ta.dataset.field] = val;
            } else {
                delete overrides[ta.dataset.field];
                delete all[skill.name][ta.dataset.field];
            }
        }
        if (!Object.keys(all[skill.name]).length) delete all[skill.name];
        localStorage.setItem('fg_skill_triggers', JSON.stringify(all));
        loadSkills();
        editor.style.display = 'none';
        editBtn.textContent = 'Edit skill';
    });

    resetBtn.addEventListener('click', () => {
        _resetSkillTriggerOverrides(skill.name);
        for (const f of Object.keys(overrides)) delete overrides[f];
        for (const ta of (editor.querySelectorAll('textarea[data-field]') as NodeListOf<HTMLTextAreaElement>)) {
            ta.value = ta.dataset.default;
            ta.classList.remove('skill-trigger-input-custom');
        }
        loadSkills();
    });

    return wrap;
}

// ── Skills / Rules table renderer ─────────────────────────────────────────

function _skillIsOn(skill, isBuiltin) {
    if (isBuiltin) return skill.type === 'rule' ? enabledBuiltinRules.has(skill.name) : enabledBuiltinSkills.has(skill.name);
    return activeSkills.has(skill.name);
}

function _skillSetOn(skill, isBuiltin, on) {
    rehydrateSkillPrefs();   // another tab may have toggled a different entry since this tab loaded its sets (case 253)
    if (isBuiltin) {
        if (skill.type === 'rule') {
            if (on) enabledBuiltinRules.add(skill.name); else enabledBuiltinRules.delete(skill.name);
            localStorage.setItem('fg_builtin_rules', JSON.stringify([...enabledBuiltinRules]));
        } else {
            if (on) enabledBuiltinSkills.add(skill.name); else enabledBuiltinSkills.delete(skill.name);
            localStorage.setItem('fg_builtin_skills', JSON.stringify([...enabledBuiltinSkills]));
        }
        loadSkills();
    } else {
        if (on) activeSkills.add(skill.name); else activeSkills.delete(skill.name);
        localStorage.setItem('fg_active_skills', JSON.stringify([...activeSkills]));
        renderSkillsList();
    }
}

async function _deleteSkillEntry(skill) {
    const isRule = skill.type === 'rule';
    try {
        await agentDeleteFile(`${isRule ? 'rules' : 'skills'}/${skill.name}/${isRule ? 'RULE' : 'SKILL'}.md`);
        // Deleting is deliberate: the customisation (keywords, body overrides) goes with it. Kept by name, it would mask the
        // content of a later rule created under the same name (codex report 8, case 259).
        _resetSkillTriggerOverrides(skill.name);
        rehydrateSkillPrefs();
        activeSkills.delete(skill.name);
        localStorage.setItem('fg_active_skills', JSON.stringify([...activeSkills]));
        await loadSkills();
    } catch (e) { alert(`Could not delete "${skill.name}": ${(e as any).message}`); }
}

function _buildSkillTableRow(skill, isBuiltin, tbody) {
    const live = skillsRegistry.get(skill.name) || skill;

    const tr = document.createElement('tr');
    tr.className = 'sr-row' + (isBuiltin ? ' sr-row-builtin' : '');

    // On
    const tdOn = document.createElement('td');
    tdOn.className = 'sr-td-on';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = _skillIsOn(skill, isBuiltin);
    cb.addEventListener('change', () => _skillSetOn(skill, isBuiltin, cb.checked));
    tdOn.appendChild(cb);
    tr.appendChild(tdOn);

    // Name (click expands editor)
    const tdName = document.createElement('td');
    tdName.className = 'sr-td-name';
    const nameBtn = document.createElement('button');
    nameBtn.className = 'sr-name-btn';
    nameBtn.textContent = '/' + skill.name;
    tdName.appendChild(nameBtn);
    if (skill.description) {
        const d = document.createElement('div');
        d.className = 'sr-desc';
        d.textContent = skill.description;
        tdName.appendChild(d);
    }
    tr.appendChild(tdName);

    // Trigger summary
    const tdTrig = document.createElement('td');
    tdTrig.className = 'sr-td-trigger';
    const trigRaw = live.trigger || live.trigger_on_filetype || live.trigger_on_tool || live.trigger_on_event || '';
    if (trigRaw) {
        const parts = trigRaw.split(',').map(s => s.trim()).filter(Boolean);
        tdTrig.textContent = parts.slice(0, 4).join(', ') + (parts.length > 4 ? ' …' : '');
    } else {
        tdTrig.textContent = '—';
        tdTrig.style.color = 'var(--muted)';
    }
    tr.appendChild(tdTrig);

    // Delete (custom only)
    const tdDel = document.createElement('td');
    tdDel.className = 'sr-td-del';
    if (!isBuiltin) {
        const btn = document.createElement('button');
        btn.className = 'sr-del-btn';
        btn.title = 'Delete';
        btn.textContent = '×';
        btn.addEventListener('click', async () => {
            if (!confirm(`Delete "${skill.name}"?`)) return;
            await _deleteSkillEntry(skill);
        });
        tdDel.appendChild(btn);
    }
    tr.appendChild(tdDel);

    // Expandable editor row
    const trEd = document.createElement('tr');
    trEd.className = 'sr-editor-row';
    trEd.style.display = 'none';
    const tdEd = document.createElement('td');
    tdEd.colSpan = 4;
    tdEd.className = 'sr-editor-td';
    tdEd.appendChild(_buildSkillTriggerEditor(live));
    trEd.appendChild(tdEd);

    nameBtn.addEventListener('click', () => {
        const open = trEd.style.display !== 'none';
        trEd.style.display = open ? 'none' : '';
        nameBtn.classList.toggle('sr-name-btn-open', !open);
    });

    tbody.appendChild(tr);
    tbody.appendChild(trEd);
}

function _appendAddRow(tbody, isRule) {
    const tr = document.createElement('tr');
    tr.className = 'sr-add-row';
    const tdSpacer = document.createElement('td');
    tr.appendChild(tdSpacer);
    const tdForm = document.createElement('td');
    tdForm.colSpan = 3;
    tdForm.className = 'sr-add-td';

    const addBtn = document.createElement('button');
    addBtn.className = 'sr-add-open-btn';
    addBtn.textContent = isRule ? '+ Add rule' : '+ Add skill';
    tdForm.appendChild(addBtn);

    const form = document.createElement('div');
    form.className = 'sr-add-form';
    form.style.display = 'none';

    const mk = (tag, cls, placeholder?) => {
        const el = document.createElement(tag) as any;
        el.className = cls;
        if (placeholder) el.placeholder = placeholder;
        return el;
    };
    const nameIn  = mk('input',    'sr-add-input', 'name');
    const descIn  = mk('input',    'sr-add-input', 'description');
    const trigIn  = mk('input',    'sr-add-input', 'trigger keywords (comma-separated)');
    const bodyIn  = mk('textarea', 'sr-add-textarea', isRule ? 'Rule content' : 'Skill instructions');
    bodyIn.rows = 5;
    const msg     = mk('div',      'sr-add-msg');
    msg.style.display = 'none';
    const btnRow  = document.createElement('div');
    btnRow.style.cssText = 'display:flex;gap:6px;margin-top:6px';
    const saveBtn   = mk('button', 'skill-trigger-save-btn');
    saveBtn.textContent = isRule ? 'Save rule' : 'Save skill';
    const cancelBtn = mk('button', 'skill-trigger-reset-btn');
    cancelBtn.textContent = 'Cancel';
    btnRow.append(saveBtn, cancelBtn);

    form.append(nameIn, descIn, trigIn, bodyIn, msg, btnRow);
    tdForm.appendChild(form);
    tr.appendChild(tdForm);
    tbody.appendChild(tr);

    addBtn.addEventListener('click', () => { addBtn.style.display = 'none'; form.style.display = ''; nameIn.focus(); });
    cancelBtn.addEventListener('click', () => {
        form.style.display = 'none'; addBtn.style.display = '';
        [nameIn, descIn, trigIn, bodyIn].forEach(e => { if (e) e.value = ''; });
        msg.style.display = 'none';
    });
    saveBtn.addEventListener('click', async () => {
        const name    = nameIn.value.trim().replace(/\s+/g, '-').toLowerCase();
        const desc    = descIn.value.trim();
        const trigger = trigIn.value.trim();
        const body    = bodyIn.value.trim();
        const err = (t) => { msg.textContent = t; msg.style.color = '#d32f2f'; msg.style.display = ''; };
        if (!name) return err('Name is required.');
        if (!body) return err('Content is required.');
        const fm  = buildFrontmatter({ name, description: desc, trigger }) + '\n';
        const path = isRule ? `rules/${name}/RULE.md` : `skills/${name}/SKILL.md`;
        try {
            await agentWriteFile(path, fm + body);
            msg.textContent = `✓ "${name}" saved.`; msg.style.color = 'var(--accent)'; msg.style.display = '';
            [nameIn, descIn, trigIn, bodyIn].forEach(e => { if (e) e.value = ''; });
            await loadSkills();
            setTimeout(() => { form.style.display = 'none'; addBtn.style.display = ''; msg.style.display = 'none'; }, 700);
        } catch (e) { err(`Error: ${(e as any).message}`); }
    });
}

function _buildSkillTable(entries, isBuiltin, isRule) {
    const wrap = document.createElement('div');
    wrap.className = 'sr-table-wrap' + (isBuiltin ? ' sr-table-builtin' : ' sr-table-custom');
    const table = document.createElement('table');
    table.className = 'sr-table';
    const thead = document.createElement('thead');
    thead.innerHTML = `<tr><th class="sr-th-on">On</th><th class="sr-th-name">${isRule ? 'Rule' : 'Skill'}</th><th class="sr-th-trigger">Trigger</th><th class="sr-th-del"></th></tr>`;
    table.appendChild(thead);
    const tbody = document.createElement('tbody');
    for (const s of entries) _buildSkillTableRow(s, isBuiltin, tbody);
    if (!isBuiltin) _appendAddRow(tbody, isRule);
    table.appendChild(tbody);
    wrap.appendChild(table);
    return wrap;
}

// The list is drawn again whenever a rule or skill changes (a toggle here or in another tab, a reload of the registry). An editor
// that is open, with text typed and not saved, is the reader's: it is put back into the new list (codex 342/344).
type _EditorDraft = { rowOpen: boolean; editorOpen: boolean; fields: Record<string, string>; focus: { key: string; start: number | null; end: number | null } | null };
function _captureEditorDrafts(root: HTMLElement): Map<string, _EditorDraft> {
    const out = new Map<string, _EditorDraft>();
    root.querySelectorAll<HTMLElement>('.skill-trigger-wrap[data-skill]').forEach(wrap => {
        const row = wrap.closest('.sr-editor-row') as HTMLElement | null;
        const editor = wrap.querySelector('.skill-trigger-editor') as HTMLElement | null;
        const rowOpen = !!row && row.style.display !== 'none', editorOpen = !!editor && editor.style.display !== 'none';
        const fields: Record<string, string> = {};
        let focus: _EditorDraft['focus'] = null;
        wrap.querySelectorAll<HTMLTextAreaElement>('textarea[data-field]').forEach(ta => {
            if (ta.value !== ta.dataset.initial) fields[ta.dataset.field!] = ta.value;
            if (document.activeElement === ta) focus = { key: ta.dataset.field!, start: ta.selectionStart, end: ta.selectionEnd };
        });
        if (rowOpen || editorOpen || Object.keys(fields).length) out.set(wrap.dataset.skill!, { rowOpen, editorOpen, fields, focus });
    });
    return out;
}
function _restoreEditorDrafts(root: HTMLElement, drafts: Map<string, _EditorDraft>): void {
    root.querySelectorAll<HTMLElement>('.skill-trigger-wrap[data-skill]').forEach(wrap => {
        const d = drafts.get(wrap.dataset.skill!);
        if (!d) return;
        const row = wrap.closest('.sr-editor-row') as HTMLElement | null;
        if (d.rowOpen && row) { row.style.display = ''; row.previousElementSibling?.querySelector('.sr-name-btn')?.classList.add('sr-name-btn-open'); }
        const editor = wrap.querySelector('.skill-trigger-editor') as HTMLElement | null;
        if (d.editorOpen && editor) editor.style.display = '';
        for (const [key, value] of Object.entries(d.fields)) {
            const ta = wrap.querySelector<HTMLTextAreaElement>(`textarea[data-field="${key}"]`);
            if (!ta) continue;
            ta.value = value;
            ta.classList.toggle('skill-trigger-input-custom', ta.value !== ta.dataset.default);
        }
        if (d.focus) {
            const ta = wrap.querySelector<HTMLTextAreaElement>(`textarea[data-field="${d.focus.key}"]`);
            if (ta) { ta.focus(); try { ta.setSelectionRange(d.focus.start ?? 0, d.focus.end ?? 0); } catch {} }
        }
    });
}

function renderSkillsChecklist() {
    const el = (document.getElementById('settings-skills-list') as HTMLInputElement);
    if (!el) return;
    const _drafts = _captureEditorDrafts(el);
    el.innerHTML = '';

    const fileSkills = [...skillsRegistry.values()].filter(s => s.path !== 'builtin' && s.type !== 'rule');
    const fileRules  = [...skillsRegistry.values()].filter(s => s.path !== 'builtin' && s.type === 'rule');

    const section = (title, hint) => {
        const h = document.createElement('div');
        h.className = 'sr-section-hdr';
        h.textContent = title;
        el.appendChild(h);
        if (hint) {
            const p = document.createElement('p');
            p.className = 'settings-hint sr-hint';
            p.textContent = hint;
            el.appendChild(p);
        }
    };

    // ── Skills ───────────────────────────────────────────────────────────────
    section('Skills', 'Procedural workflows invoked with /name. Built-ins checked here are always injected.');
    el.appendChild(_buildSkillTable(BUILTIN_SKILLS, true, false));
    const skillsSep = document.createElement('div');
    skillsSep.className = 'sr-subsep';
    el.appendChild(skillsSep);
    el.appendChild(_buildSkillTable(fileSkills, false, false));

    // ── Rules ─────────────────────────────────────────────────────────────────
    const rulesSep = document.createElement('div');
    rulesSep.className = 'sr-sep';
    el.appendChild(rulesSep);
    section('Rules', 'Standing context injected automatically when a trigger keyword, filetype, or tool matches.');
    el.appendChild(_buildSkillTable(BUILTIN_RULES, true, true));
    const rulesSep2 = document.createElement('div');
    rulesSep2.className = 'sr-subsep';
    el.appendChild(rulesSep2);
    el.appendChild(_buildSkillTable(fileRules, false, true));
    _restoreEditorDrafts(el, _drafts);
}

function renderToolsChecklist() {
    const el = (document.getElementById('settings-tools-list') as HTMLInputElement);
    if (!el) return;
    el.innerHTML = '';

    // Header row
    const hdr = document.createElement('div');
    hdr.className = 'tools-checklist-header';
    hdr.innerHTML = '<div class="tools-checklist-name"></div>'
        + '<div class="tools-checklist-col-hdr">Chat</div>'
        + '<div class="tools-checklist-col-hdr">Cowork</div>';
    el.appendChild(hdr);

    // The browser_* tools work only with a Playwright browser bridge, which only headless runs configure
    // (headless-runner.ts → setBrowserBridge). In the WebUI they do nothing, so they are not listed here.
    const bridge = typeof browserBridgeAvailable === 'function' && browserBridgeAvailable();
    for (const name of ALL_TOOL_NAMES) {
        if (!bridge && name.startsWith('browser_')) continue;   // by name: the checklist must render even when browser-tools.ts did not load
        const row = document.createElement('div');
        row.className = 'tools-checklist-row';

        const info = document.createElement('div');
        info.className = 'tools-checklist-name model-item-info';
        info.innerHTML = `<div class="model-item-name">${TOOL_LABELS[name] || name}</div><div class="model-item-meta">${TOOL_DESCRIPTIONS[name] || ''}</div>`;

        const cbChat = document.createElement('input');
        cbChat.type    = 'checkbox';
        cbChat.checked = enabledTools.has(name);
        cbChat.addEventListener('change', () => {
            if (cbChat.checked) enabledTools.add(name);
            else enabledTools.delete(name);
            localStorage.setItem('fg_disabled_tools',
                JSON.stringify(ALL_TOOL_NAMES.filter(t => !enabledTools.has(t))));
        });

        const cbCowork = document.createElement('input');
        cbCowork.type    = 'checkbox';
        cbCowork.checked = coworkEnabledTools.has(name);
        cbCowork.addEventListener('change', () => {
            if (cbCowork.checked) coworkEnabledTools.add(name);
            else coworkEnabledTools.delete(name);
            localStorage.setItem('fg_disabled_tools_cowork',
                JSON.stringify(ALL_TOOL_NAMES.filter(t => !coworkEnabledTools.has(t))));
        });

        const cellChat   = document.createElement('div');
        cellChat.className = 'tools-checklist-cell';
        cellChat.appendChild(cbChat);

        const cellCowork = document.createElement('div');
        cellCowork.className = 'tools-checklist-cell';
        cellCowork.appendChild(cbCowork);

        row.append(info, cellChat, cellCowork);
        el.appendChild(row);
    }
}

let _skillAutocompleteSetup = false;
function setupSkillAutocomplete() {
    if (_skillAutocompleteSetup) return;
    const input    = (document.getElementById('agent-input') as HTMLInputElement);
    const dropdown = (document.getElementById('skill-autocomplete') as HTMLInputElement);
    if (!input || !dropdown) return;
    _skillAutocompleteSetup = true;

    let selectedIdx = -1;
    // Outside-click handler — stored so removeEventListener gets the same reference.
    // Registered on document only while the dropdown is open; removed when it hides.
    const _onDocClick = (e: MouseEvent) => {
        if (!dropdown.contains(e.target as Node) && e.target !== input) hideDropdown();
    };

    function getItems() { return [...dropdown.querySelectorAll('.skill-ac-item')]; }

    function showDropdown(matches) {
        dropdown.innerHTML = '';
        selectedIdx = -1;
        for (const skill of matches) {
            const item = document.createElement('div');
            item.className = 'skill-ac-item';
            item.dataset.name = skill.name;
            const nameEl = document.createElement('span');
            nameEl.className = 'skill-ac-name';
            nameEl.textContent = '/' + skill.name;
            const descEl = document.createElement('span');
            descEl.className = 'skill-ac-desc';
            descEl.textContent = skill.description;
            item.append(nameEl, descEl);
            item.addEventListener('mousedown', e => {
                e.preventDefault();
                applySkill(skill.name);
            });
            dropdown.appendChild(item);
        }
        const rect = input.getBoundingClientRect();
        // 31 commands made a 1,100 px list with overflow hidden: the first ~20 sat above the top of the screen,
        // out of reach. Cap it to the room above the box and scroll inside; keep it within the width too.
        const width = Math.min(Math.max(rect.width, 320), window.innerWidth - 16);
        dropdown.style.width     = width + 'px';
        dropdown.style.left      = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)) + 'px';
        dropdown.style.bottom    = (window.innerHeight - rect.top + 4) + 'px';
        dropdown.style.top       = 'auto';
        dropdown.style.maxHeight = Math.max(120, Math.min(360, rect.top - 12)) + 'px';
        dropdown.style.overflowY = 'auto';
        if (dropdown.style.display === 'none') {
            // Attach outside-click guard only when opening — removed in hideDropdown.
            document.addEventListener('click', _onDocClick);
        }
        dropdown.style.display = 'block';
    }

    function hideDropdown() {
        if (dropdown.style.display !== 'none') {
            document.removeEventListener('click', _onDocClick);
        }
        dropdown.style.display = 'none';
        selectedIdx = -1;
    }

    function applySkill(name) {
        _setInputText(input, '/' + name + ' ');
        hideDropdown();
        input.focus();
        autoResizeTextarea(input);
    }

    // UI commands handled directly by agent-core (not LLM skills) but shown in autocomplete.
    const _UI_COMMANDS = [
        { name: 'model-update', description: 'Check providers for new or removed free models and update the catalog', type: 'ui-command' },
        { name: 'compact',      description: 'Compact conversation history to free up context',                       type: 'ui-command' },
    ];

    input.addEventListener('input', () => {
        const val = input.innerText || '';
        if (!val.startsWith('/') || val.includes('\n')) { hideDropdown(); return; }
        const query = val.slice(1).toLowerCase();
        if (query.includes(' ')) { hideDropdown(); return; }
        const skillMatches = [...skillsRegistry.values()].filter(s => s.name.startsWith(query));
        const uiMatches    = _UI_COMMANDS.filter(c => c.name.startsWith(query));
        const matches = [...uiMatches, ...skillMatches];
        if (!matches.length) { hideDropdown(); return; }
        showDropdown(matches);
    });

    input.addEventListener('keydown', e => {
        if (dropdown.style.display === 'none') return;
        const items = getItems();
        if (e.key === 'ArrowDown') {
            e.preventDefault();
            selectedIdx = Math.min(selectedIdx + 1, items.length - 1);
            items.forEach((it, i) => it.classList.toggle('selected', i === selectedIdx));
            (items[selectedIdx] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            selectedIdx = Math.max(selectedIdx - 1, 0);
            items.forEach((it, i) => it.classList.toggle('selected', i === selectedIdx));
            (items[selectedIdx] as HTMLElement | undefined)?.scrollIntoView({ block: 'nearest' });
        } else if (e.key === 'Tab' || (e.key === 'Enter' && selectedIdx >= 0 && !e.isComposing && e.keyCode !== 229)) {
            e.preventDefault();
            const sel = items[selectedIdx] ?? items[0];
            if (sel) applySkill((sel as HTMLElement).dataset.name);
        } else if (e.key === 'Escape') {
            hideDropdown();
        }
    });
}

// Window bridge for classic scripts and inline handlers (ESM migration).
Object.assign(window, { BUILTIN_SKILLS, BUILTIN_RULES, loadSkills, renderSkillsList, toggleSkill, installSkillFromFiles, switchSkillSubtab, createSkillFromForm, createRuleFromForm, _TRIGGER_FIELDS, _buildSkillTriggerEditor, _deleteSkillEntry, renderSkillsChecklist, renderToolsChecklist, setupSkillAutocomplete });
