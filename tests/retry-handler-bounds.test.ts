// Review 2026-10-14: (1) a local server that stays down is reported after a bounded wait, not retried
// until the task's wall clock ends; (2) a cloud endpoint that refuses with HTTP 403 repeatedly is
// skipped for a long while when there is somewhere to go.
import { _makeOAIRetryHandler, SAME_ENDPOINT_WAIT_LIMIT_MS } from '../retry.ts';
import { REFUSAL_LIMIT, _isCoolingDown, recordSuccess, getCooldownRemaining, isNetworkError } from '../models/model-router.ts';

function handler(ep: any, extra: any = {}) {
    let cur = ep;
    const notes: string[] = [];
    const h = _makeOAIRetryHandler({
        getEp: () => cur, setEp: (e: any) => { cur = e; }, onNote: (n: string) => notes.push(n), ...extra,
    });
    return { h, notes, ep: () => cur };
}
const err = (m: string) => Object.assign(new Error(m), {});

describe('local endpoint with nothing to rotate to', () => {
    it('stops retrying a stream that keeps timing out, too (R96b-1)', () => {
        const { h } = handler({ provider: 'vllm', model: 'm-stream-to', url: 'http://x/v1' });
        let out: any = 0, n = 0;
        for (; n < 1000; n++) { out = h(n, err('stream timed out'), 5000); if (out === false) break; }
        expect(out).toBe(false);
    });
    it('stops retrying after the wait limit', () => {
        const { h, notes } = handler({ provider: 'vllm', model: 'm-bounds', url: 'http://x/v1' });
        let waited = 0, n = 0, out: any = 0;
        for (; n < 1000; n++) {
            out = h(n, err('HTTP 500: engine dead'), 5000);
            if (out === false) break;
            waited += out;
        }
        expect(out).toBe(false);
        expect(waited).toBeLessThanOrEqual(SAME_ENDPOINT_WAIT_LIMIT_MS);
        expect(waited).toBeGreaterThan(SAME_ENDPOINT_WAIT_LIMIT_MS / 2);
        expect(notes.at(-1)).toMatch(/giving up/);
    });
});

describe('a local server that is down (undici says "fetch failed", Node errnos, not the browser wordings)', () => {
    it('is retried with a growing wait, not every 5 s for the whole run', () => {
        const { h } = handler({ provider: 'vllm', model: 'm-down', url: 'http://127.0.0.1:1/v1' });
        const waits: number[] = [];
        for (let n = 0; n < 6; n++) { const w = h(n, err('fetch failed'), 1500 * 2 ** n); if (w === false) break; waits.push(w as number); }
        expect(waits.length).toBeGreaterThan(3);
        expect(waits[3]).toBeGreaterThan(waits[1]);   // it was 5000 every time
        expect(Math.max(...waits)).toBeLessThanOrEqual(60_000);
    });
    it('isNetworkError knows every engine\'s wording and not an HTTP answer', () => {
        for (const m of ['fetch failed', 'Failed to fetch', 'Load failed', 'NetworkError when attempting to fetch resource.', 'connect ECONNREFUSED 127.0.0.1:1', 'socket hang up', 'other side closed', 'terminated'])
            expect(isNetworkError(m), m).toBe(true);
        for (const m of ['HTTP 500: Load failed upstream', 'HTTP 429', 'Unexpected token'])
            expect(isNetworkError(m), m).toBe(false);
    });
});

describe('a fixed retry wait chosen in Settings (review of 75c664a)', () => {
    afterEach(() => localStorage.clear());
    it('is the wait for a retry of the same local endpoint, not the 5 s flat one', () => {
        localStorage.setItem('fg_retry_mode', 'fixed'); localStorage.setItem('fg_retry_fixed_ms', '120000');
        const { h } = handler({ provider: 'vllm', model: 'm-fixed', url: 'http://x/v1' });
        expect(h(0, err('HTTP 500: engine hiccup'), 120_000)).toBe(120_000);
        localStorage.clear();
        const d = handler({ provider: 'vllm', model: 'm-fixed2', url: 'http://x/v1' });
        expect(d.h(0, err('HTTP 500: engine hiccup'), 1_500)).toBeLessThanOrEqual(5_000);
    });
});

