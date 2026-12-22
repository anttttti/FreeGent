# CLI (headless)

`fg-run.ts` runs the agent without a UI, for scripts, CI and benchmarks. It needs Node.js 22.22.2+ (or 24.15+, or 26+) and a clone of the repository.

```bash
# Agent with tools, working in a directory
npx tsx fg-run.ts --task "Refactor the auth module to use async/await" \
  --workspace ./myproject --provider google --api-key $GEMINI_API_KEY

# Task text from a file
npx tsx fg-run.ts --task-file task.txt --workspace ./myproject

# One model call, no tools
npx tsx fg-run.ts --prompt "Summarise this: $(cat notes.txt)" --provider google

# Provider and model in one flag
npx tsx fg-run.ts --task "Write unit tests" --llm "google|gemini-2.5-flash"

# A local model
npx tsx fg-run.ts --task "Write unit tests for src/api.py" \
  --api-url http://localhost:8000/v1 --provider custom --model qwen3
```

`freegent -p` (after `npm link`, see [Local or self-hosted](index.md#install)) is the short form of `npx tsx fg-run.ts`. For pipelines, `-p` (`--print`) runs the agent and prints only the answer on stdout (no metrics line, no progress banners). Text piped in is added to the request, and `-p` with no text reads the whole request from stdin:

```bash
git diff | freegent -p "review this"
echo "What does this error mean: $(tail -3 build.log)" | freegent -p --no-tools
```

A request that starts with `/loop` is repeated: `freegent -p "/loop 5x [30m] [until 17:30] run the tests and fix what fails"` runs the agent up to 5 times, for 30 minutes, or until 17:30 (the first limit reached ends it; with none it runs until you press Ctrl+C). A run in progress is never cut off, each run is separate in the same workspace, and a run that ends with an error ends the loop. It works with the agent run, not with `--prompt` or `--no-tools`.

Exactly one of `--task` (alias `--workflow`), `--task-file` or `--prompt` is needed; giving two is an error, as is an option that needs a value and has none, or an option the command does not have (`--workspce`, or `--write-allow=out/`: write the value as the next argument). Output goes to stdout (only the answer, and for a task the metrics lines; progress and diagnostics go to stderr), and every model turn is logged as JSON lines. The workspace's `AGENTS.md` and `roles/*.md` are read, as in the web app. Run `npx tsx fg-run.ts --help` for the authoritative list.

## Keys

`fg-run.ts` loads `.env` and `~/.config/freegent/credentials`. Supported provider keys and aliases
are listed in [Default providers](../models/providers.md), including `MOONMATH_API_KEY` and
`REQUESTY_API_KEY`. `--api-key` (or `FREEGENT_API_KEY`) overrides the key for
the selected provider. For another OpenAI-compatible endpoint, use `--provider custom`
with `--api-url` and `--api-key`.

## Flags

| Flag | Default | Meaning |
|---|---|---|
| `--task`, `--workflow`, `--task-file` | | Run the agent with tools |
| `--prompt` | | One model call, no tools |
| `--workspace` | `$WORKSPACE_ROOT`, else cwd | Root for file operations |
| `--llm "provider\|model"` | | Combined selector; overrides `--provider` and `--model` |
| `--provider`, `--model` | `openai`, none | Also `FREEGENT_PROVIDER`, `FREEGENT_MODEL` |
| `--api-key`, `--api-url` | | Also `FREEGENT_API_KEY`, `FREEGENT_API_URL` |
| `-p`, `--print` | | Pipeline form: only the answer on stdout, piped text added to the request (see above) |
| `--no-tools` | | With `-p`: a plain model call without tools |
| `--no-stdin` | | With `-p`: do not read standard input (for a wrapper whose pipe is never closed) |
| `--print-model` | | Print the resolved primary model and exit |
| `-h`, `--help` | | Print the usage and exit |
| `-v`, `--version` | | `freegent` only: print the version and exit (the deployment tag, or `git describe` in a clone, e.g. `v1.0.77-3-gabc1234`) |
| `--main-role` | the Director | Role of the main agent. Also `FREEGENT_MAIN_ROLE`. An unknown name prints `unknown role "x" — using Director` and the run goes on as the Director |
| `--max-rounds` | the setting `fg_agent_max_rounds` (100) | Step limit of the turn, 1 to 500. Also `FREEGENT_MAX_ROUNDS`. Unset or 0 leaves the saved setting alone |
| `--reply-channel-hint` | | For runners whose counterpart is reached through a tool, not chat output: text shown to the model when it answers in chat instead. Also `FREEGENT_REPLY_CHANNEL_HINT` |
| `--thinking-level` | the model's own (no thinking control is sent) | `default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; mapped to each provider's own budget or effort, see [Thinking level](../models/rotation.md#thinking-level). Also `FREEGENT_THINKING_LEVEL`; any other value is refused |
| `--temperature` | the provider's default | 0 to 2; a value outside it is refused |
| `--timeout` | 1800000 | Abort after this many ms (also for `--prompt`) |
| `--context-window` | none | Total token budget; enables per-step clamping |
| `--compaction-limit` | 80000 | Compact when the estimated history passes this many tokens |
| `--retry-mode`, `--retry-fixed-ms` | `exponential`, 120000 | Retry delay style |
| `--disable-tools`, `--enable-tools` | | Comma-separated tool names |
| `--fetch-allow` | | Restrict `fetch_url` to these origins and disable other outbound tools (a request policy, not containment) |
| `--write-allow` | | Comma-separated files or directories (`out/,notes/report.md`): `write_file`, `append_file`, `replace_in_file`, `apply_patch`, `delete_file` and `undo_write` may only touch these, any other path is refused with the allowed list in the message. Request policy, not containment: `execute_code` can still write anywhere. Also `FREEGENT_WRITE_ALLOW` |
| `--browser-url` | | Text-only Playwright bridge for the `browser_*` tools |
| `--mcp-config` | | JSON array of MCP servers for this run; replaces saved ones |
| `--sidecar-dir` | | Write `fg-tasks/` and `memory/` here instead of the workspace |
| `--log`, `--no-log` | `~/.freegent/fg-agent.log` | JSONL turn log |
| `--yolo`, `--dangerously-skip-permissions` | | Accepted and ignored, so scripts written for other agents still run: this form has nobody to ask and allows everything (the [TUI](tui.md#tool-approval) uses them to skip its questions) |

## Exit codes

The `freegent` command itself exits `2` for a routing error (such as `--prompt` with no message), `0` for `--help` and `--version`, and `1` when the `tsx` package is not installed; everything else is the exit code of the program it started. When it is not run in a terminal, `--prompt "…"` is rewritten to `-p "…"`.

`0`: the run finished (also `--help` and `--print-model`). `1`: the run or the model call ended in an error, a task file or MCP config could not be read, or no request was given (the usage is printed). `2`: the command line is invalid: an unknown option, a value that is missing or out of range, or inputs that conflict.

QA gates are off by default in headless runs, unlike in the browser.

## Safety

Headless commands run on the host (or in a task container) without bubblewrap. Run untrusted work inside a container. Credentials are removed from command environments; `FG_EXEC_KEEP_ENV=NAME,…` passes named variables through. See [Security](https://github.com/anttttti/FreeGent/blob/main/SECURITY.md).
