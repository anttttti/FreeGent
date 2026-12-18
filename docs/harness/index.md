# Harness

The harness is everything around the model that makes a free or small model usable as an agent. It is shared by the WebUI, TUI and CLI.

| Page | Covers |
|---|---|
| [Tools](tools.md) | What the agent can call, and the defaults |
| [Roles and sub-agents](roles.md) | Director, Coder, Researcher and parallel workers |
| [Skills and rules](skills.md) | Instructions added to the prompt when their trigger matches |
| [MCP servers](mcp.md) | External tools through the Model Context Protocol |
| [Context and compaction](context.md) | How history is kept within the window |
| [Checks, approval and safety](checks.md) | Step validation, completion gates, tool approval, intent validation |

Choosing models and handling rate limits is covered in [Providers and models](../models/index.md). Running code is covered in [Code execution](../code-execution/index.md).

## Experiments

A behaviour change of the agent loop that has not been measured yet ships off, behind `FG_EXPERIMENTS=name,name` (environment; `fg-run`, the terminal UI and the benchmarks). Three were added after the 2026-12 examination:

| name | what it does when on |
|---|---|
| `verify_gate` | at COMPLETED, once per turn, a reply is bounced when the last test or check the agent ran on its change is still failing (`failed_verification`; never for unchecked changes) |
| `syntax_recheck` | a file the run changed that still does not parse after the first COMPLETED bounce bounces the next COMPLETED too, up to 3 times (default: the second COMPLETED passes) |
| `workers_deadline` | `run_workers` is stopped after 60 minutes: the turn's Stop is pulled and the call answers with an error naming the limit |

A chat someone is watching stops when every selected model is unavailable for more than 10 minutes, and says when the first one is back. Unattended runs (Autopilot, `/goal`, headless) stop after 2 hours of cloud rate-limit (429) waits in a turn. `FG_EXPERIMENTS=no_retry_budget` turns both limits off for rate limits.