describe('repeated HTTP 403 from a cloud endpoint', () => {
    const KEY = 'tokenharbor|haiku-x';
    beforeEach(() => {
        (window as any).getActiveMainModelList = () => [KEY, 'openrouter|other-x'];
    });
    afterEach(() => { delete (window as any).getActiveMainModelList; });

    it('is skipped for a long cooldown after REFUSAL_LIMIT answers, and rotated away from', () => {
        const ep = { provider: 'tokenharbor', model: 'haiku-x' };
        const { h, notes, ep: cur } = handler(ep);
        let last: any;
        // the loop comes back to this endpoint each time its short cooldown ends
        for (let i = 0; i < REFUSAL_LIMIT; i++) { cur().provider = 'tokenharbor'; cur().model = 'haiku-x'; last = h(i, err('HTTP 403: request refused, contact support'), 1000); }
        expect(notes.join('\n')).toMatch(/refused \d+ times/);
        expect(last).toBe(0);
        expect(cur().model).toBe('other-x');
        expect(getCooldownRemaining(KEY)).toBeGreaterThan(25 * 60);
    });

    it('a success clears the count', () => {
        const ep = { provider: 'tokenharbor', model: 'haiku-y' };
        (window as any).getActiveMainModelList = () => ['tokenharbor|haiku-y', 'openrouter|other-y'];
        const notes: string[] = [];
        // the endpoint is always the one under test: rotation targets are taken, the loop returns here
        const h = _makeOAIRetryHandler({ getEp: () => ep, setEp: () => {}, onNote: (n: string) => notes.push(n) });
        for (let i = 0; i < REFUSAL_LIMIT - 1; i++) h(i, err('HTTP 403: refused'), 1000);
        recordSuccess(ep);
        h(9, err('HTTP 403: refused'), 1000);
        expect(notes.some(n => /refused \d+ times/.test(n))).toBe(false);
        expect(getCooldownRemaining('tokenharbor|haiku-y')).toBeLessThan(10 * 60);
        h(10, err('HTTP 403: refused'), 1000);
        h(11, err('HTTP 403: refused'), 1000);
        expect(notes.some(n => /refused \d+ times/.test(n))).toBe(true);
    });
});

describe('a local endpoint that answers with a web page (opencode §44)', () => {
    it('is reported after CUSTOM_CLIENT_ERROR_ATTEMPTS answers, not retried for the whole wait limit', async () => {
        const { decodeOAIResponse } = await import('../stream-decode.ts');
        const resp: any = { headers: { get: () => 'text/html; charset=utf-8' }, json: async () => { throw new Error('Unexpected end of JSON input'); } };
        const e: any = await decodeOAIResponse(resp, () => {}).catch((x: any) => x);
        expect(e.message).toMatch(/answered with a web page/);
        (window as any).getActiveMainModelList = () => ['custom|m-html'];
        const { h, notes } = handler({ provider: 'custom', model: 'm-html', url: 'http://x/v1' });
        const outs = [0, 1, 2].map(n => h(n, e, 5000));
        expect(outs.slice(0, 2).every(o => o === 5000)).toBe(true);
        expect(outs[2]).toBe(false);
        expect(notes.at(-1)).toMatch(/not retrying/);
        delete (window as any).getActiveMainModelList;
    });
});

