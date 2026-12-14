# Priority, fallbacks and retries

Free tiers have per-minute and per-day limits, and any provider can fail at any moment. FreeGent treats that as normal: it keeps an ordered list of models, moves down the list when one is limited or failing, and retries what can be retried.

## The priority list

**Settings → Models → Model Priority** is the list FreeGent works through, top first.

- **✦ Populate** asks a model (the utility model) to rank all text-capable models, including ones on a cooldown, and replaces the list with the ten best. Each ranked model is added with every provider that offers it, kept together, so the list can hold more than ten entries and rotation tries the same model elsewhere before moving to the next one.
- **Defaults** restores the shipped list, resumes paused models, and sets Worker Model and Utility Model back to Default.

Populate and Defaults sit next to the **Model Selections** heading, above the priority list, Worker Model and Utility Model.
- The shipped list and the model catalog are refreshed from the providers from time to time (**Check for updates** in the Model Catalog). The ranking prompt and the update dialog include results from FreeGent's own long-conversation tests when a model has been tested: tasks solved per area and the largest context it held.

## Cooldowns

A model that answers `429` (rate limited) goes on a cooldown and the next model takes over.

- The base cooldown is set in **Settings → Agent** ("Rate-limit cooldown", in minutes). It doubles on each consecutive hit for the same endpoint and is capped at 10 minutes.
- If every model is cooling down, FreeGent waits for the shortest cooldown instead of failing.
- A `402` (payment required, or a free allowance used up) cools down the model and its free siblings until the reset the error names, or for an hour.
- Cooldowns are kept in this browser, so reloading the page does not make FreeGent try an exhausted model again. Point at the model name in the chat header to see which models are cooling down and for how long; **Clear cooldowns** there forgets them, for example after you add credit or a new key.
- Hover the model name in the chat toolbar to see which models are cooling.

## Rotation

By default a turn stays on the first available model. **Rotate endpoints every N steps** (Settings → Agent) uses each model for N consecutive steps and then moves to the next, which spreads load across per-model token-per-minute limits. A new turn always starts again from the first model.

## Worker and utility models

- **Worker Model**: "Default" lets workers follow the priority rotation, "Priority model" always uses model #1.

Both selections, like **Search to add models** and the media model selections, list only models that can be called now: with a key of your own, a Worker key from a Developer key or the guest quota, or no key needed, and allowed by Settings → Privacy. If the model you picked earlier has lost its key, the next one in the list that has a key is used instead, and a note under the selection says which. Your choice is kept and applies again once its key is there.
- **Role model routing** (Settings → Agent): the orchestrator and director roles use your first model; other workers follow the rotation.
- **Utility Model**: a separate, lighter model for short side calls: chat titles, prompt suggestions, tool classification, Populate's ranking and the judge calls of the output checks. Left unset it is a Google Gemma model, unless your first model is a custom endpoint or Settings → Privacy is stricter than Routed (Provider-only or Local), in which case it follows your first model. Set it to "None" to switch titles and suggestions off; the other calls then use a model from your list.

See [Roles and sub-agents](../harness/roles.md).

## Retries and errors

| Situation | What FreeGent does |
|---|---|
| Rate limit (`429`) | Cooldown on that model, continue with the next |
| Transient server error | Retried with backoff (fixed or exponential in the CLI) |
| Context overflow | Parse how much room the server has, compact the history and retry |
| Reply cut off by the output limit | Discard it, compact and retry |
| The same message rejected with `400` twice | End the turn instead of looping |

Retry timing in the CLI is set with `--retry-mode` (`exponential` or fixed) and `--retry-fixed-ms`.

On custom endpoints FreeGent also clamps `max_tokens` to the room left in the window, so a long history does not trigger overflow errors in the first place.

## Thinking level

One setting, saved in profiles, with the same eight values in the WebUI toolbar (**Thinking**), the terminal UI (`--thinking-level`, `/thinking` and the Settings panel; see [TUI](../local/tui.md#thinking-level)) and the command line (`--thinking-level`, or `FREEGENT_THINKING_LEVEL`). **Default** sends no thinking setting, so the endpoint decides. **Off** turns thinking off where the endpoint allows it (a local server gets `enable_thinking: false`; Gemini 2.5 models except Pro get `reasoning_effort: none`, Gemini 3 and 4 nothing; NVIDIA gets `enable_thinking: false`). The others are effort levels, mapped to each provider's own setting:

| Level | Google | NVIDIA | Local server | MoonMath | Requesty |
|---|---|---|---|---|---|
| Minimal | `minimal` | 1K | 1K | `low` | `low` |
| Low | `low` | 4K | 4K | `low` | `low` |
| Medium | `medium` | 16K | 6K | `high` | `medium` |
| High | `high` | 32K | 12K | `max` | `high` |
| XHigh | `high` | 48K | 24K | `max` | `xhigh` |
| Max | `high` | 56K | 48K | `max` | `max` |

Google gets `reasoning_effort` (its OpenAI-compatible endpoint's field) and stops at High (24K thinking tokens), so XHigh and Max send what High sends; Off is `none` on Gemini 2.5 models except Pro and nothing on Gemini 3 and 4, which cannot be turned off. MoonMath documents `low`, `high` and `max` only; Requesty documents `none`, `low`, `medium`, `high`, `xhigh` and `max`, and Off sends `none` to it (`low` on MoonMath's GLM, which cannot switch reasoning off). Vultr receives `reasoning.enabled: false` for Off and nothing for the other levels (it takes effort names per model). Other hosted providers receive no thinking setting, whatever the level. A saved value that is not one of the eight is read as Default.

**Worker thinking budget** is separate: inherit, off, or a token count (Minimal 512, Low 1K, Medium 8K, High 24K, XHigh 32K, Max 48K); until you choose one, Google and NVIDIA workers use high and workers on other models follow the main model's level. **Preserve thinking across turns** keeps each step's reasoning in the history and sends it back with the next request: on vLLM the chat template re-inserts it (Qwen3 and similar), and OpenRouter (DeepSeek, Kimi, Xiaomi MiMo models) and NVIDIA (Kimi) take it as `reasoning_content`; no other provider receives it, because their documentation does not say they accept it.
