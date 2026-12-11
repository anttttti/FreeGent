# System Prompts

These files are snapshots of the runtime prompts used by FreeGent's agent system. The three role files (`director-role.txt`, `researcher-role.txt`,
`coder-role.txt`) are **generated** from `workers.ts`: `node scripts/gen-role-docs.mjs` regenerates them and `--check` fails when one is stale. The other three have **no generator**:
they are kept by hand and can fall behind the code (`system-prompt.txt` has, and describes roles and tool sets that `system-prompt.ts` does not have).

The actual prompts are built dynamically at runtime by `system-prompt.ts` and `workers.ts`
using `body_fn()` closures that inspect enabled tools, the active environment (browser /
headless / Docker), and active skills. These `.txt` files are reference snapshots only —
editing them has no effect.

| File | Snapshot of |
|------|-------------|
| `system-prompt.txt` | Main agent system prompt (no active role) |
| `director-role.txt` | Director role body (main agent role) |
| `researcher-role.txt` | Researcher worker role body |
| `coder-role.txt` | Coder worker role body |
| `step-validation-prompts.txt` | Step validation judge prompts |
| `nudges-and-completion-gate.txt` | Completion detection and nudge prompts |