describe('429 from every model in the pool (retry-storm regression, self-analysis T10/T29)', () => {
    // A v0.71.29 session logged 5,149 failed requests with a median gap of 19 ms and 3,080 in one minute. At HEAD two models that
    // always answer 429 without a retry-after are switched once (a zero wait to the sibling is the rotation) and then waited out:
    // a zero wait is never followed by another zero, so the pool cannot ping-pong, and a simulated hour produces a handful of requests.
    it('never answers two 429s in a row with no wait, so requests per simulated hour are bounded', () => {
        (window as any).getActiveMainModelList = () => ['openrouter|rate-a', 'groq|rate-b'];
        try {
            const { h } = handler({ provider: 'openrouter', model: 'rate-a', url: 'http://x/v1' });
            let clock = 0, requests = 0, previous = 1;
            while (clock < 3_600_000 && requests < 20_000) {
                requests++;
                const wait = h(requests - 1, err('HTTP 429: Rate limit exceeded'), 1000);
                expect(typeof wait).toBe('number');
                expect(wait as number).toBeGreaterThanOrEqual(0);
                expect(previous === 0 && wait === 0, `two zero waits in a row at request ${requests}`).toBe(false);
                previous = wait as number;
                clock += wait as number;
            }
            expect(requests).toBeLessThan(200);          // a 19 ms loop would make 190,000 in the hour
        } finally { delete (window as any).getActiveMainModelList; }
    });
});

describe('HTTP 410 (a model that has reached its end of life)', () => {
    // Chat log b1fd2d32 (v0.96.52): "[nvidia|moonshotai/kimi-k3] HTTP 410: The model 'moonshotai/kimi-k3' has reached its end of life on 2026-10-15".
    // Only 401/404 were treated as "the model is gone"; 410 Gone is that by definition.
    it('is "gone" for a cloud provider (paused, rotated away from), not for a local server', async () => {
        const { isModelGone } = await import('../retry.ts');
        const msg = "[nvidia|moonshotai/kimi-k3] HTTP 410: The model 'moonshotai/kimi-k3' has reached its end of life on 2026-10-15";
        expect(isModelGone(err(msg), { provider: 'nvidia', model: 'moonshotai/kimi-k3' })).toBe(true);
        expect(isModelGone(err(msg), { provider: 'vllm', model: 'm', url: 'http://localhost:8000/v1' })).toBe(false);
        expect(isModelGone(err('HTTP 4100: x'), { provider: 'nvidia', model: 'm' })).toBe(false);
    });
    it('the retry handler pauses the model and rotates to the next one', () => {
        (window as any).getActiveMainModelList = () => ['nvidia|moonshotai/kimi-k3', 'openrouter|other-410'];
        // Both in one tool format: a rotation never changes it (codex R209, tests/model-gone-rotation.test.ts); kimi-k3 is fn-tag in the table.
        const savedFmt = (window as any).getModelToolFormat;
        (window as any).getModelToolFormat = () => 'fn-tag';
        try {
            const { h, notes, ep } = handler({ provider: 'nvidia', model: 'moonshotai/kimi-k3' });
            const out = h(0, err("HTTP 410: The model 'moonshotai/kimi-k3' has reached its end of life"), 1000);
            expect(out).toBe(0);
            expect(notes.join('\n')).toMatch(/paused: HTTP 410/);
            expect(ep().model).toBe('other-410');
        } finally { delete (window as any).getActiveMainModelList; (window as any).getModelToolFormat = savedFmt; }
    });
});

