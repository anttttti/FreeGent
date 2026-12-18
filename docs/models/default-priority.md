# Default priority list

The order FreeGent tries models in for a new user, and for Settings → Model Priority → Defaults. The first model that is not cooling down is used; a model whose provider has no key is skipped, so listing it costs nothing.
This file is the source of the list: `config.ts` reads the data generated from it (`npm run models:build` rewrites `model-catalog.generated.ts`; a test fails when the two differ).
Each line is `provider|model` in backticks, then the reason for its place. The models themselves are described in the [Model catalog](catalog.md).

## Order

1. `tokenharbor|deepseek-v4.1-flash:free` — weekly quota
2. `moonmath|deepseek-v4.1-flash` — daily Free-plan allowance (about 2M tokens)
3. `vultr|deepseek-v4.1-flash-1017:free` — same model; 90.8% (89 of 98), 250K in all three conversations, 51 tok/s, no quota stop in 57M tokens; free limit 30 requests a minute, 4 at once; data terms not found
4. `numes|deepseek/deepseek-v4.1-flash:free` — same model; 88.6% (93 of 105), 246K in all three conversations, 50.7 tok/s, no quota stop in 47M tokens; needs a Numes key and goes through the proxy (browsers are refused); shared provider capacity, so a 429 "capacity is exhausted" can happen
5. `vercel|reflection/beam-contributor` — 501B MoE, 1M ctx; $0 but Reflection may train on prompts; Vercel needs a credit balance on the account (92% in two runs, 150 tok/s)
6. `nvidia|z-ai/glm-5.3-flash` — NIM free credits; slow (36 tok/s)
7. `vultr|qwen3.8-flash-next:free` — 95.7% (89 of 93), 250K in all three conversations, 106 tok/s, no quota stop in 46M tokens; same limits as the DeepSeek route; data terms not found
8. `nvidia|stepfun-ai/step-5-preview` — NIM free credits; slow (22 tok/s)
9. `nvidia|nvidia/nemotron-3.5-super-vl-120b-a12b` — 120B MoE, 1M ctx, images
10. `openrouter|nvidia/nemotron-3.5-super-vl:free` — same model; OpenRouter free: about 50 requests a day
11. `kilo|nvidia/nemotron-3.5-super-vl:free`
12. `tokenharbor|mimo-v2.6-flash:free` — 1M ctx; same weekly quota as DeepSeek
13. `google|gemini-3.5-flash-lite` — one entry per provider closes the list; free tier 30 requests a minute, 1500 a day; not measured at length
14. `groq|openai/gpt-oss-120b` — free tier 8000 tokens a minute: short chats only; not measured at length
15. `requesty|nvidia/nemotron-3-ultra-550b-a55b` — $0 balance, about 2 requests in flight; 78.9% on 19 tasks, quota stop at 141K

## Why this order

