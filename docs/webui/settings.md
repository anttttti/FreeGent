# Settings

Settings are stored in your browser. Tabs below follow the order in the app. The TUI and CLI read the same agent settings through profiles and flags; see [Local or self-hosted](../local/index.md).

The bottom of the Settings panel shows the version you are running, linked to its code on GitHub. A copy you run yourself shows `git describe` (for example `v1.0.77-3-gabc1234-dirty`).

## Credentials

The first tab, and the one Settings opens on. Everything here is a secret and never goes into a [profile](#profiles).

- **API Credentials**: one field per model provider, a paste box, **Paste from clipboard** and **Extract from file** (each key is matched to its provider by prefix), **Connect** for OpenRouter (approve a key at openrouter.ai instead of pasting one; see [Keep your keys safe](../models/key-safety.md#limit-what-a-leaked-key-can-do)), and the [Developer key](../models/access.md#developer-key) (only for whoever runs the Worker). See [Default providers](../models/providers.md). The HuggingFace key also enables FLUX / SDXL as a fallback for `generate_image`.
- **Key lock**: optionally encrypt the saved keys with a passkey (Touch ID, Windows Hello, phone or security key), which FreeGent then asks for when it opens. See [Keep your keys safe](../models/key-safety.md#key-lock-with-a-passkey).
- **Search and Tool Keys**: Tavily and Brave for `web_search` (without one, search is Wikipedia only: see [Web search](../models/providers.md#web-search)), and the optional GitHub (60 to 5,000 requests per hour) and Stack Exchange (300 to 10,000 per day) keys.

Keys for one MCP server or one custom model stay with that server or model, in the MCP and Models tabs.

## Profiles

A profile is a named snapshot of your model list, tools, skills and agent settings. **Save Current** creates one, you can load, export and import them as `.json`, and sharing one never shares API keys.

## Models

- **Model Selections**: the heading over the three lists below. **✦ Populate** asks a model to rank the available ones and keeps the top ten in Model Priority. **Defaults** restores the shipped priority list, resumes paused models, and sets Worker Model and Utility Model back to Default. See [Priority, fallbacks and retries](../models/rotation.md).
- **Guest access: Enabled / Disabled**, after Populate and Defaults, shows whether FreeGent's Worker has [guest access](../models/access.md#guest-access) switched on. FreeGent's operator sets it on the Worker; it is not a setting of yours. At the default Routed level, the page checks on every load without needing a Developer key. Until the answer arrives it shows Checking; if the lookup fails, or the privacy level prevents it, it shows Unknown. When the Worker confirms guest access is disabled and no credentials are saved, the page opens Credentials. Point at the status for what it means.
- **Model Priority**: the ordered list FreeGent tries.
- **Worker Model**: "Default" follows the priority rotation; "Priority model" always uses model #1.
- **Utility Model**: used for chat titles, prompt suggestions and other short side calls. "None" turns titles and suggestions off.
- The model dropdowns (Search to add models, Worker Model, Utility Model, and the image, audio and video models) list only models you can use now: with your own key, a Worker key from a Developer key or the guest quota, or no key needed. If a Worker or Utility Model you picked has lost its key, the next one with a key is used, and a note says which, until its key is back.
- **Sampling overrides**: temperature, top-p, top-k, min-p, presence and repetition penalty. All are empty by default, and an empty field is left out of the request, so each provider or server uses its own default. A value you set is sent to custom endpoints; Temperature is sent to every provider. [Profiles](#profiles) carry these values.
- **Model Catalog**: all known models, with **Check for updates**. Use ✕ to remove one.

## Privacy

Controls where FreeGent may send requests. Change it with **Settings → Privacy** or the **Privacy** button in the sidebar above Dark mode, which shows the current level and explains each option when you point at it. The level is saved in this browser only and is not part of [profiles](#profiles).

Until you choose, the level is **Routed**. Saved privacy choices are preserved. Saving a Developer key also switches to **Routed**, because the Worker's keys only work through the Worker; you can switch back afterwards.

| Level | What it does |
|---|---|
| **Routed** (Cloudflare Worker + endpoint) | On freegent.ai, model requests, web fetches and searches go through FreeGent's Cloudflare Worker, which forwards them and stores nothing. On a local server, providers that need one go through its own proxy, and the rest are called directly. |
| **Provider-only** (no FreeGent.ai or Cloudflare) | Your data stays between your browser and the model providers, and none of it reaches FreeGent. Your browser calls the providers directly. Neither the hosted Worker nor a custom Worker is used, and log uploads and location lookup are off. Providers that do not allow browser calls (NVIDIA, Kilo, Numes) are dropped from the rotation on a hosted page, and web fetches and Brave search only work for sites that send CORS headers. On a local server its own proxy is still used, because it runs on your machine and holds the keys from the credentials file. |
| **Local** (local network access only) | Your data stays with you: nothing leaves your network. Only `localhost` and private-network addresses are reachable, such as Ollama, vLLM or LM Studio and MCP servers on your network. Cloud providers, web search and `fetch_url` are refused, and code the agent runs (JavaScript, Python) and HTML previews cannot call other hosts. |

Switching takes effect at once and re-checks which models are usable. In Local, add a model under **Models → Add custom model**; from freegent.ai the model server must allow the page's origin (Ollama: `OLLAMA_ORIGINS=https://freegent.ai`).

Two limits apply at every level. The few runtimes and tools the page loads from jsdelivr and esm.sh (Pyodide, Acorn, 7-Zip, and the sandbox's file tools: pdf-lib, SQL.js, mammoth, xlsx, JSZip, DuckDB, Tesseract, ffmpeg) are fetched once and then cached by your browser. In Local, HTML previews can still load images, scripts and styles from the web; only their `fetch` and XHR calls are blocked.

Also on this tab:

- **CORS Proxy / CF Worker URL**: your own Worker, for FreeGent hosted on your own domain (Routed level only). See [Hosting your own site and Worker](../local/webui.md#hosting-your-own-site-and-worker).
- **Other requests**: location lookup through ipinfo.io (on by default; it sends your IP address to ipinfo.io) and the anonymous GoatCounter page-view counter (on by default, skipped when your browser sends Do Not Track; no cookies). The location lookup is off at Provider-only and Local; the counter is off at Local only.

## Agent

| Group | Options |
|---|---|
| **Context Management** | Tool result truncation for workers and the main agent, proactive compaction and its threshold. See [Context and compaction](../harness/context.md). |
| **Prompt Construction** | Script-generation steering, concise prompts, and a prompt template that is added at the top of the system prompt |
| **Agent loop** | Max steps per turn, rate-limit cooldown, rotate endpoints every N steps |
| **Workers** | Lean worker context, whether director workers fork the full context, worker output reduce, role model routing, max delegation depth, worker thinking budget, preserve thinking across turns (vLLM). See [Roles and sub-agents](../harness/roles.md). |
| **QA gates** | Lifecycle gates, acceptance review, test runner, regression guard, rework limit. See [Tasks](tasks.md). |
| **Checks** | Edit review for large file changes, tool-call intent validation, tool approval. See [Checks and approval](../harness/checks.md). |
| **Autonomous Agent Loop** | QA gates after each task, task ledger, message log review, consecutive failure limit |

## Skills, Tools, MCP and Roles

| Tab | What it controls |
|---|---|
| **Skills** | Switch built-in and custom skills and rules on or off, edit triggers, create one in a form, or **Import from file**. See [Skills and rules](../harness/skills.md). |
| **Tools** | Code execution first: JavaScript in the browser (always on), Python in the browser with Pyodide (with an auto-load option), the bash sandbox (**WASM**, **Local** or **None**); see [Code execution](../code-execution/index.md). Then the **Web Search** provider for `web_search`: **Auto** (Tavily, then Brave, then Wikipedia), Tavily, Brave, or Wikipedia only (their keys are under [Credentials](#credentials); the Worker URL override is under [Privacy](#privacy)). Below it, enable tools separately for [Chat and Cowork](chats/modes.md). |
| **MCP** | Connect Model Context Protocol servers and choose which of their tools the agent sees. See [MCP servers](../harness/mcp.md). |
| **Roles** | View and edit each role's system prompt and tool ceiling; uncheck a role to stop workers using it. **Reset** restores the built-in prompt. |

## Multimedia

- **Speech Input (STT)** and **Speech Output (TTS)**: models tried in order, the first one with a key is used. Language, browser voice, speed and pitch, and auto-speak.
- **Media Model Routing**: the models that read the images, audio and video of a message. "Auto" uses the first capable model in the priority list.

## Where your data lives

| Data | freegent.ai | Local server |
|---|---|---|
| Chats, settings, typed keys | your browser | your browser |
| Project files | your browser (IndexedDB), or a folder you connect | your browser, or a folder you connect |
| Keys in the credentials file | n/a | server only |
| Chat logs | not sent unless you choose to send one | same |

Everything stored in the browser is lost when you clear site data. Export projects from [Project](project/index.md) and profiles from the Profiles tab to keep a copy.

Besides your model provider, the page serves its libraries (marked, DOMPurify, highlight.js, KaTeX, Bootstrap, CodeMirror, the counter script) itself; only runtimes such as Pyodide, and a few tools, come from jsDelivr or esm.sh. The two optional requests under [Privacy](#privacy) are the only others, and [Provider-only and Local](#privacy) switch off everything that goes through FreeGent's Worker.
