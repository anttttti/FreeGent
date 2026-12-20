// model-rank-groups.ts — the model ranking data: parameter counts from a description or id, and the catalog entries grouped by canonical model id with their merged features
// (context, tools, thinking, release, benchmarks, ladder). Moved out of settings-ui.ts (2026-12-15 deep review §1.2); settings-ui.ts re-exports these names.
import { canonicalModelId } from '../config.js';
import { bestLadder, formatLadder } from '../ladder-info.js';

// ── Model ranking helpers ─────────────────────────────────────────────────
// Total/active parameter counts (billions) from a model description or id:
// "55B active parameters out of 550B total", "118B total parameter", "27B dense",
// or ids like nemotron-3-ultra-550b-a55b / gemma-4-26b-a4b-it / qwen3.8-27b.

export function parseParamsB(desc: string, id: string): { total: number | null; active: number | null } {
    const d = String(desc ?? '');
    const num = (re: RegExp) => { const m = d.match(re); return m ? parseFloat(m[1]) : null; };
    const tera = (re: RegExp) => { const t = num(re); return t === null ? null : t * 1000; };   // 1.2T total parameters is 1200B (R110-6)
    let total = num(/out of (\d+(?:\.\d+)?)\s*B\b/i)
        ?? num(/(\d+(?:\.\d+)?)\s*B\s+total/i)
        ?? num(/(\d+(?:\.\d+)?)\s*B[- ]param/i)
        ?? num(/(\d+(?:\.\d+)?)\s*billion[- ]param/i)
        ?? tera(/(\d+(?:\.\d+)?)\s*(?:T|trillion)\b[- ]*(?:total\s+)?param/i);
    let active = num(/(\d+(?:\.\d+)?)\s*B\s+active/i);
    const idm = String(id ?? '').toLowerCase().match(/(?:^|[-_.])(\d+(?:\.\d+)?)b(?:-a(\d+(?:\.\d+)?)b)?(?=$|[-_.:])/);
    if (idm) { total ??= parseFloat(idm[1]); if (idm[2]) active ??= parseFloat(idm[2]); }
    else { const t = String(id ?? '').toLowerCase().match(/(?:^|[-_.])(\d+(?:\.\d+)?)t(?:-a(\d+(?:\.\d+)?)b)?(?=$|[-_.:])/); if (t) { total ??= parseFloat(t[1]) * 1000; if (t[2]) active ??= parseFloat(t[2]); } }
    return { total, active };
}

export type ModelRankGroup = {
    id: string;                 // shown to the ranker: an org/model id without provider suffixes
    entries: any[];             // catalog entries (one per provider) serving this model
    contextK: number | null; paramsB: number | null; activeB: number | null;
    tools: boolean; thinking: boolean; released: string | null;
    aa: { intelligence: number | null; coding: number | null; agentic: number | null } | null;
    live: boolean;              // details came from the live OpenRouter list
    successes: number;          // successful main-agent requests to this model, all providers (recordModelSuccess)
    ladder: string;             // measured microtask/context ladder summary (model ladder), '' when never run
};

export function buildModelRankGroups(available: any[], orModels: any[] = [], successCounts: Record<string, number> = {}): ModelRankGroup[] {
    const live = new Map<string, any>();   // canonical id → best OpenRouter record (prefer non-:free)
    const liveCtx = new Map<string, number>();   // canonical id → largest context over all its listings
    for (const om of orModels) {
        if (typeof om?.id !== 'string') continue;
        const cid = canonicalModelId(om.id);
        if (typeof om.context_length === 'number') liveCtx.set(cid, Math.max(liveCtx.get(cid) ?? 0, om.context_length));
        const prev = live.get(cid);
        const hasAA = (x: any) => typeof x?.benchmarks?.artificial_analysis?.intelligence_index === 'number';
        if (!prev || (!hasAA(prev) && hasAA(om)) || (hasAA(prev) === hasAA(om) && /:free$/.test(prev.id) && !/:free$/.test(om.id)))
            live.set(cid, om);
    }
    const byId = new Map<string, ModelRankGroup>();
    for (const m of available) {
        const cid = canonicalModelId(m.model);
        let g = byId.get(cid);
        if (!g) {
            g = { id: cid, entries: [], contextK: null, paramsB: null, activeB: null, tools: false, thinking: false, released: null, aa: null, live: false,
                  successes: Number(successCounts[cid]) || 0, ladder: '' };
            byId.set(cid, g);
        }
        g.entries.push(m);
    }
    const _max = (xs: any[]) => { const v = xs.filter(x => typeof x === 'number' && isFinite(x)); return v.length ? Math.max(...v) : null; };
    const _mode = (xs: any[]) => {
        const c = new Map<string, number>();
        for (const x of xs) if (x) c.set(x, (c.get(x) ?? 0) + 1);
        return [...c.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? 1 : -1))[0]?.[0] ?? null;
    };
    for (const g of byId.values()) {
        g.ladder = formatLadder(bestLadder(g.entries.map((e: any) => `${e.provider}|${e.model}`)));
        const om = live.get(g.id);
        // Display id: the org/model form when any source has one, minus :free/-free suffixes.
        const withOrg = [om?.id, ...g.entries.map(e => e.model)].find(x => typeof x === 'string' && x.includes('/'));
        g.id = withOrg ? withOrg.replace(/:[a-z0-9-]+$/i, '').replace(/-free$/i, '') : g.id;
        const catParams = _max(g.entries.map(e => e.params));
        const fromCat = parseParamsB('', g.id);
        if (om) {
            g.live = true;
            const sp: string[] = Array.isArray(om.supported_parameters) ? om.supported_parameters : [];
            const p = parseParamsB(om.description ?? '', om.id);
            // Largest context of any listing (e.g. a :free variant offering 1M vs 262K paid).
            g.contextK = liveCtx.has(canonicalModelId(om.id)) ? Math.round(liveCtx.get(canonicalModelId(om.id))! / 1000) : _max(g.entries.map(e => e.contextK));
            g.tools    = sp.includes('tools');
            g.thinking = sp.includes('reasoning') || sp.includes('include_reasoning');
            // A `created` outside Date's range (or Infinity, from JSON 1e400) threw in toISOString() and ended the whole ranking (codex R260).
            const _d = typeof om.created === 'number' ? new Date(om.created * 1000) : null;
            g.released = _d && Number.isFinite(_d.getTime()) ? _d.toISOString().slice(0, 7) : _mode(g.entries.map(e => e.released));
            g.paramsB  = p.total ?? catParams ?? fromCat.total;
            g.activeB  = p.active ?? fromCat.active;
            const aa = om.benchmarks?.artificial_analysis;
            if (aa && typeof aa.intelligence_index === 'number')
                g.aa = { intelligence: aa.intelligence_index, coding: aa.coding_index ?? null, agentic: aa.agentic_index ?? null };
        } else {
            g.contextK = _max(g.entries.map(e => e.contextK));
            g.tools    = g.entries.some(e => e.tools);
            g.thinking = g.entries.some(e => e.thinking);
            g.released = _mode(g.entries.map(e => e.released));
            g.paramsB  = catParams ?? fromCat.total;
            g.activeB  = fromCat.active;
        }
    }
    return [...byId.values()];
}

// Release month "YYYY-MM" descending; groups without a date go last.

export function sortModelRankGroupsNewestFirst(groups: ModelRankGroup[]): ModelRankGroup[] {
    return [...groups].sort((a, b) => (b.released ?? '').localeCompare(a.released ?? ''));
}

