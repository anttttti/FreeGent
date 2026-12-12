# Git in the WebUI: plan

Goal: commit, push, branch, merge and publish project files from the WebUI through the GitHub REST API (no git engine in the browser).
Identity: users on one Worker share `GITHUB_TOKEN` (Developer key unlocks it); a user's own `fg_github_token` wins and commits as that account.

1. **Worker (done).** `api.github.com` in the allowlist; shared token only for an unlocked request, for `GITHUB_ALLOWED_OWNERS` repos and the `GITHUB_PATHS` endpoints; PATCH/PUT/DELETE for that host only. `tests/worker-github.test.ts`.
2. **git-remote.ts (commit/push/branches done; own-token commits send no author, see `commitIdentity` in git-transport.ts).** `pushCommit` (blobs, tree over head tree, commit with author and Co-authored-by trailers, unforced ref update, `moved` result on 422), `createBranch`, `listBranches`, `deleteBranch`.
3. **Transport (done, `git-transport.ts`).** `GhCall` for the page: direct to api.github.com with the user's token, else through the Worker (shared token). ETag/conditional requests, rate-limit header surfaced.
4. **Project binding + status (done, `git-project.ts`).** Per project `{repo, branch, mode, lastSyncedCommit, per-file blob shas}`; local status/diff against the base; compare for ahead/behind.
5. **Pull / fast-forward / switch branch / stash (local) / discard (done, `git-sync.ts`).**
6. **Merge (done: `merge3.ts`, `git-merge.ts`).** `POST /merges`; on 409 a three-way merge (diff3) of base/ours/theirs, conflict regions, a two-parent commit via `POST /git/commits`.
7a. **UI (done: `git-controller.ts`, `git-ui.ts`, Git button in the project toolbar).** 7b (open): agent tools.  Header chip, Git panel (changes, diff, commit box, branches, history, conflicts), settings for display name and mode, agent tools `git_status`, `git_diff`, `git_commit_push`, `git_merge` behind approvals.
8. **Pages publish (done: Worker "Published sites" in worker.js, `git-pages.ts`, Publish view in the panel).** Enable Pages via API; wildcard subdomain route on the Worker (separate origin, no CSP so a site can run its own scripts, size cap, cookies stripped from responses; a site script can still set cookies for the shared registrable domain, so the sites suffix belongs on a separate domain from the app).

Safety: never force by default (only own `fg/<name>` branches, confirmed); record the previous head before every ref move for undo; the shared token never leaves the Worker.
