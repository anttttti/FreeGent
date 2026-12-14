# Contributing

FreeGent is a TypeScript project (ES modules, no framework) that runs unbundled under Vite in development. Start with [AGENTS.md](https://github.com/anttttti/FreeGent/blob/main/AGENTS.md): it describes the module model, the rules that matter (for example, no raw `fetch` to model APIs, and how to register a new module) and the architecture of the agent loop.

## Set up

```bash
git clone https://github.com/anttttti/FreeGent
cd FreeGent
npm install
npm run dev            # http://localhost:5000
```

## Checks

| Command | What it checks |
|---|---|
| `npm run typecheck` | `tsc` for the app and the Node entry points |
| `npm test` (or `npx vitest run`) | Unit and integration tests in `tests/` |
| `npm run build` | The production bundle (`dist/`) |
| `npm run docs:build` | The documentation site; VitePress fails the build on a dead link |
| `npm run probe:headless` | That the headless runner loads every module and bridge. Run it after changing bridges or load order. |
| `node scripts/nudge-index.mjs --check` | That `docs/harness/nudges.md` lists every harness nudge and completion gate by name (`--update` regenerates it; a new name also needs a line in `WHEN` in the script) |
| `npx tsx scripts/shiro-inventory.mjs --check` | That `docs/shiro/command-matrix.json` matches the sources (`--update-note` regenerates it; it hashes `headless-runner.ts`, so run it after editing that file or adding a root module) |
| `node scripts/gen-role-docs.mjs --check` | That `docs/prompts/*-role.txt` match the roles in `workers.ts` (running the script without `--check` regenerates them; run it after changing a role) |

End-to-end smoke tasks, simulations, browser-level checks and benchmarks are kept in a separate repository. A defect found by hand gets a unit test.

Structure questions about the code (the longest functions, exports nothing else mentions, import cycles) are answered from the syntax tree by the bench repository's `node bench/scripts/code-index.mjs functions|exports --unused|cycles` (`--root-only` for the files directly in the repository root).

Pull requests run typecheck, tests, build, the docs build and the headless probe (`.github/workflows/check.yml`).

## Deploying (maintainers)

Do not run `git push` directly. Use `./deploy.sh`, which runs the safety, bug and leak checks first and requires a clean working tree. It is a wrapper for `bench/deploy.sh`, from the maintainers' bench repository: a checkout without `bench/` cannot deploy (it says so and stops).

```bash
./deploy.sh --check-only     # checks and build, no deploy
./deploy.sh --git-only       # push to GitHub (Pages deploys from main)
./deploy.sh --worker-only    # deploy the Cloudflare Worker
./deploy.sh                  # git, and the Worker if cf-worker/ changed since its last deploy
./deploy.sh --all            # both
```

The Cloudflare token is read from `CLOUDFLARE_API_TOKEN` or `~/.config/freegent/credentials`, never from the repository.

## Security issues

Do not open a public issue. See [SECURITY.md](https://github.com/anttttti/FreeGent/blob/main/SECURITY.md).
