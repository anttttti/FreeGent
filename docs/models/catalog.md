# Model catalog

The models FreeGent ships with, grouped by provider. This file is the source of the catalog: `config.ts` reads the data generated from it
(`npm run models:build` rewrites `model-catalog.generated.ts`; a test fails when the two differ). The default order is in [Default priority list](default-priority.md);
models that are withdrawn or no longer free are in `FREE_MODEL_BLACKLIST` in `config.ts`.

Columns: **Context** is the advertised context window in thousands of tokens. **Params** is the parameter count in billions (— when unknown). **Limits** are known free-tier limits;
a model without any is unlimited or unknown. A cooldown is how long FreeGent leaves the model alone after a rate-limit or quota error (weekly quotas). These are conservative minimums:
paid tiers are higher. Edit a row, run `npm run models:build`, and commit both files.

## Google (free tier via AI Studio) (`google`)

https://ai.google.dev/gemini-api/docs/models

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `gemini-3.5-flash-lite` | Gemini 3.5 Flash Lite | 2026-07 | 1048 | — | text, image | yes | yes | 30 requests/min; 1500 requests/day | Efficient Gemini; thinking mode |
| `gemini-2.5-flash-lite` | Gemini 2.5 Flash Lite | 2025-07 | 1048 | — | text, image | yes | yes | 30 requests/min; 1500 requests/day | Prior generation; fastest Gemini; supports thinking mode |
| `gemma-4-31b-it` | Gemma 4 31B | 2026-04 | 256 | 31 | text, image | yes | no | 30 requests/min; 1500 requests/day | Strong open model; 256K context; native tool use; runs locally at 24GB VRAM. Reasons inline (&lt;thought&gt;), cannot be turned off via the API. Unreliable on Google's API: HTTP 500 on many requests (2026-09-27; still 500 on 2026-10-06) — Gemma 4 26B is the steadier utility model and the default one |
| `gemma-4-26b-a4b-it` | Gemma 4 MoE 27B | 2026-04 | 256 | 25.2 | text, image | yes | no | 30 requests/min; 1500 requests/day | MoE open model; fast inference (3.8B active params); 256K context |

## Groq (free tier) (`groq`)

https://console.groq.com/docs/models

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `openai/gpt-oss-120b` | GPT-OSS 120B (Groq) | 2025-08 | 128 | 117 | text | yes | no | 30 requests/min; 100 requests/day | OpenAI open-weight model served on Groq infrastructure. Free-tier limits read from Groq response headers 2026-12-21: 100 requests/day and 8000 tokens/minute; a request over 8000 tokens is refused (HTTP 413), so it cannot hold an agent turn; blacklisted 2026-12-21 |
| `openai/gpt-oss-20b` | GPT-OSS 20B (Groq) | 2025-08 | 128 | 21 | text | yes | no | 30 requests/min; 100 requests/day | Ultra-fast ~1000 T/s; OpenAI open-weight 20B on Groq infrastructure. Free tier: 100 requests/day, 8000 tokens/minute (response headers, 2026-12-21); blacklisted for the same reason |
| `qwen/qwen3.8-27b` | Qwen3.8 27B (Groq) | 2026-08 | 131 | 27 | text, image | yes | yes | 30 requests/min; 100 requests/day | Qwen3.8 27B dense VLM on Groq; tool calls verified 2026-10-06; 131K context, 16K max output. Free tier: 100 requests/day, 8000 tokens/minute and 7000 input tokens/minute (response headers, 2026-12-21; a 9K-token request got HTTP 413); blacklisted; paid per token beyond that |

## NVIDIA NIM (`nvidia`)

