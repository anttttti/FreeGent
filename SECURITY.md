# Security Policy

## Components and what each one trusts

FreeGent has four parts, and they have different exposure:

- **The browser app** keeps chat history and settings in `localStorage` / IndexedDB on your
  device. API keys you type into Settings are stored in `localStorage` in plain text unless the
  optional passkey key lock is on (Settings → Credentials; `key-vault.ts`), so any script running
  in the page can read them (see *Known limitations*).
- **The dev server** (`npm run dev`, `vite.config.ts` + `dev-api.ts`) runs on your machine and
  serves the app plus an API: `/api/execute` (runs bash/python on your machine, as you),
  `/api/git`, and `/api/proxy` (fetches URLs for the page, to get around CORS).
  - Every `/api/*` request needs a per-install token (`~/.config/freegent/server-token`). On a
    localhost-bound server without bubblewrap the token is embedded in the page. Under bubblewrap
    (`/api/execute` shares the loopback network, so its code could fetch the page and read the token)
    it is not: the server prints a `#fg_token=…` URL, as for LAN, unless `FG_EMBED_TOKEN=1`. On a LAN-bound server
    (`npm run dev:lan`) it isn't: the server prints URLs that carry it (`#fg_token=…`), and each
    device keeps it after opening one. The token guards the API, not the page's static files: the
    server refuses the files this checkout keeps out of git (`notes/`, `results/`, `.claude/`, …),
    but it serves the rest of the checkout, so keep nothing private there when using `dev:lan`.
  - **Keys in `~/.config/freegent/credentials` (or `.env`) never reach the browser.** The page
    gets placeholders; `/api/proxy` substitutes the real key only for HTTPS requests to that
    provider's one API host (`KEY_HOSTS` in `dev-api.ts`, exact match). No endpoint returns key
    values.
  - `/api/proxy` never reaches the dev server itself or a link-local address (cloud metadata),
    on any redirect hop. Its GET form — used for URLs the agent picks (`fetch_url`, previews) —
    reaches public addresses only; the check runs when the connection is made, so DNS rebinding
    doesn't get around it. Its POST form carries your configured LLM endpoints and fixed provider
    hosts, so it can reach local and LAN model servers. The server refuses to start if its port
    is taken, so the port it checks is the port it uses. Request bodies are capped.
  - Commands run through `/api/execute` get an environment without credentials
    (`secret-env.ts`). On Linux with bubblewrap they also run isolated: only system directories
    (read-only), the command's own temp directory, and the toolchains on your `PATH` are visible —
    not your home directory, so not the credentials file, SSH keys or other projects
    (`FG_EXEC_ISOLATION`, `FG_EXEC_BIND`; the server logs which mode it uses). Without bubblewrap
    (macOS, Windows, or user namespaces disabled) commands run as you and can read your files, and
    tool approval defaults to asking before each command.
  - `/api/git` works on this project's repository only. It refuses options that make git run
    other programs, write outside it or read outside it (`-c`, `-C`, `--git-dir`, `--no-index`,
    `clone --config/--template`, `--upload-pack`, `grep -O`, `rebase --exec`, …), and with
    bubblewrap it runs isolated like `/api/execute`, seeing only the repository. The agent's file
    tools can't write inside `.git` (hooks, repo config). Remote operations that need your SSH keys
    or credential helper don't work from the agent — push from your own shell.
- **The CF Worker** (`cf-worker/`) is the CORS proxy for freegent.ai. The page contacts it only
  at the Routed privacy level, which is the default for browsers without a saved privacy choice.
  Startup checks `/keys` there for guest availability without requiring a Developer key. Saved
  Provider-only and Local choices still prevent hosted Worker requests. It forwards model calls only
  to a fixed list of provider hosts and stores nothing, except a chat log a user chooses to send
  (kept 14 days) and, with the guest quota on, a per-network request count for the current UTC day (a Durable Object keyed by the visitor's IPv4 address or IPv6 /64, with no expiry). Optional provider keys stored as Worker secrets (Worker keys) never leave the
  Worker; all of them are injected only into requests that carry the Developer key (`X-FG-Dev-Key`): the comparison is constant-time and every
  attempt spends from a per-IP rate limit (`FG_RATE_LIMITER` in `wrangler.toml`), so the key cannot
  be guessed online. Other clients never receive a key. While the `FG_GUEST_QUOTA` secret is `1`,
  keyless calls to Groq, Kilo, OpenRouter and TokenHarbor from clients with a Turnstile session run on
  those providers' Worker keys (the guest quota), within the per-IP rate limit and a daily cap per
  client network counted in a Durable Object; OpenRouter calls carry a
  per-session `user` ID so a policy block isolates one guest. An `Origin` check keeps other
  websites out, but any non-browser client can send any `Origin`. The `?url=` fetch path therefore
  also needs a session token from a Cloudflare Turnstile check (`POST /session`): an HMAC over the
  expiry and the client's network (IPv4 address or IPv6 /64), valid for four hours, signed with the
  `FG_SESSION_KEY` secret. A Worker without the Turnstile secrets refuses that path unless
  `FG_OPEN_RELAY=1` says it is private. The same per-IP rate limit bounds it as well.
- **The headless runner** (`fg-run.ts`, benchmarks) runs agent commands on the host or in a task
  container. Credentials are removed from command environments; `FG_EXEC_KEEP_ENV=NAME,…` passes
  named variables through when a task needs one.

## Sandboxes

- **Agent code in the browser** — `execute_code` in JavaScript or Python, and the in-browser bash
  shell including its `node`, `js-eval` and `python` commands — runs in the exec sandbox: a hidden
  `<iframe sandbox="allow-scripts">` (`exec-sandbox-host.ts`, `exec-sandbox/`), with Pyodide in a
  worker started from it. Its origin is opaque: it can't read the app's storage (typed API keys,
  chats), DOM or dev-server token, and the dev server refuses its requests. It reaches the
  workspace only through four file operations the page performs for it. Its `fetch` (curl, wget, pip, npm included) is checked by the page before a request
  leaves, direct or proxied: a value read from a credential file in the URL, headers or body is refused unless the request names that file. This is a guard against
  accidental leaks, not containment: code that uses `XMLHttpRequest`, an image URL or `sendBeacon` is not checked; at Privacy Local the frame's CSP blocks them.
- HTML previews, rendered SVG and the code runner use `<iframe sandbox="allow-scripts">` without
  `allow-same-origin` too. Previews can fetch cross-origin URLs through the page's relay, which
  refuses private addresses and the dev server itself.
- If you find a way out of these sandboxes, please report it.
- The UI libraries are served from the app's own origin. The few scripts still loaded from a CDN use pinned versions, with Subresource Integrity hashes where the loader sets them. Pyodide is the larger case, and every path that runs it is checked: the sandbox worker (where `execute_code` Python runs), the shell's `python` command and the Python runner page each get Pyodide's core files (`pyodide.js` or `pyodide.mjs`, `pyodide.asm.js`, `pyodide.asm.wasm`, `python_stdlib.zip`, `pyodide-lock.json`) only after they matched the sha256 in `pyodide/pyodide-version.ts` (`pyodide/pyodide-pinned.ts`; the runner page's sandboxed frame has the page fetch and check them and hands over the bytes). Packages are checked by Pyodide against the lock file's hashes.

