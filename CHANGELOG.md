# Changelog

The sections below are the release notes, written by hand. Every deployment is also a git tag (`vMAJOR.MINOR.N`); `node scripts/deploy-log.mjs` lists what each one changed, from the commit subjects (`--last N`, `--since vX.Y.N`, `--all`).

## v1.0.1

### Added

- **`/loop` in the web app, the terminal UI and `freegent -p`.** `/loop <prompt>` sends the prompt again after every turn, as the next queued message (what you type meanwhile runs first). The first words set limits: `5x` or `5 times`, a duration (`30m`, `2h`), `until 17:30` or `until 5pm`; the first one reached ends it. Stop, `/stop` or an empty `/loop` ends it, and so does a run that errors or waits for you.
- **Programs in the browser sandbox.** `ffmpeg`, `ffprobe`, `duckdb` and `tesseract` run in bash, and `await tool("pdf-lib" | "mammoth" | "xlsx" | "jszip" | "sql.js" | "duckdb" | "tesseract" | "ffmpeg")` loads the same programs in JavaScript. Each is fetched from a pinned CDN version and checked against its SHA-256 before it runs (DuckDB's Parquet and JSON extensions are pinned too). At the Local privacy level only those directories are reachable. A Python import installs under its distribution name, and a package with no Pyodide build says what to use instead.
- **Multimedia settings.** The Voice tab is now Multimedia and holds Media Model Routing (image, audio and video input). API speech plays, with a default voice per model, and the speech model lists are checked against the providers. New keyword-triggered instructions cover images, audio and video.
- **Task board from chat.** A chat asked to create tasks writes the Tasks board files, through a keyword-triggered kanban-board skill.
- **A `/review` skill** that reviews uncommitted or staged changes, a commit, a range or a branch, read-only.
- **The guest quota offer** appears from the first send, once any main model is available.
- **`freegent --detect-local`** finds a vLLM, Ollama, LM Studio or llama.cpp server on this machine and starts the terminal UI with its model first, with the server's own context window, for that run only.
- **All the common thinking levels.** The WebUI toolbar and the terminal UI offer Default, Off, Minimal, Low, Medium, High, XHigh and Max. The TUI has `--thinking-level`, `/thinking`, a Thinking row in Settings and a `think <level>` status chip; `freegent --help` lists every terminal and `-p` option, and the TUI docs cover `/goal`, `/rerun`, `FREEWORKER_*` variables and scrolling.
- Model list update of 2026-11-27.

### Fixed

- About 35 fixes from code reviews and explorations, including: `git blame`/`annotate` refuse options that read arbitrary files, the dev server refuses a substituted server key that would move a request to another host and no longer sends back a `.git` directory made by a run, and a local model endpoint is called directly from a hosted page in Routed mode instead of through the Worker.

### Documentation

- The README opens with a demo video.
- The privacy pages say "your data stays with you" only where it holds: at the Provider-only and Local levels.

## v1.0

The first stable release. FreeGent is an agentic AI platform for chat and cowork that runs on free model tiers and local models, in the browser or in your terminal, with no install and no account on [freegent.ai](https://freegent.ai).

### What it is

- **Three interfaces, one agent.** The WebUI (chat, project files, task board, settings), an interactive terminal UI (`freegent`) and a headless CLI (`git diff | freegent -p "review this"`) all run the same agent harness.
- **Free tiers and local models.** Use the free tiers of Gemini, Groq, OpenRouter, NVIDIA, Kilo, Nous and others, or your own OpenAI-compatible endpoint (Ollama, vLLM, LM Studio, llama.cpp). When a model hits its rate limit or quota mid-task, the next one in the rotation takes over and the work carries on.
- **Built for small and large models alike.** Compacted history, repaired tool calls and output checks keep weaker models on track.
- **Autonomous cowork.** Autopilot drives a project from idea to completion on an integrated Kanban task board, with every step visible as a card and a Rerun button.
- **Runs in your browser.** Project files and code execution (JavaScript, Python and bash) run inside the page, in sandboxes the page's own storage cannot be reached from.
- **Extensible.** Skills, rules, roles and sub-agents, and MCP servers.

### Code execution

- JavaScript runs in a sandboxed frame inside a Worker, Python in Pyodide, and bash in WebAssembly in the browser, or as real bash on your machine through the local dev server.
- The in-browser bash is built on [Shiro](https://github.com/williamsharkey/shiro). FreeGent extended it so that 248 commands, builtins and keywords match real bash byte for byte on a corpus of over a thousand test cases (1,430 in the latest sweep, with no bash mismatches). See [Code execution](docs/code-execution/index.md).

### Privacy and security

- Keys, chats and files stay in your browser. The default privacy level, **Routed**, goes through a small Cloudflare Worker that forwards to a fixed list of providers and stores nothing. **Provider-only** sends requests straight from your browser to the model provider and uses no FreeGent server. **Local** reaches only your own network. See [Privacy](docs/privacy.md).
- Agent code in the browser runs in an opaque-origin sandbox. On the local dev server every API call needs a per-install token, credentials never reach the page, and commands run isolated (bubblewrap on Linux) with a credential-free environment. See [SECURITY.md](SECURITY.md).
- Third-party software and licenses are listed in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).

### Known limits

- API keys typed into Settings are stored in the browser's `localStorage` in plain text.
- JavaScript and Python runs in the browser do not see workspace files larger than about 10 MB (the Local provider: 1 MB). A JavaScript run also gets only about 24 MB of the project in all: the files its code names first, then the smallest; the ones left out are listed and fail with `EIO` when read. The in-browser bash has no such limit.
- Without bubblewrap (macOS, Windows), local bash runs as you; tool approval then defaults to asking before each command.
- NVIDIA, Kilo and Brave search do not allow browser calls, so they need the Routed level on a hosted page.
- Free tiers have their own rate limits; the rotation works around them but cannot remove them.

### Documentation

- New [Privacy](docs/privacy.md) page and [third-party notices](THIRD-PARTY-NOTICES.md).
- The Code execution page credits Shiro and describes the bash parity testing.
- Links between documentation pages work on GitHub as well as on freegent.ai.