// Self-analysis P1 2026-10-29: a CLI run's endpoint is `custom|m`, its model list holds `openai|m` (the same server), and every reply was cut
// off at the output cap; "rotating" to `openai|m` resent the request at once, 551 times in 29 minutes, without a step or a compaction.
describe('rotation never goes to the endpoint it is leaving', () => {
    const cutOff = () => Object.assign(new Error('TruncatedResponse(tool_call_cut_off:256)'), { isTruncated: true, outputCapHit: { tokens: 256, toolCall: true, maxTokens: 256 } });
    afterEach(() => { delete (window as any).getActiveMainModelList; localStorage.clear(); });

    it('a cut-off reply leaves withRetry when the only other entry is the same server and model', () => {
        localStorage.setItem('fg_openai_url', 'http://127.0.0.1:8795/v1');
        (window as any).getActiveMainModelList = () => ['openai|m-same'];
        const { h, ep } = handler({ provider: 'custom', model: 'm-same', url: 'http://127.0.0.1:8795/v1/chat/completions' });
        expect(h(0, cutOff(), 1000)).toBe(false);
        expect(ep().provider).toBe('custom');
    });

    it('still rotates to a different model', () => {
        (window as any).getActiveMainModelList = () => ['kilo|other-model-x'];
        const { h, ep } = handler({ provider: 'kilo', model: 'cut-model-x', url: 'https://api.kilo.ai/api/gateway/chat/completions' });
        expect(h(0, cutOff(), 1000)).toBe(0);
        expect(ep().model).toBe('other-model-x');
    });

    it('gives up after MAX_INSTANT_RETRIES immediate retries of one request, however the next model is chosen', async () => {
        const { MAX_INSTANT_RETRIES } = await import('../retry.ts');
        // every rotation finds a fresh free model (a long pool): each one is legitimate, together they are a loop
        let k = 0;
        (window as any).getActiveMainModelList = () => [`kilo|pool-${k}`, `kilo|pool-${k + 1}`];
        const { h, notes } = handler({ provider: 'kilo', model: 'pool-0', url: 'https://api.kilo.ai/api/gateway/chat/completions' });
        let n = 0, out: any = 0;
        for (; n < 200; n++) { out = h(n, cutOff(), 1000); if (out !== 0) break; k++; }
        expect(out).toBe(false);
        expect(n).toBe(MAX_INSTANT_RETRIES);
        expect(notes.at(-1)).toMatch(/immediate retries/);
    });
});

// A request whose fetch never gets an answer ("Load failed") can be a dead connection or a few unreachable providers. A few models are cooled and rotated
// (error reports 2026-10-23, 10-25, 11-20: the whole pool was cooled in 50 ms); the rest of the list is still tried, uncooled, before the request backs off.
// It used to back off on the fourth model for 20 minutes with working models further down the list.
describe('requests that never get an answer', () => {
    const at = (spec: string) => { const [provider, model] = spec.split('|'); return { provider, model, url: `https://${provider}.test/${model}` }; };
    const useList = (list: string[]) => { (window as any).getActiveMainModelList = () => list; (window as any).specToEndpoint = at; };
    const keep = (window as any).specToEndpoint;
    afterEach(() => { (window as any).specToEndpoint = keep; vi.restoreAllMocks(); });
    const key = (e: any) => `${e.provider}|${e.model}`;

    it('try every model in the list, then back off', async () => {
        const { NO_ANSWER_ROTATIONS } = await import('../models/model-router.ts');
        const list = Array.from({ length: 8 }, (_, i) => `kilo|walk-${i}`);
        useList(list);
        const { h, notes, ep } = handler(at(list[0]));
        const tried = [key(ep())], waits: any[] = [];
        for (let n = 0; n < list.length - 1; n++) { waits.push(h(n, err('Load failed'), 3000)); tried.push(key(ep())); }
        expect(tried.sort()).toEqual([...list].sort());
        expect(waits.every(w => w !== false && w < 1000)).toBe(true);
        expect(list.filter(k => getCooldownRemaining(k) > 0).length).toBe(NO_ANSWER_ROTATIONS);
        const last = key(ep());
        expect(h(8, err('Load failed'), 3000)).toBe(3000);
        expect(key(ep())).toBe(last);
        expect(notes.at(-1)).toMatch(/retry \d+: Load failed, waiting 3s/);
    });
    it('after the quick rotations, try a provider that has not failed before more models of one that has', () => {
        const list = [...Array.from({ length: 6 }, (_, i) => `kilo|same-${i}`), 'groq|elsewhere'];
        useList(list);
        const { h, ep } = handler(at(list[0]));
        for (let n = 0; n < 4; n++) h(n, err('Load failed'), 3000);
        expect(key(ep())).toBe('groq|elsewhere');
    });
    it('do not move a worker off its model', () => {
        const list = Array.from({ length: 8 }, (_, i) => `kilo|pinned-${i}`);
        useList(list);
        const { h, ep } = handler(at(list[0]), { forWorker: true });
        for (let n = 0; n < 8; n++) { h(n, err('Load failed'), 3000); expect(key(ep())).toBe(list[0]); }
    });
    it('do not walk the list while the browser says it is offline', () => {
        const list = Array.from({ length: 8 }, (_, i) => `kilo|off-${i}`);
        useList(list);
        vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
        const { h, ep } = handler(at(list[0]));
        for (let n = 0; n < 3; n++) h(n, err('Load failed'), 3000);
        const fourth = key(ep());
        expect(h(3, err('Load failed'), 3000)).toBe(3000);
        expect(key(ep())).toBe(fourth);
    });
    it('an answer with an HTTP status is a server error as before: it keeps rotating', () => {
        let k = 0;
        (window as any).getActiveMainModelList = () => [`kilo|srv-${k}`, `kilo|srv-${k + 1}`];
        const { h } = handler({ provider: 'kilo', model: 'srv-0', url: 'https://api.kilo.ai/api/gateway/chat/completions' });
        for (let n = 0; n < 8; n++) { expect(h(n, err('HTTP 500: upstream error'), 3000)).toBe(0); k++; }
    });
});