## Known limitations

- The secret-egress guard (`secret-egress.ts`) remembers values read from credential files and refuses to send them out through
  `fetch_url`, the search tools, `browser_*` and `mcp__*`. Browser `execute_code` and shell requests are checked too (the page vets each `fetch` of the sandbox, and a credential file the code reads is remembered before it can post); a native `execute_code`
  script's own request (headless) and a browser request that is no `fetch` (`XMLHttpRequest`, an image URL, `sendBeacon`) are not. Values that reached the context another way (workspace search hits, `grep -r`) are not remembered. A lower-case word of up to 12 letters under a key that only names a purpose
  (`AUTH=`, `SESSION=`, `PRIVATE=`) is read as a setting, not a secret. It is request policy, not containment.
- **The hosted Worker is shared by design in four places** (examination ZE, 2026-12): project sync stores every Developer-key holder's projects in one namespace, so any holder can list, read and overwrite the others' (keep the key private; a per-key partition would orphan existing sync data); the guest quota is counted per network (the IPv4 address or the /64 of an IPv6 one), so users behind one NAT share a day's allowance; `/log` takes rate-limited uploads without authentication and `/errlog` takes them with a Developer key, with no read route, and both expire after 14 days; the rate limiter is off when the Worker is deployed without its binding (a fork on an old `wrangler.toml`).
- **`nginx.conf`** (the vLLM proxy example) answers private networks only; the dev server's remote-client gate (`FG_HTTP=1`) relies on whatever sits in front of it, so expose it only behind a proxy you control.
- API keys typed into Settings live in `localStorage` in plain text. Agent code can't reach them
  (it runs in the exec sandbox), but a script injected into the page itself could, and so can
  anyone using the browser profile (developer tools; the masked fields only stop someone reading
  over your shoulder). The optional key lock (`key-vault.ts`) encrypts them at rest with AES-GCM
  under a key derived (HKDF-SHA-256) from a passkey's WebAuthn PRF output, which the authenticator
  gives only after user verification; nothing on disk can open it. It protects them while the page
  is closed or locked, not in an unlocked page (injected script or developer tools), and keys saved
  on individual custom models are not encrypted. (A typed passphrase was tried first and dropped:
  asking for it on every page load was impractical.) Saved keys are redacted from provider/MCP
  errors and logs (`stored-credentials.ts`, `secrets.ts`).
  Keys in the credentials file never reach the page.
- The app page's Content-Security-Policy disables plugin content and `<base>`, and its `script-src`
  has no `'unsafe-inline'` (its own inline scripts are allowed by hash). It still allows
  `'unsafe-eval'` and `blob:`, and connections are not allowlisted. Previews, `check_page` and the
  code sandbox load through `fg-frame.html` (`check_page` in its isolated window: through
  `fg-check-window.html`) in frames with an opaque origin and do not inherit the app page's
  policy: the pages the agent builds run inline scripts and load libraries from any CDN.
- Without bubblewrap, `/api/execute` is not isolated (see above).
- The headless runner (benchmarks) runs commands on the host or in a task container without
  bubblewrap; isolate it with the container it runs in.
- The dev server is meant for your machine and networks you control. Don't expose it to the
  internet; the token is a shared secret, not user accounts.

## Reporting a vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Open a **private** GitHub Security Advisory on the repository, or send a private email to the maintainer (see the GitHub profile for contact details).

Include:
- A description of the issue and its potential impact
- Steps to reproduce (or a proof of concept)
- The version or commit hash you tested against

You will receive a response within 7 days. We will coordinate a fix and disclosure timeline
with you before publishing anything publicly.