https://build.nvidia.com/models

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | Nemotron Nano Omni 30B | 2026-04 | 128 | 30 | text, image | no | yes | — | Multimodal (text, image); cloud endpoint silently drops data: audio URLs — use OpenRouter or Voxtral for audio |
| `nvidia/nemotron-3-ultra-550b-a55b` | Nemotron Ultra 550B | 2026-06 | 1000 | 550 | text | yes | yes | — | 550B MoE (55B active); 1M context; highest-capability Nemotron reasoning model; fn-tag tool calls |
| `z-ai/glm-5.3-flash` | GLM 5.3 Flash (NVIDIA) | 2026-10 | 200 | — | text | yes | yes | — | Tool call verified 2026-10-17; NIM free credits |
| `qwen/qwen4-35b-a3b` | Qwen4 35B A3B (NVIDIA) | 2026-12 | 262 | 35 | text | yes | yes | — | 35B MoE (3B active); tool call verified 2026-12-18; NIM free credits; long-chat test started 2026-12-18 |
| `stepfun-ai/step-5-preview` | Step 5 Preview (NVIDIA) | 2026-10 | 1000 | 600 | text, image | yes | yes | — | StepFun flagship; tool call verified 2026-10-17; NIM free credits |
| `nvidia/nemotron-3.5-super-vl-120b-a12b` | Nemotron 3.5 Super VL 120B | 2026-10 | 1000 | 120 | text, image | yes | yes | — | Tool call verified 2026-10-17; NIM free credits |
| `minimaxai/minimax-m3.1-flash` | MiniMax M3.1 Flash (NVIDIA) | 2026-10 | 1000 | — | text | yes | yes | — | MiniMax M3.1 Flash on NVIDIA NIM; tool call verified 2026-11-05; long-chat test 2026-11-05: 79.2% of microtasks, the free tier refused prompts above about 235K, 24 tok/s |
| `poolside/laguna-xs-2.1` | Laguna XS 2.1 (NVIDIA) | 2026-07 | 262 | 33 | text | yes | no | — | Poolside Laguna XS; 33B MoE (3B active); 262K ctx; tool call verified 2026-12-05; NIM free credits; long-chat test 2026-12-05: 53.5% of microtasks (53 of 99: coding 29/35, knowledge 16/32, reasoning 8/32), 250K in all three conversations, 40 tok/s; its OpenRouter, Nous, Kilo and Vercel routes are gone |
| `thinkingmachines/inkling-2-small` | Inkling 2 Small (NVIDIA) | 2026-11 | 1048 | 594 | text | yes | yes | — | Thinking Machines Inkling 2 Small; 594B MoE (17B active), reasoning; 1M ctx; tool call verified 2026-12-05; NIM free credits; long-chat test 2026-12-05: 88.9% of microtasks (24 of 27: coding 9/9, knowledge 9/9, reasoning 6/9), one conversation to 193K, then a 300 s read timeout ended it (20K and 50K starts not run; the first run had no round graded, same timeout); SLOW: median request 37 s, 25 of 80 over 100 s, longest 299 s, 15 tok/s, so a 90 s stream stall limit would drop about a third of its requests; its OpenRouter route is 403 "agentic harnesses only" |
| `thinkingmachines/inkling-2-mini` | Inkling 2 Mini (NVIDIA) | 2026-12 | 1048 | — | text | yes | yes | — | Thinking Machines Inkling 2 Mini; NIM free credits; tool call verified 2026-12-15; not yet measured in the long-chat test |

## OpenRouter (free tier only) (`openrouter`)