describe('a request aborted by its own timeout', () => {
    it('cools the model and rotates away from it', () => {
        (window as any).getActiveMainModelList = () => ['nvidia|abort-a', 'nvidia|abort-b'];
        const { h, ep } = handler({ provider: 'nvidia', model: 'abort-a', url: 'https://integrate.api.nvidia.com/v1/chat/completions' });
        expect(h(0, err('Fetch is aborted'), 3000)).toBe(0);
        expect(ep().model).toBe('abort-b');
        expect(getCooldownRemaining('nvidia|abort-a')).toBeGreaterThan(0);
    });
});

describe('bare transport and overload wordings (no HTTP status)', () => {
    it.each(['terminated', 'fetch failed', 'network error', 'Service Unavailable', 'upstream connect error', 'body timeout error', 'ETIMEDOUT'])('%s cools the model and rotates', (msg) => {
        (window as any).getActiveMainModelList = () => ['nvidia|bare-a', 'nvidia|bare-b'];
        const { h, ep } = handler({ provider: 'nvidia', model: 'bare-a', url: 'https://integrate.api.nvidia.com/v1/chat/completions' });
        expect(h(0, err(msg), 3000)).toBe(0);
        expect(ep().model).toBe('bare-b');
    });
});

describe('every model cooling', () => {
    it('moves on to the one that comes free first instead of re-sending to the failed one', async () => {
        const { _markExactCooldown } = await import('../models/model-router.ts');
        (window as any).getActiveMainModelList = () => ['kilo|cool-a', 'kilo|cool-b', 'kilo|cool-c'];
        _markExactCooldown({ provider: 'kilo', model: 'cool-b' }, 90_000);
        _markExactCooldown({ provider: 'kilo', model: 'cool-c' }, 20_000);
        const { h, ep } = handler({ provider: 'kilo', model: 'cool-a', url: 'https://api.kilo.ai/api/gateway/chat/completions' });
        const out = h(0, err('HTTP 500: upstream error'), 3000);
        expect(ep().model).toBe('cool-c');
        expect(out).toBeGreaterThan(15_000);
        expect(out).toBeLessThanOrEqual(20_000);
    });
});

