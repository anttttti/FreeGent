# Privacy

FreeGent has no accounts and no database of its own for users. This page lists what stays on your device, what leaves it, where it goes, and how to turn each part off. The code behind every statement is in this repository.

## What stays in your browser

- **API keys** you type into Settings → Credentials. By default they are stored in `localStorage` as plain text; with the optional [key lock](models/key-safety.md#key-lock-with-a-passkey) the API keys, the Developer key, the local server's token and MCP server settings are encrypted with a passkey instead, and the lines below describe the default. The key fields show dots, but anyone using this browser profile can read the keys with the browser's developer tools, and anything that can run script in the page can read them. Agent code runs in a sandbox that cannot. Keep others out of your browser profile (a separate OS account or browser profile, and a locked screen), lock the keys with a passkey (Settings → Credentials → Key lock), or run FreeGent yourself and keep the keys in the credentials file, where the page never sees them. See [Keep your keys safe](models/key-safety.md) and [Security](https://github.com/anttttti/FreeGent/blob/main/SECURITY.md#known-limitations).
  - Provider and MCP error messages that echo a saved key back have it replaced with `[redacted]` before they are shown or logged. This covers the keys FreeGent knows about (the Credentials fields, the Developer key, MCP headers, keys saved on custom models, a password in the search-proxy URL) plus common key formats. It cannot cover a key it never saw or a saved value shorter than 8 characters (an MCP header value of 3 to 7 characters is covered when it contains a digit).
- **Code the agent runs.** It runs in a sandbox that cannot read your keys. Only at the Local level does a Content-Security-Policy also stop that code reaching the network; at Provider-only and Routed the sandbox has no such policy, so treat its output as able to reach the network ([Security](https://github.com/anttttti/FreeGent/blob/main/SECURITY.md#known-limitations) lists this).
- **Chats, project files, the task board and settings.** They live in the browser's storage (IndexedDB and `localStorage`) for the site you opened.
- **Downloaded runtimes.** Libraries, Pyodide and the WebAssembly packages are fetched once and cached.

Clearing the site's data in your browser removes all of it. If you run FreeGent on your own machine, keys in `~/.config/freegent/credentials` stay on the dev server and never reach the page.

## What leaves your device

| What | Where it goes | When |
|---|---|---|
| Prompts, chat history, tool results, and file contents the agent reads | The model provider you chose, with your key | Every model call. The provider's own privacy terms apply, and some free tiers allow the provider to use prompts to improve their products. Check the terms of each provider you use. |
| The same requests | Through FreeGent's Cloudflare Worker (`proxy.freegent.ai`) first | Only at the **Routed** level. The Worker forwards the request and stores nothing, except the guest-quota counter in the guest-quota row: a request count for the current UTC day per network, kept under a hash (no address in the name) and deleted an hour after its day ends. Cloudflare, which runs it, handles the traffic like any host. |
| Search queries and fetched URLs | Tavily, Brave, Wikipedia, GitHub or Stack Exchange; or the site being fetched | When the agent uses `web_search` or `fetch_url`. Never at the **Local** level. |
| Browser signals for a bot check (Cloudflare Turnstile) | Cloudflare (`challenges.cloudflare.com`) | Only at the **Routed** level, once a session, before the first page fetch through the Worker. Turnstile sets no tracking cookies and Cloudflare does not use the data for ads. |
| Model requests on the [guest quota](models/access.md#guest-access) | FreeGent's Worker, then Groq, Kilo, OpenRouter or TokenHarbor under FreeGent's account | Only at the **Routed** level (choosing **Use the guest quota** switches to it), for providers you have no key of your own for. The provider sees FreeGent's account, not yours; OpenRouter also gets a random ID per session, never your address. The Worker keeps a request count for the current UTC day per network (IPv4 address or IPv6 /64), kept under a hash (no address in the name) and deleted an hour after its day ends. |
| Requests to MCP servers you added | Those servers | When the agent uses their tools |
| Library and runtime downloads | jsDelivr and esm.sh (Pyodide, Acorn, 7-Zip and the sandbox's file tools: pdf-lib, SQL.js, mammoth, xlsx, JSZip, DuckDB, Tesseract and ffmpeg, each fetched when used and checked against a pinned hash), and `extensions.duckdb.org` (the DuckDB parquet and json extensions; the page's own libraries come from its own origin); `cdn.wasmer.io` and `uutils.org` (the larger WebAssembly command packages, fetched on first use and checked against pinned hashes; the small ones, such as `jq`, `bc` and `cowsay`, ship with the page) | When the page or a command first needs them |
| A page-view count | GoatCounter, a cookie-free counter | On by default at Provider-only and Routed. Off when your browser sends Do Not Track, at the Local level, or when you clear the checkbox in **Settings → Privacy**. |
| Your IP address | ipinfo.io. The city, region and ISP it returns are added to prompts, so the model provider also sees them. | Only at the Routed level, and only if the location lookup in **Settings → Privacy** is on (it is by default). |
| A chat log | FreeGent's Worker, kept for 14 days and read by the maintainer for debugging | Only when you press **Send log to developer**. Saved keys and any key-like values in the chat are removed first. Not available at Provider-only or Local. |

Two more things apply only to the maintainer's own sessions: a [Developer key](models/access.md#developer-key) enables uploads of console errors and finished Autopilot chats (with the browser, OS and device memory they came from), and project sync to a Cloudflare bucket. Ordinary visitors never send either.

## The three privacy levels

Change the level with the **Privacy** button in the sidebar or under **Settings → Privacy**. Until you choose, FreeGent uses Routed.

| Level | Model calls | Everything else |
|---|---|---|
| **Provider-only** | Straight from your browser to the provider | Your data stays between your browser and the provider; none of it reaches FreeGent. No Worker. No location lookup and no log uploads. The page-view counter is on. |
| **Routed** (default) | Through FreeGent's Worker | The page checks guest access on load. Location lookup, page-view counter and log sending are available. Page fetches through the Worker, and the first guest-quota model call, first pass a Cloudflare Turnstile check. |
| **Local** | Only to `localhost` and private-network addresses (Ollama, vLLM, LM Studio) | Your data stays with you: nothing leaves your network. Cloud providers, web search and `fetch_url` are refused. No page-view counter. Libraries and runtimes you have not yet cached still download. |

Details are in [Settings → Privacy](webui/settings.md#privacy) and [How requests reach providers](models/proxy.md).

## Running it yourself

Hosting your own copy or running the dev server, TUI or CLI keeps all of the above under your control. You choose the providers, there is no hosted Worker unless you set one up, and the page-view counter and location lookup can be removed. See [Local or self-hosted](local/index.md).

## Questions and reports

For a security problem, follow [SECURITY.md](https://github.com/anttttti/FreeGent/blob/main/SECURITY.md). For anything else about privacy, open an issue on the repository.