https://openrouter.ai/models

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b:free` | Nemotron Ultra 550B (free) | 2026-06 | 1000 | 550 | text | yes | yes | 20 requests/min; 50 requests/day | 550B MoE (55B active); 1M context; highest-capability Nemotron reasoning; fn-tag tool calls; free via OpenRouter |
| `nvidia/nemotron-3.5-lightning:free` | Nemotron 3.5 Lightning (free) | 2026-08 | 1000 | 30 | text | yes | yes | 20 requests/min; 50 requests/day | 30B MoE (3B active); 1M context; fast tool-capable model; free via OpenRouter |
| `nvidia/nemotron-3.5-super-vl:free` | Nemotron 3.5 Super VL (free) | 2026-10 | 1000 | 120 | text, image | yes | yes | 20 requests/min; 50 requests/day | Tool call verified 2026-10-17 |
| `liquid/lfm-3-1.7b:free` | LFM3 1.7B (free) | 2026-11 | 262 | 1.7 | text | yes | yes | 20 requests/min; 50 requests/day | LiquidAI LFM3 1.7B, a very small model; free via OpenRouter; tool call verified 2026-12-15 |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | Nemotron Nano Omni 30B (free) | 2026-04 | 256 | 30 | text, image | yes | yes | 20 requests/min; 50 requests/day | Multimodal reasoning; 256K context; free via OpenRouter |
| `google/gemma-4-31b-it:free` | Gemma 4 31B (free) | 2026-04 | 262 | 31 | text, image | yes | yes | 20 requests/min; 50 requests/day | Google Gemma 4 31B; 262K context; free via OpenRouter |
| `google/gemma-4-26b-a4b-it:free` | Gemma 4 MoE 27B (free) | 2026-04 | 262 | 25.2 | text, image | yes | yes | 20 requests/min; 50 requests/day | Google Gemma 4 MoE (3.8B active); 262K context; free via OpenRouter |
| `recursive/flint-v1.1:free` | Flint v1.1 (free) | 2026-12 | 262 | 40 | text | yes | yes | 20 requests/min; 50 requests/day | 39.8B MoE (2.5B active); 262K ctx; built for coding agents; tool call verified 2026-12-05; not run through the long-chat test on this route: the Vercel route of the same model scored 44.1% (2026-12-05); free via OpenRouter |

## Nous Portal (`nous`)

https://portal.nousresearch.com/models — 300+ models; rotating free tier (50 RPM / 500K TPM). Free-model catalog rotates monthly; check portal for current availability.

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `upstage/solar-mini-4-5:free` | Solar Mini 4.5 (free) | 2026-11 | 524 | 34 | text | yes | yes | — | 34B MoE (3B active); 524K ctx; free via Nous Portal; tool call verified 2026-12-05; long-chat test 2026-12-05: 55.6% of microtasks (10 of 18: coding 6/6, knowledge 2/6, reasoning 2/6), Nous stopped it at 117K (429 rate limit on the key), 111 tok/s; replaces Solar Mini 4, which Nous no longer lists |

## TokenHarbor (`tokenharbor`)

https://tokenharbor.ai/models — unified multi-provider gateway; API key prefix: thk_live_ cooldownMs: 7-day flat cooldown on rate-limit/quota errors for free-tier weekly limits.

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash:free` | DeepSeek V4.1 Flash (free) | 2026-09 | 1000 | — | text | yes | yes | cooldown 604800000 ms | KiloBench (Terminal Bench 2.0) 75.3%, S tier, the highest-scoring open-weight model on the Kilo leaderboard; free tier via TokenHarbor; weekly quota |
| `mimo-v2.5:free` | MiMo V2.5 (free) | 2026-04 | 1048 | 310 | text | yes | yes | cooldown 604800000 ms | 310B MoE (15B active); XiaomiAI MiMo V2.5 reasoning model; free tier via TokenHarbor; weekly quota |
| `mimo-v2.6-flash:free` | MiMo V2.6 Flash (free) | 2026-09 | 1050 | — | text | yes | yes | cooldown 604800000 ms | XiaomiAI MiMo V2.6 Flash; 1M context; tool calls verified 2026-10-06; free tier via TokenHarbor; weekly quota |

## Kilo (`kilo`)

https://kilo.ai — OpenAI-compatible inference gateway; :free models need a Kilo key (keyless requests stopped working in 2026-10) (anonymous, 200 req/hour/IP). API key unlocks higher-tier models and rate limits.

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b:free` | Nemotron 3 Ultra 550B (free) | 2026-06 | 1000 | 550 | text | yes | yes | — | 550B MoE (45B active); 1M ctx; deep reasoning; free via Kilo |
| `nvidia/nemotron-3.5-lightning:free` | Nemotron 3.5 Lightning (free) | 2026-08 | 1000 | 30 | text | yes | yes | — | 30B MoE (3B active); 1M ctx; fast; free via Kilo |
| `nvidia/nemotron-3.5-super-vl:free` | Nemotron 3.5 Super VL (free) | 2026-10 | 1000 | 120 | text, image | yes | yes | — | 120B MoE; 1M ctx; tool call verified 2026-10-17; free via Kilo |
| `upstage/solar-mini-4-5-free` | Solar Mini 4.5 (free, Kilo) | 2026-11 | 524 | 34 | text | yes | yes | — | 34B MoE (3B active); tool call verified 2026-12-18; free via Kilo (third by traffic on the Kilo leaderboard 2026-12-18); the Nous route of the same model scored 55.6% in the long-chat test (2026-12-05) |
| `stealth/glyph-cluster` | Glyph Cluster (stealth, free) | 2026-10 | 256 | — | text | yes | yes | — | Anonymous early-access model; tool call verified 2026-10-17; the provider may retain prompts and outputs |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` | Nemotron 3 Nano Omni 30B (free) | 2026-04 | 256 | 30 | text, image | yes | yes | — | 30B MoE (3B active); 256K ctx; omni reasoning; free via Kilo |
| `recursive/flint-v1.1:free` | Flint v1.1 (free) | 2026-12 | 262 | 40 | text | yes | yes | — | 39.8B MoE (2.5B active); 262K ctx; built for coding agents; tool call verified 2026-12-05; not run through the long-chat test on this route: the Vercel route of the same model scored 44.1% (2026-12-05); free via Kilo |