// Autopilot exploration 2026-10-28, AE-13: five minutes of outage read as a bare "Running…". withRetry counts the failed model requests in a
// row (the runner shows them from three on); a cut-off reply is not a failure to reach the model, and a success ends the run.
describe('modelFailureRun', () => {
    it('counts failures across requests, ignores cut-off replies, and resets on success', async () => {
        const { withRetry, modelFailureRun, clearModelFailureRun } = await import('../retry.ts');
        clearModelFailureRun();
        let n = 0;
        const seen: number[] = [];
        await withRetry(async () => { if (++n <= 3) throw new Error('HTTP 502 Bad Gateway'); return 'ok'; },
            () => { seen.push(modelFailureRun().n); return 0; }, 10, () => true);
        expect(seen).toEqual([1, 2, 3]);
        expect(modelFailureRun().n).toBe(0);
        await withRetry(async () => { throw Object.assign(new Error('TruncatedResponse(x)'), { isTruncated: true }); }, () => false, 2, () => true).catch(() => {});
        expect(modelFailureRun().n).toBe(0);
    });
    it('counts an AbortError the user did not make (a timeout), not a stop (16bd92f#10)', async () => {
        const { withRetry, modelFailureRun, clearModelFailureRun } = await import('../retry.ts');
        clearModelFailureRun();
        let n = 0;
        await withRetry(async () => { if (++n <= 2) throw new DOMException('timed out', 'AbortError'); return 'ok'; }, () => 0, 5);
        expect(n).toBe(3);
        clearModelFailureRun();
        let seen = 0;
        await withRetry(async () => { if (++seen <= 1) throw new DOMException('timed out', 'AbortError'); return 'ok'; }, () => { expect(modelFailureRun().n).toBe(1); return 0; }, 5);
    });
});

describe('a cloud endpoint rate-limited for hours (ZE45)', () => {
    it('the budget is the turn\'s: a second handler (the next step) shares what the first waited (R96f F1)', () => {
        const wait429 = { ms: 0 };
        const mk = () => handler({ provider: 'groq', model: 'm-429-turn', url: 'https://api.groq.com/openai/v1/chat/completions', key: 'k' }, { wait429 });
        const e429 = () => Object.assign(new Error('HTTP 429: daily limit'), { status: 429, retryAfterMs: 3_000_000 });
        const first = mk().h;
        for (let n = 0; n < 20 && first(n, e429(), 5000) !== false; n++);   // the first step's handler uses the budget up
        expect(wait429.ms).toBeGreaterThan(3_600_000);
        expect(mk().h(0, e429(), 5000)).toBe(false);
    });
    it('is given up on after 2 hours of 429 waits in one turn, without any experiment switched on', () => {
        const { h, notes } = handler({ provider: 'groq', model: 'm-429-budget', url: 'https://api.groq.com/openai/v1/chat/completions', key: 'k' });
        const e429 = () => Object.assign(new Error('HTTP 429: daily limit'), { status: 429, retryAfterMs: 3_000_000 });   // 50 minutes
        let waited = 0, out: any = 0, n = 0;
        for (; n < 20; n++) { out = h(n, e429(), 5000); if (out === false) break; waited += out; }
        expect(out).toBe(false);
        expect(waited).toBeLessThanOrEqual(2 * 3_600_000);
        expect(waited).toBeGreaterThan(3_600_000);
        expect(notes.at(-1)).toMatch(/giving up: \d+ min of waiting on rate limits/);
    });
});

// NVIDIA models default to the fn-tag format and most providers to openai. The format was a hard filter on rotation, so a failing NVIDIA model
// waited on "all endpoints cooling" with a free model right below it.
describe('rotation and the tool-call format', () => {
    const at = (spec: string) => { const [provider, model] = spec.split('|'); return { provider, model, url: `https://${provider}.test/${model}` }; };
    const keep = (window as any).specToEndpoint;
    afterEach(() => { (window as any).specToEndpoint = keep; });
    const after500 = (list: string[]) => {
        (window as any).getActiveMainModelList = () => list;
        (window as any).specToEndpoint = at;
        const { h, ep } = handler(at(list[0]));
        const wait = h(0, err('HTTP 500: upstream error'), 3000);
        return { wait, now: `${ep().provider}|${ep().model}` };
    };
    it('moves to a free model of the other format when no other is free', () => {
        expect(after500(['nvidia|fmt-bad-1', 'kilo|fmt-free-1'])).toEqual({ wait: 0, now: 'kilo|fmt-free-1' });
    });
    it('prefers a free model of the same format, further down the list', () => {
        expect(after500(['nvidia|fmt-bad-2', 'kilo|fmt-free-2', 'nvidia|fmt-same-2']).now).toBe('nvidia|fmt-same-2');
    });
    it('does not move to a model that cannot call tools', () => {
        expect(after500(['nvidia|fmt-bad-3', 'nvidia|minimaxai/minimax-m2.7']).now).toBe('nvidia|fmt-bad-3');
    });
});

