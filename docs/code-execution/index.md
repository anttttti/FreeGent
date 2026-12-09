# Code execution

The agent runs code through the `execute_code` tool. Where that code runs depends on the language and on the code execution settings at the top of **Settings → Tools**.

| Language | Where it runs | Needs |
|---|---|---|
| JavaScript | A sandboxed frame in the browser, inside a Worker (a tight loop cannot freeze the page; Stop and a 60 s timeout end it); a headless run (`fg-run`, `freegent -p`) runs it as a `node` process under the limit of every command there: 120 s, or the call's `timeout_s` up to 900 s | nothing, always on; `tool()` loads [processing programs](browser.md#processing-programs) on demand |
| Python | Pyodide (Python in WebAssembly) in the browser. Pure-Python packages install with `micropip`. | loads on first use or at startup |
| Bash | **WASM** (default): a bash-compatible shell in the browser. 256 of the most common bash commands, builtins and keywords are implemented there: `grep`, `sed`, `awk`, `find`, `sort`, `tr` and similar. **Local**: real bash on your machine through the dev server. **None**: bash disabled. | The WebAssembly packages (29, such as `jq` and `lua`) download on first use and are cached in IndexedDB; `ffmpeg`, `ffprobe`, `duckdb` and `tesseract` load on first use too |

With the **Local** provider, Python also runs on your machine (unless Pyodide is loaded) with full coreutils, `npm` and `pip`. JavaScript still runs in the browser sandbox.

The WASM bash builds on [Shiro](https://github.com/williamsharkey/shiro), William Sharkey's bash-compatible shell for the browser. FreeGent has extended it so that command arguments, options and outputs match real bash byte for byte. Each of the 256 commands, builtins and keywords is run in the browser and in native bash on a corpus of over a thousand test cases (1,430 in the latest sweep). It compares stdout, stderr, exit status and the files a command changes, and the latest sweep found no mismatches. Cases where the native reference itself is unstable, and a few that only work in the browser, are tracked separately and not counted as matches. The per-command implementation matrix is in [`docs/shiro`](https://github.com/anttttti/FreeGent/tree/main/docs/shiro).

In every case the workspace is mirrored: project files appear at their normal paths (`/workspace` for bash), and files the code writes sync back to the project, including files it deletes or renames. Very large files are not copied into a JavaScript or Python run (about 10 MB in the browser, 1 MB for Local), so the code cannot see them. A JavaScript run also gets about 24 MB of the project, the attached folder's files included: files its code names by path, or by a file name that belongs to one file, are always sent; a file name shared by several files is only a priority. Then come the smallest files, until the limit is spent. A file left out still shows in `readdirSync` and `statSync`, and reading it fails with an `EIO` error that says so. The browser's bash reads the project directly and has no such limit. A run that writes a file it could not see is refused for that file, with a message, instead of replacing the original with its own output; use `append_file` or `replace_in_file` for those.

| Page | Covers |
|---|---|
| [Browser sandboxes](browser.md) | JavaScript, Python and WASM bash, their limits and network access |
| [Local execution](local.md) | Real bash on your machine (optionally isolated), git, headless runs |