## Vercel AI Gateway (`vercel`)

https://vercel.com/ai-gateway — OAI-compatible gateway; API key required for inference. Free ($0/token) models; the public /models list tags them "free" (the updater probes known ids if it omits them). Every request, $0 models included, needs a positive credit balance on the account (402 otherwise, 2026-10-29). Beam 1.0 (beam-free, beam) needed the reasoning of every earlier reply sent back (payload-builder modelNeedsReasoningEcho); beam-contributor did not ask for it in two ladder runs (2026-12-03), but two user sessions got the 400 on Vercel on 2026-12-07/08, so it is listed too. Model IDs use provider/model format (e.g. reflection/beam-contributor).

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `reflection/beam-contributor` | Beam 1.0 Contributor ($0) | 2026-12 | 1048 | 501 | text | yes | yes | — | Reflection Beam 1.0; 501B MoE (23B active); 1M ctx; $0/token on Vercel under contributor terms: Reflection may use prompts and outputs to improve its models; tool call verified 2026-12-03; long-chat test 2026-12-03: 86.0% of microtasks (80 of 93; one conversation lost its coding, 0 of 8, on a slow route) and 98.0% (97 of 99) on the rerun, 250K in all six conversations, 149-153 tok/s |
| `recursive/flint-v1.1` | Flint v1.1 ($0) | 2026-12 | 262 | 40 | text | yes | yes | — | 39.8B MoE (2.5B active); 262K ctx; $0/token on Vercel; tool call verified 2026-12-05; long-chat test 2026-12-05: 44.1% of microtasks (45 of 102: coding 33/36, knowledge 1/33 because it names the city where the country is asked, reasoning 11/33), 250K in all three conversations, 21 tok/s; weaker and slower than v1.0 (72.8%, 67 tok/s), which is gone |
| `subquadratic/subq-savant-1.4` | SubQ Savant 1.4 ($0) | 2026-12 | 4194 | — | text, image | yes | yes | — | Subquadratic's long-context reasoning model; reads up to 4.2M tokens (the long-chat test stops at 250K); $0/token on Vercel, which needs a positive credit balance on the account; tool call verified 2026-12-21 (503 once, then OK); long-chat test 2026-12-20: 85.2% of microtasks (92 of 108: coding 38/38, knowledge 33/35, reasoning 21/35), 250K in all three conversations, 93.5 tok/s; an earlier run (25 of 25) had stopped at 171K on an "other limit"; not free on Kilo (402 although its list says $0, 2026-12-21) |
| `nvidia/nemotron-3.5-lightning-free` | Nemotron 3.5 Lightning (free) | 2026-08 | 1000 | 30 | text | yes | yes | — | 30B MoE (3B active); $0/token; tool call verified 2026-10-17 |

## moonmath (`moonmath`)