// A page opened without #fg_token gets a 401 for every model request: read as the model failing, it cooled the whole list and hid the message.
describe('the dev server refusing its access token', () => {
    it('is no server error, no rate limit and not retried', async () => {
        const { _isServerError, _isRateLimit } = await import('../models/model-router.ts');
        const { isTransient } = await import('../retry.ts');
        for (const m of ['[groq|x] HTTP 401: Missing or wrong FreeGent token. Open the URL printed by the dev server (it includes #fg_token=…).', '[groq|x] HTTP 429: Too many failed token attempts']) {
            expect(_isServerError(m), m).toBe(false);
            expect(_isRateLimit(m, { provider: 'groq', model: 'x' }), m).toBe(false);
            expect(isTransient(new Error(m)), m).toBe(false);
        }
        expect(_isServerError('[groq|x] HTTP 401: Invalid API Key')).toBe(true);
    });
});

// A chat someone is watching does not sleep until a weekly quota resets (it said "waiting 4d 10h"); an unattended run still waits.
describe('a wait longer than the caller allows', () => {
    const limited = (retryAfterMs: number) => Object.assign(new Error('HTTP 429: rate limited'), { retryAfterMs });
    const wait = (model: string, ms: number, extra: any) => {
        (window as any).getActiveMainModelList = () => [`groq|${model}`];
        return handler({ provider: 'groq', model, url: 'https://api.groq.com/openai/v1' }, extra).h(0, limited(ms), 3000);
    };
    it('ends the retries', () => {
        expect(wait('cap-long', 45 * 60_000, { maxWaitMs: 10 * 60_000 })).toBe(false);
    });
    it('the no_retry_budget experiment still waits it out', async () => {
        const { runtime } = await import('../runtime.ts');
        const spy = vi.spyOn(runtime, 'experiment').mockImplementation((n: string) => n === 'no_retry_budget');
        try { expect(wait('cap-experiment', 45 * 60_000, { maxWaitMs: 10 * 60_000 })).toBeGreaterThanOrEqual(45 * 60_000); }
        finally { spy.mockRestore(); }
    });
    it('a shorter one is waited out, and without a limit so is the long one', () => {
        expect(wait('cap-short', 30_000, { maxWaitMs: 10 * 60_000 })).toBeGreaterThanOrEqual(30_000);
        expect(wait('cap-none', 45 * 60_000, {})).toBeGreaterThanOrEqual(45 * 60_000);
    });
});

describe('every model cooling, over and over', () => {
    it('the waits for the soonest model are budgeted: the handler gives up', async () => {
        const { _markExactCooldown } = await import('../models/model-router.ts');
        const specs = ['kilo|budget-a', 'kilo|budget-b'];
        (window as any).getActiveMainModelList = () => specs;
        const { h, ep } = handler({ provider: 'kilo', model: 'budget-a', url: 'https://api.kilo.ai/api/gateway/chat/completions' });
        let out: any = 0, n = 0;
        for (; n < 1000; n++) {
            for (const s of specs) _markExactCooldown({ provider: 'kilo', model: s.split('|')[1]! }, s.endsWith(ep().model) ? 90_000 : 60_000);
            out = h(n, err('HTTP 500: upstream error'), 3000);
            if (out === false) break;
        }
        expect(out).toBe(false);
        expect(n).toBeLessThan(1000);
    });
});
