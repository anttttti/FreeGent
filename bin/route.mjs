// bin/route.mjs — which FreeGent program a `freegent …` command line runs. Pure, so it can be tested.
//   freegent                       the terminal UI (fg-tui.tsx)
//   freegent -p "request"          one agent run for pipelines (fg-run.ts), only the answer on stdout
//   some-output | freegent -p "…"  the piped text is added to the request
//   some-text | freegent           no terminal to draw a UI on: same as -p with the piped text as the request
// The older fg-run options (--workflow, --task, --task-file, --print-model) also select the command-line program. `--prompt` stays
// the terminal UI's "send this message at start"; the plain model call is `-p … --no-tools`.
const CLI_FLAGS = new Set(['-p', '--print', '--workflow', '--task', '--task-file', '--print-model']);

// Options whose next word is a value (a request, a task, a key): `-p "explain -h"` is a request about -h, not a call for help.
const VALUE_FLAGS = new Set(['-p', '--print', '--prompt', '--task', '--task-file', '--workflow', '--api-key', '--model', '--provider', '--api-url']);
const flagged = (args, ...names) => args.some((a, i) => names.includes(a) && !(i > 0 && VALUE_FLAGS.has(args[i - 1])));

export function route(args, { stdinTTY, stdoutTTY }) {
    if (flagged(args, '--help', '-h')) return { program: 'help', args };
    if (flagged(args, '--version', '-v')) return { program: 'version', args };
    if (args.some((a, i) => CLI_FLAGS.has(a) && !(i > 0 && VALUE_FLAGS.has(args[i - 1])))) return { program: 'cli', args };
    // The terminal UI needs a terminal on both sides; without one, the pipeline form is the only thing that can work.
    // The UI's `--prompt "message"` is then the request: as `-p --prompt …` the pipeline program refused it (an empty request, or two inputs
    // with text piped in; codex R312).
    if (!stdinTTY || !stdoutTTY) {
        const i = args.indexOf('--prompt');
        // `--prompt --model m` has no message: the next option must not become the request.
        if (i >= 0 && (i + 1 >= args.length || args[i + 1].startsWith('--'))) return { program: 'error', message: 'freegent: --prompt needs a message' };
        if (i >= 0) return { program: 'cli', args: ['-p', args[i + 1], ...args.slice(0, i), ...args.slice(i + 2)] };
        const eq = args.findIndex(a => a.startsWith('--prompt='));   // the same request written with an equals sign
        if (eq >= 0) return args[eq].length > 9 ? { program: 'cli', args: ['-p', args[eq].slice(9), ...args.slice(0, eq), ...args.slice(eq + 1)] } : { program: 'error', message: 'freegent: --prompt needs a message' };
        return { program: 'cli', args: ['-p', ...args] };
    }
    return { program: 'tui', args };
}

export const HELP = `freegent — the FreeGent agent in your terminal

  freegent                         interactive terminal UI
  freegent -p "request"            run the agent once and print only the answer (for scripts and pipes)
  git diff | freegent -p "review"  text piped in is added to the request
  freegent -p "request" --no-tools plain model call, no tools
  freegent -h | --help             this text          freegent -v | --version   the version

Both modes:
  --provider <id>        provider: google|openai|nvidia|groq|openrouter|moonmath|requesty|custom|… (default: found from your API keys, else openai)
  --model <id>           model ID                       --api-url <url>   base URL of an OpenAI-compatible server
  --api-key <key>        API key (visible in the process list: prefer the environment, ./.env or ~/.config/freegent/credentials)
  --workspace <dir>      project directory (default: the current directory)
  --thinking-level <l>   default | off | minimal | low | medium | high | xhigh | max. default sends no thinking setting (the model's own);
                         the others are mapped to each provider's own token budget or effort. In the terminal UI it is saved
                         with your settings, as /thinking is; with -p it is for that run (also FREEGENT_THINKING_LEVEL)

Terminal UI:
  --resume [id]          continue a session (no id: choose from a list)       --prompt "text"  send this message at start
  --role <name>          main role (built in, or a file in the workspace's roles/)
  --detect-local         a model server on this machine (vLLM, Ollama, LM Studio, llama.cpp) becomes the first model of this run
  --privacy <level>      routed | provider | local (Settings → Privacy; saved)   --developer-key <key>  Developer key of a Worker you run
  --yolo                 no tool asks first for this run (= --dangerously-skip-permissions); /approval <level> asks again
  --log-file <path>      log (default ~/.freegent/fg-tui.log)
  Options that take a value also come from FREEWORKER_<NAME> variables (FREEWORKER_MODEL, FREEWORKER_THINKING_LEVEL, …).
  In the UI: /thinking [level], /model, /role, /set <key> <value>, /approval, /settings, /help (Alt+H); docs/local/tui.md lists them all.

With -p:
  --llm <provider|model> provider and model in one          --timeout <ms>       abort after this long (default 30 min)
  --temperature <0-2>    sampling temperature               --max-rounds <n>     step limit of the turn, 1-500
  --context-window <n>   total token budget per request     --compaction-limit <n>  compact the history above this many tokens (k = thousands)
  --disable-tools <list> | --enable-tools <list>            tool names, comma-separated
  --fetch-allow <origins> | --write-allow <paths>           restrict fetch_url / the file-writing tools (a policy, not containment)
  --main-role <name>     role of the main agent             --mcp-config <file>  MCP servers for this run
  --retry-mode exponential|fixed  --retry-fixed-ms <ms>     --log <path> | --no-log   JSONL log of the model turns
  --print-model          print the model that would run and exit      Every option: npx tsx fg-run.ts --help

Keys are read from the environment, ./.env and ~/.config/freegent/credentials.`;