MoonMath Free plan: daily allowance on these two Flash models; API key required. https://zro.moonmath.ai/pricing (2026-11-01). Paid accounts meter usage; quotas are not published.

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash` | DeepSeek V4.1 Flash (MoonMath) | 2026-09 | 1000 | — | text, image | yes | yes | — | MoonMath Free plan daily allowance; API key required. Paid plans meter usage. API docs list 1M context and 64K output. Completion and streamed tool round trip verified 2026-11-01; daily allowance size not measured. |
| `glm-5.3` | GLM 5.3 (MoonMath) | 2026-10 | 1000 | — | text, image | yes | yes | — | MoonMath Free plan daily allowance; API key required. Replaces glm-5.3-flash, which MoonMath no longer serves (HTTP 403, 2026-11-23). Listed by its /models and accepted (HTTP 402 at the daily limit); not yet probed with a tool call or run through the long-chat test. |

## requesty (`requesty`)

Requesty: $0 routes among its 800+ priced models; free calls work on a $0 balance. In-flight requests per organization are capped at (balance rounded up) x tier multiplier, about 2 at $0 (checked 2026-11-01). Tool calls (streamed) checked 2026-11-01; images checked with a random code (Gemma 4 rejects images here, HTTP 400).

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `nvidia/nemotron-3-ultra-550b-a55b` | Nemotron Ultra 550B (Requesty) | 2026-06 | 1000 | 550 | text | yes | yes | — | 550B MoE (55B active); 1M context. Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). Requesty lists the route as possibly used for training, with 30-day retention. |
| `nvidia/nemotron-3.5-lightning-30b-a3b` | Nemotron 3.5 Lightning (Requesty) | 2026-08 | 1000 | 30 | text | yes | yes | — | 30B MoE (3B active); 1M context. Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). Requesty lists the route as possibly used for training, with 30-day retention. |
| `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning` | Nemotron 3 Nano Omni (Requesty) | 2026-06 | 131 | 30 | text, image | yes | yes | — | 30B MoE (3B active); 131K context; image reading verified 2026-11-01. Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). Requesty lists the route as possibly used for training, with 30-day retention. |
| `google/gemma-4-31b-it` | Gemma 4 31B (Requesty) | 2026-04 | 262 | 31 | text | yes | no | — | 256K context, 8K output; images rejected on this route (HTTP 400, 2026-11-01). Requesty $0 route; API key required (works on a $0 balance). The org can have only about 2 requests in flight at $0 balance (limit = balance x 5). |

## Numes (`numes`)

https://numes.ai/docs/quickstart — OpenAI-compatible gateway (api.numes.ai/api/v1); :free models need a key. Browsers on other origins are refused, so calls go through the proxy. Streaming and tool calls checked 2026-12-06. amazon/ergo-1.0:free is listed too but answered 429 "provider capacity is exhausted", so it is not added.

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `deepseek/deepseek-v4.1-flash:free` | DeepSeek V4.1 Flash (Numes, free) | 2026-09 | 1048 | — | text | yes | yes | — | Free route via Numes; API key required; 1M context; streamed tool call verified 2026-12-06; shared provider capacity, so 429 "capacity is exhausted" happens |

## TokenRouter (`tokenrouter`)

https://tokenrouter.com/ — OpenAI-compatible gateway (api.tokenrouter.com/v1); the `-free` models need a key. Browsers on other origins get a 403 on the preflight, so calls go through the proxy. Plain chat and streamed tool calls checked 2026-12-18 (probe.py). The API sends no `x-ratelimit-*` headers and the free limits and window are not published: unmeasured. A key valid for more than 30 days needs a fixed IP for incoming requests, which the proxy (a Cloudflare Worker) cannot give, so the key must expire within 30 days and be replaced. Replies carry `reasoning_content`; whether it is accepted back is unknown, so it is not sent. Also listed free: `nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free` (8.7% in the long-chat test on Kilo), left out. The `-free` DeepSeek 1017 (90.6% in the long-chat test) and GLM 5.3 Flash (a run ended on an upstream 504) were listed on 2026-12-18 and had gone from /models, with 404, by 2026-12-19: blacklisted.

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `deepseek/deepseek-v4.1-flash-1214-free` | DeepSeek V4.1 Flash 1214 (TokenRouter, free) | 2026-12 | 1048 | — | text | yes | yes | — | Free route via TokenRouter; API key required; streamed tool call verified 2026-12-18; free limits unmeasured |

## Vultr (`vultr`)

https://api.vultrinference.com/docs/models — OpenAI-compatible (api.vultrinference.com/v1); Authorization: Bearer. CORS echoes the page origin, so browsers call it directly. Limits (docs/concepts/limits, 2026-12-08): the two :free chat models allow 30 requests/min and 4 at once each, counted per model and subscription; a 429 carries Retry-After to the minute boundary. No token quota is published. Thinking comes back as message.reasoning / delta.reasoning (not reasoning_content).

| Model | Name | Released | Context | Params | Input | Tools | Thinking | Limits | Notes |
|---|---|---|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash-1214:free` | DeepSeek V4.1 Flash 1214 (Vultr, free) | 2026-12 | 1048 | — | text | yes | yes | — | Tool call verified 2026-12-18; the 1214 build of the model the 1017 route serves; same free limits (30 requests/min, 4 at once); long-chat test started 2026-12-18 |
| `deepseek-v4.1-flash-1017:free` | DeepSeek V4.1 Flash 1017 (Vultr, free) | 2026-11 | 1048 | — | text | yes | yes | — | Free route; API key required; 1M context; 30 requests/min and 4 at once |
| `qwen3.8-flash-next:free` | Qwen 3.8 Flash Next (Vultr, free) | 2026-11 | 262 | — | text | yes | yes | — | Free route; API key required; 262K context; streamed tool call verified 2026-12-08; 30 requests/min and 4 at once |