- 2026-12-18: Numes' DeepSeek V4.1 Flash joined, after Vultr's route of the same model. It had been measured on 2026-12-07 (88.6%, 50.7 tok/s, 246K held three times, no quota stop) and never given a place. The other Numes model, Ergo 1.0 (100% on 58 tasks, 10.5 tok/s, stopped at 164K), stays out for its speed.
- Default priority list for new users, and for Settings → Model Priority → Defaults. Entries for providers without a key are skipped, so listing them costs nothing. (Kilo's free models needed no key until 2026-10; every one of them now answers only with a valid Kilo key.)
- Order: quality tiers, best first. Within a tier, one model's providers sit together so a rate limit on one moves to another provider's quota. OpenRouter appears only a few times: its free tier is ~50 requests/day per account.
- Inkling is not here: inkling:free is 404 on Kilo and 403 "agentic harnesses only" on OpenRouter (rechecked 2026-10-06); inkling-small:free is 403 "agentic harnesses only" too (2026-11-01).
- Space Bunny Alpha (stealth) was withdrawn on 2026-10-05 and is gone from every provider. Crouton Alpha (stealth, added 2026-11-05) was withdrawn on 2026-11-17 or 18 (404 on Kilo and Nous, not listed on OpenRouter): no stealth model is in the list now.
- Gemma 4 is not here: it is the utility model, and would share its quota. Ordered by the long-chat test (model ladder, bench/results/modelladder/convo-latest.md): share of microtasks solved, context held before a quota stopped it, speed; one model's providers sit together, so a quota stop moves to the same model elsewhere.
- 2026-12-03: Beam's free routes ended (Vercel and Kilo beam-free: 404; Vercel beam: priced, $0.125/$0.40 per M tokens). Vercel's beam-contributor is the same Beam at $0, free under contributor terms (Reflection may use prompts and outputs to improve its models): 86.0% and 98.0% in two runs (the 86% run lost the coding of its 50K-start conversation, 0 of 8, on a slow route; the rerun solved 10 of 10), 250K in all six conversations, 149-153 tok/s, no limit seen in 146M tokens.
- It is third, behind DeepSeek: pooled 92.2% is level with DeepSeek's 92.3%, the routes that keep prompts private go first, and when TokenHarbor (429) and MoonMath (402) are refused the request reaches it at once.
- DeepSeek V4.1 Flash 92% on TokenHarbor and MoonMath (MoonMath's daily allowance held about 2M tokens); GLM 5.3 Flash 97% on NVIDIA (250K three times, 36 tok/s); Step 5 90%; ERNIE 5.5 Flash Preview 89.8% on Kilo; Nemotron 3.5 Super VL 88% / 87% / 79% on NVIDIA / OpenRouter / Kilo; MiMo V2.6 Flash 82%.
- Left the list: Crouton Alpha (withdrawn 2026-11-18), Ling 3.1 Flash (priced, 2026-11-05), MoonMath's GLM 5.3 Flash (403, 2026-11-23; glm-5.3 is accepted, not yet probed).
- On 2026-12-03 and again on 12-05 TokenHarbor answered 429 (weekly allowance, back 8 Dec 04:23 UTC), MoonMath 402 (credits used up) and Nous Step 3.7 Flash 429 (at capacity): all three stay.
- 2026-12-05: Flint 1.0 is gone (404 on OpenRouter, Vercel and Kilo). Catalog only, not here: Flint 1.1 (44.1%: it names the city where the country is asked; 21 tok/s), Solar Mini 4.5 (55.6%, Nous stops it at 117K), Laguna XS 2.1 (53.5%; NVIDIA is its only route). Beam Contributor became free on Kilo (87.5%), so it follows ERNIE, the other Kilo route that holds long chats. Particle-1 (back on OpenRouter and Kilo) is catalog only too: 83.3% on 30 tasks, one conversation per run, ended twice by an upstream 429 (110K, 196K), 44 tok/s. Mistral Large 4 on NVIDIA is catalog only: 87.9% on 33 tasks (one conversation, to 206K, ended by a 300 s read timeout) but a median request of 32 s and a third of them over 100 s. Inkling 2 Small on NVIDIA is catalog only for the same reason: 88.9% on 27 tasks (one conversation, to 193K, ended by a 300 s read timeout), median request 37 s, 15 tok/s.
- 2026-12-06: Tinsel Alpha (stealth, released 12-04; OpenRouter, Kilo, Vercel, Nous) is catalog only: 70.5% on Vercel (coding 19/46, knowledge 42/43), 250K in all three conversations, 30 tok/s; stealth models have gone without notice before.
- 2026-12-12: Muse Ember 1.1 on Kilo (93.3%, 55 tok/s) joined after Step 5. Left out, measured: Vercel's Muse Ember route (68.4%), Ergo 1.0 (100% on 58 tasks but 10.5 tok/s, stopped at 164K), SubQ Savant 1.4 (25 tasks, a provider limit at 171K), Kimi K3.1 Pro on NVIDIA (25 tasks, 7 tok/s, limit at 173K) and Nemotron 3.5 Bolt E4B (28%).
- 2026-12-18: Kilo's Muse Ember 1.1 (404) and Beam Contributor (402, priced) left the list and are blacklisted.
- 2026-12-18 (model update): order unchanged. Every entry answered a tool call except TokenHarbor (429, weekly allowance, back 22 Dec 04:23 UTC) and MoonMath (402, credits used up): both stay. Muse Ember 1.1 is no longer free on OpenRouter and TokenHarbor, Mistral Large 4 reached end of life on NVIDIA (15 Dec): all three blacklisted. New and working, long-chat test running (the order waits for it): Qwen4 35B A3B on NVIDIA, DeepSeek V4.1 Flash 1214 on Vultr.
- GLM 5.3 (free on OpenRouter and Kilo) still answered 429 upstream; Kimi K3.1 Pro on NVIDIA 503 (queue full), as measured it stays out.
- 2026-12-15: order unchanged (no new long-chat results). TokenHarbor (429 weekly allowance) and MoonMath (402) stay; every other entry answered a tool call. GLM 5.3 went free on Kilo and OpenRouter but answers 429 upstream, so it is not catalogued yet.
- 2026-12-09: Vultr's two free models joined after the long-chat test (convo-20261208-225513 and convo-20261209-012108): Qwen 3.8 Flash Next 95.7% goes after GLM 5.3 Flash (97.1%) and ahead of Step 5 (90.1%); the Vultr DeepSeek route (90.8%) sits with the other DeepSeek routes. Neither hit a quota in 100M tokens, so the window is unmeasured; Vultr's data terms were not found, so both stay below the routes known to keep prompts private.
- 2026-12-07: ERNIE 5.5 Flash Preview is gone (Kilo 404, OpenRouter unlisted) and Nous Step 3.7 Flash is no longer free (404): both blacklisted and out of the list; Kilo's Beam Contributor is now its first route.
- 2026-12-06: Nous Step 3.7 Flash moved from 8th to the end of the measured models (503 "currently unavailable" in four probes on 12-05 and 12-06; a quota stop at 107K on 15 tasks, where the three Nemotron routes held 250K). The list now ends with one route for each remaining provider, for when everything above is refused or out of quota (a provider without a key is skipped): Google Gemini 3.5 Flash Lite, Groq GPT-OSS 120B (8000 tokens a minute on the free tier, so short chats only) and Requesty Nemotron 3 Ultra (78.9% on 19 tasks, quota stop at 141K). All three probe OK 2026-12-06.
- Not here: Nemotron 3 Ultra on Kilo and NVIDIA (69% and 81% at 28 tok/s), Requesty's other routes (Ling 74.5%, withdrawn), Dots 3 Note (garbled &lt;dots_function_call&gt; tool calls), stealth models (withdrawn without notice), Ornith 1.5 (no longer free on Nous, 2026-11-05).
