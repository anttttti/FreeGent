# TUI (terminal UI)

An interactive terminal session on the same agent core as the WebUI: same tools, skills, roles and model rotation. It needs Node.js 22.22.2+ (or 24.15+, or 26+) and a clone of the repository.

```bash
freegent             # after `npm link` in the clone (see Local or self-hosted)
npm run tui          # the same, without npm link

# explicit provider and key
npm run tui -- --provider google --api-key AIza...
npm run tui -- --provider groq --model openai/gpt-oss-120b --api-key ...

# a local model
npm run tui -- --api-url http://localhost:8000/v1 --provider custom --model qwen3
```

## Keys and provider detection

The TUI loads `~/.config/freegent/credentials` and `.env` the same way the dev server does (shell variables win; see [API keys](index.md#api-keys)). With no `--provider` it picks the first of these variables that is set: `OPENAI_API_KEY`, `GEMINI_API_KEY`, `ANTHROPIC_API_KEY`, `GROQ_API_KEY`, `OPENROUTER_API_KEY`, `NVIDIA_API_KEY`, `NOUSPORTAL_API_KEY` / `NOUS_API_KEY`, `KILO_API_KEY`, `VERCEL_API_KEY`, `TOKENHARBOR_API_KEY`, `MOONMATH_API_KEY`, `REQUESTY_API_KEY`, `NUMES_API_KEY` / `NUMES_AI_KEY`, `VULTR_API_KEY` / `VULTR_INFERENCE_API_KEY` (`GOOGLE_API_KEY` also counts as Gemini). For any other provider or endpoint, pass `--provider`, `--api-key` and, for a custom server, `--api-url`.

## Local model detection

```bash
freegent --detect-local
```

asks the usual local addresses, all at once: vLLM on `localhost:8000`, Ollama on `11434`, LM Studio on `1234` and llama.cpp on `8080`. A port with no server refuses at once, and one that accepts but does not answer is given up after 1.5 seconds. The first server of that order that lists a model is used, and any other that answered is named in the notice at the start. With `--api-url`, only that address is asked.

The model becomes `custom|<id>` with the server's own address, API format and context window, and goes first in [Model Priority](#screen); the rest of the list stays as the fallback when the local server fails or is busy. A server with several models gives its first one that is not an embedding or reranking model, or the one `--model` names (a name the server does not list is reported). If nothing answers, a notice says so and the run starts as it would without the flag.

A custom or vLLM model of your list that points at the same server (its own address, or the global one it falls back to) is set aside for this run, so the list does not call one server as two models; it comes back at its place on exit. The model is the first one for this run only: it is taken out of the saved profile on exit, so a later start without the flag, or with the server stopped, does not begin with a model that is not there. What else you change in Model Priority during the run is kept. A model you added earlier in Settings, or one from the catalog, stays where it was.

`--api-key` goes only to an address that `--api-url` names. A server found by probing is sent no key, and the `OPENAI_API_KEY` of your environment is not sent to it with the requests either. For a server that needs a key, name it: `--detect-local --api-url http://host:8000/v1 --api-key ...`. The option is for the terminal UI; `freegent -p` does not take it.

## Flags

| Flag | Meaning |
|---|---|
| `--provider <id>` | Provider ID (default: detected, else `openai`) |
| `--model <id>` | Model ID. A model this adds to the list (a `custom` entry marked `headless`) is for this run only and is not saved with the profile; add it in Settings to keep it |
| `--api-key <key>` | API key |
| `--api-url <url>` | Base URL of an OpenAI-compatible server |
| `--detect-local` | Find the model server on this machine and make its model the first of this run (vLLM, Ollama, LM Studio, llama.cpp). See [Local model detection](#local-model-detection) |
| `--workspace <dir>` | Project directory (default: current directory) |
| `--role <name>` | Start with a main role (built in, or a file in the workspace's `roles/`). An unknown name is reported and the Director is used. Without it, a resumed session keeps the role it had |
| `--privacy <level>` | `routed`, `provider` or `local`: Settings → Privacy of the WebUI ([what each level does](../privacy.md)). It is saved with the profile, and `/set fg_privacy_level <level>` changes it later. See [Privacy and the Worker](#privacy-and-the-worker) |
| `--developer-key <key>` | The [Developer key](../models/access.md#developer-key) of a Worker you operate (`--developer_key` also works). It is not saved; the process list shows it, so prefer the `FREEWORKER_DEVELOPER_KEY` variable (also read from `.env` and the credentials file) |
| `--thinking-level <level>` | `default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh` or `max`: the toolbar's Thinking select of the WebUI. See [Thinking level](#thinking-level). It is saved with your settings, and `/thinking` changes it later |
| `--yolo`, `--dangerously-skip-permissions` | No tool asks first for this run (the [Tool approval](#tool-approval) level is not changed or saved); `/approval <level>` makes them ask again |
| `--prompt <text>` | Send this as the first message |
| `--resume [id]` | Resume the most recent session that has messages, or the one with this ID |
| `--log-file <path>` | Where to write the log (default `~/.freegent/fg-tui.log`, private to the user). Each start moves the previous log to `fg-tui.log.<time>` and keeps the last five; warnings and errors carry a `level`, crashes leave their stack, and a quiet heartbeat and a heap line (heap, RSS, session events, screen entries) are written once a minute, with a notice on screen at 70% of the heap limit |

`freegent --help` lists these options and those of `-p` (the [command-line form](cli.md)); `freegent --version` (`-v`) prints the version. An option that takes a value can also come from a `FREEWORKER_<NAME>` variable, for example `FREEWORKER_MODEL`, `FREEWORKER_THINKING_LEVEL` or `FREEWORKER_PRIVACY` (the flag wins; `FREEWORKER_RESUME` resumes the latest session). `--yolo` and `--detect-local` are flags only.

## Thinking level

The same setting as the WebUI's toolbar (**Thinking**), stored as `fg_thinking_level`:

| Level | What is sent |
|---|---|
| `default` | No thinking setting: the endpoint's own behaviour (the start state) |
| `off` | Thinking turned off where the endpoint allows it |
| `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | An effort level, mapped to each provider's own setting: `reasoning_effort` for Google, a token budget for NVIDIA and local servers (vLLM's `thinking_token_budget`, `enable_thinking` on other local servers), `reasoning_effort` for MoonMath (`low`, `high`, `max`) and Requesty (`low` to `max`; `minimal` is sent as `low`) |

Google's effort levels stop at `high` (24K thinking tokens), so `xhigh` and `max` send what `high` sends there; `off` is `none` on Gemini 2.5 models and nothing on Gemini 3 and 4, which cannot be turned off. Vultr gets `reasoning.enabled: false` for `off` and nothing for the other levels, and other hosted providers get no thinking setting, whatever the level; see [Thinking level](../models/rotation.md#thinking-level) for the budget of each step and the Worker thinking budget.

Set it at the start with `--thinking-level high`, in the UI with `/thinking high` (alone it shows the current level), or in the Settings panel (`/set fg_thinking_level high`). The status bar shows `think <level>` while it is not `default`. Workers have their own budget: `/set fg_worker_thinking_budget <tokens>` (`-1` follows the main level, `0` is off).

## Privacy and the Worker

By default the TUI calls the providers directly, as the CLI does: a terminal has no CORS limit, so it needs no proxy. With `--privacy routed` and a Developer key, model calls, web search and `fetch_url` go through FreeGent's Worker instead, as in the WebUI, and the Worker's own provider keys count as available models. The Worker answers a terminal only with the Developer key, so Routed without one is ignored (started with the flag, a notice says so). `provider` and `local` apply the same rules as in the WebUI: `local` refuses cloud providers, search and fetches, and keeps to models on your own network.

## Tool approval

The TUI asks before a tool the **Tool approval** setting covers (`/approval`, or Settings → Agent). The levels are the WebUI's: `off` asks nothing, `high` asks before host commands, `delete_file` and code runs, and `all` asks before every write, host command and browser action. `default` follows the sandbox (`high` when code runs on your computer unisolated, `off` otherwise). The question shows what the call will do, above the input line: **y** allows it once, **s** allows that tool for the rest of the session, **n**, **Esc** or **Ctrl+C** denies it (the model is told the call was denied). Several calls at once are asked one after the other, and Stop answers the open one with a denial. `--yolo` (or `--dangerously-skip-permissions`, the name other coding agents use) skips every question for one run. The command-line form (`freegent -p`, `fg-run`) has nobody to ask and allows everything; it accepts both flags so scripts written for other agents still run.

## Screen

The status bar shows the model, whether the agent is running, context usage (`ctx 4.2K/128K`, yellow at 70%, red at 90%) and, when it is not `default`, the [thinking level](#thinking-level) (`think high`). The event log fills the middle, and messages you send while the agent is busy appear in a queue above the input. Panels (12 rows) open below the log and close with `Esc` or the key that opened them. In the model and role panels, `↑`/`↓` move the marker and `Enter` (with an empty input line) uses the highlighted entry and closes the panel. In the Project and Settings panels `↑`/`↓` scroll.

Open **Model Priority** with `/model`, `Alt+M`, or the button in Settings. In Settings, press `m` when the message input is empty. Press a button’s underlined first letter to activate it. **Add** (`a`) opens search. **Pause** (`p`), **Unpause** (`u`), **Remove** (`r`), **Top** (`t`), and **Bottom** (`b`) act on the highlighted model. `Space` marks several rows to move together. **Default** (`d`) asks for confirmation before restoring the built-in ranking, clearing pauses, and resetting Worker Model and Utility Model. Press `r` to restore or `c` to cancel.

## Key bindings

| Key | Action |
|---|---|
| `Enter` | Send message |
| `Esc` | Close the open panel |
| `↑` / `↓` | Recall earlier messages in the message box (↓ goes later), also those typed in earlier sessions in this folder, slash commands included (as typed: `/loop 5x …`). They are kept in `~/.freegent/input-history/`, one owner-only file per folder, the newest 500 lines; delete the file to forget them. In a list, move |
| `PgUp` / `PgDn` | Scroll the event log by a page (the mouse wheel scrolls it too) |
| `Ctrl+C` | Break after the current step while running; exit when idle |
| `Alt+X` | Stop immediately |
| `Alt+B` | Soft break (stop after the current step) |
| `Alt+U` | Retry the last turn: the last message is sent again in place of the last answer |
| `Alt+N` | New session; `↑` in the message input still recalls what you typed before |
| `Alt+M` | Model Priority |
| `Alt+R` | Role panel |
| `Alt+A` | Agent panel |
| `Alt+P` | Project files |
| `Alt+T` | Tasks |
| `Alt+S` | Settings |
| `Alt+H` | Help |
| `Ctrl+A` / `Ctrl+E` | Move to the start / end of the input line (also `Home` / `End`) |
| `Ctrl+U` | Cut from the cursor back to the start of the line into the clip |
| `Ctrl+K` | Cut from the cursor to the end of the line into the clip; cuts in a row add to the same clip |
| `Ctrl+Y` | Paste the clip at the cursor |
| `Ctrl+X` then `Ctrl+S` | Steer now: send the first waiting message (or, with none waiting, the text in the input line) into the running work |

## Slash commands

| Command | Effect |
|---|---|
| `/clear` | New session; `↑` in the message input still recalls what you typed before. Refused while a reply is running |
| `/quit`, `/exit` | Leave the TUI (a running reply is stopped first) |
| `/stop`, `/break`, `/retry` | Same as `Alt+X`, `Alt+B`, `Alt+U` |
| `/compact` | Compact the history now. Refused while a reply is running: wait for it or stop it first |
| `/rewind` | Go back before your last message: the conversation, the workspace's files (as far as a snapshot reaches: large files and `.git`, `node_modules` and build folders are left as they are) and the screen. Repeat to go back further; the last ten messages are kept |
| `/rerun` | Send your last message again from the state it was sent in (the conversation and the workspace's files go back first, as in `/rewind`); the [Rewind] and [Rerun] buttons of a turn and a step's [Rerun] do the same from that point |
| `/goal <text>` | Keep working on a standing goal, turn after turn, until it is met (a verification turn follows the last one; a blocking question or the turn cap ends it). `/goal` alone shows it; `/goal resume`, `stop` and `clear` continue it after a restart, stop it after the current turn, or forget it. The goal is the file `.freegent/goal.md` in the workspace |
| `/loop [5x] [30m] [until 17:30] <prompt>` | Send the prompt again after every turn, until you stop it (`/stop`, Ctrl+C or `/loop` alone). The first words set limits: a run count (`5x`, `5 times`), a duration (`90s`, `30m`, `2h`, `1h30m`) or a time of day (`until 17:30`, `until 5pm`); with several, the first one reached ends it, and a run in progress is never cut off. Each run is queued as the next message, so what you type meanwhile runs first. A run that ends with an error, or waiting for you, ends the loop |
| `/export` | Save the chat as a Markdown file in the workspace |
| `/resume [N]` | List this folder's previous sessions (named from their first message, with message count), or restore one. Sessions that were never used are not listed. Restoring is refused while a reply is running: wait for it or stop it first |
| `/model [provider\|model]` | Open Model Priority, or move a model to the top |
| `/role [name]` | Open the role panel, or switch role |
| `/set <key> [value]` | Set a setting by its key, shown next to each value in `/settings` (`/set` alone opens the panel; without a value the setting returns to its default). Other keys the WebUI stores also work, e.g. `fg_worker_thinking_budget` |
| `/thinking [level]` | Show or set the [thinking level](#thinking-level): `default`, `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `/approval [off\|high\|all\|default]` | Show or set when a tool asks first (see [Tool approval](#tool-approval)) |
| `/project`, `/tasks`, `/agent`, `/settings`, `/help` | Open that panel |
| `/skills` | List the skills you can run with `/<name>`, with their descriptions |
| `/<skill> [text]` | Run a skill: its guidance is added to that turn |
| `/queue N`, `/steer N`, `/cancel N` | Change the Nth queued message: wait its turn, interrupt the current turn, or remove it |
| `/steer <text>` | Steer the running turn with this text now (a message that starts with a number is text; a queued message is chosen only by a number alone) |

Code execution in the TUI runs on your machine, in the project directory; see [Code execution](../code-execution/local.md#headless-runs) and [Security](https://github.com/anttttti/FreeGent/blob/main/SECURITY.md).
