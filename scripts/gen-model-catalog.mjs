#!/usr/bin/env node
// docs/models/catalog.md + docs/models/default-priority.md -> models/model-catalog.generated.ts (the data config.ts reads).
// The two markdown files are the source: edit them, then `npm run models:build`. `--check` fails when the generated file is stale (a test runs it).
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = join(ROOT, 'models/model-catalog.generated.ts');
const unesc = (t) => t.replace(/&#123;/g, '{').replace(/&#124;/g, '|').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
const COLUMNS = ['Model', 'Name', 'Released', 'Context', 'Params', 'Input', 'Tools', 'Thinking', 'Limits', 'Notes'];
const MEDIA = new Set(['text', 'image']);

export function parseCatalog(md) {
    const out = [], seen = new Set();
    let provider = null, header = false;
    md.split('\n').forEach((line, i) => {
        const at = `catalog.md:${i + 1}`;
        const h = /^## .*\(`([a-z0-9-]+)`\)\s*$/.exec(line);
        if (h) { provider = h[1]; header = false; return; }
        if (!line.startsWith('|')) return;
        if (!provider) throw new Error(`${at}: a table row before any "## Name (\`provider\`)" heading`);
        const cells = line.replace(/^\|/, '').replace(/\|\s*$/, '').split('|').map(c => c.trim());
        if (!header) {
            if (cells.join('|') !== COLUMNS.join('|')) throw new Error(`${at}: the table header must be: ${COLUMNS.join(' | ')}`);
            header = true; return;
        }
        if (/^-+$/.test(cells[0])) return;
        if (cells.length !== COLUMNS.length) throw new Error(`${at}: ${cells.length} cells, expected ${COLUMNS.length} (a "|" inside a cell is written &#124;)`);
        const [model, name, released, ctx, params, input, tools, thinking, limits, note] = cells;
        const id = /^`([^`]+)`$/.exec(model)?.[1];
        if (!id) throw new Error(`${at}: the model id must be in backticks`);
        if (!/^\d{4}-\d{2}$/.test(released)) throw new Error(`${at}: Released must be YYYY-MM, got "${released}"`);
        if (!/^\d+$/.test(ctx)) throw new Error(`${at}: Context must be a whole number of thousands of tokens, got "${ctx}"`);
        if (params !== '—' && !/^\d+(\.\d+)?$/.test(params)) throw new Error(`${at}: Params must be a number or —, got "${params}"`);
        const media = input.split(',').map(s => s.trim());
        if (!media.length || media.some(m => !MEDIA.has(m))) throw new Error(`${at}: Input must be a list of text, image; got "${input}"`);
        for (const [k, v] of [['Tools', tools], ['Thinking', thinking]]) if (v !== 'yes' && v !== 'no') throw new Error(`${at}: ${k} must be yes or no, got "${v}"`);
        const e = { provider, model: id, label: unesc(name), released, contextK: Number(ctx), params: params === '—' ? null : Number(params), media, tools: tools === 'yes', thinking: thinking === 'yes' };
        if (limits !== '—') for (const part of limits.split(';').map(s => s.trim())) {
            let m;
            if ((m = /^(\d+) requests\/min$/.exec(part))) e.rpm = Number(m[1]);
            else if ((m = /^(\d+) requests\/day$/.exec(part))) e.rpd = Number(m[1]);
            else if ((m = /^cooldown (\d+) ms$/.exec(part))) e.cooldownMs = Number(m[1]);
            else throw new Error(`${at}: Limits has "${part}"; allowed: "N requests/min", "N requests/day", "cooldown N ms", separated by ";", or —`);
        }
        e.note = unesc(note);
        const key = `${provider}|${id}`;
        if (seen.has(key)) throw new Error(`${at}: ${key} is listed twice`);
        seen.add(key); out.push(e);
    });
    if (!out.length) throw new Error('catalog.md: no models found');
    return out;
}

export function parseDefaultList(md, catalog) {
    const known = new Set(catalog.map(e => `${e.provider}|${e.model}`));
    const out = [];
    let inOrder = false;
    md.split('\n').forEach((line, i) => {
        if (/^## /.test(line)) { inOrder = /^## Order\s*$/.test(line); return; }
        if (!inOrder || !line.trim()) return;
        const m = /^(\d+)\. `([^`|]+\|[^`]+)`(?: — .*)?$/.exec(line);
        if (!m) throw new Error(`default-priority.md:${i + 1}: expected "N. \`provider|model\` — reason", got "${line.slice(0, 80)}"`);
        if (Number(m[1]) !== out.length + 1) throw new Error(`default-priority.md:${i + 1}: numbered ${m[1]}, expected ${out.length + 1}`);
        if (!known.has(m[2])) throw new Error(`default-priority.md:${i + 1}: ${m[2]} is not in the catalog`);
        if (out.includes(m[2])) throw new Error(`default-priority.md:${i + 1}: ${m[2]} is listed twice`);
        out.push(m[2]);
    });
    if (!out.length) throw new Error('default-priority.md: no "## Order" list found');
    return out;
}

export function generate(root = ROOT) {
    const catalog = parseCatalog(readFileSync(join(root, 'docs/models/catalog.md'), 'utf8'));
    const list = parseDefaultList(readFileSync(join(root, 'docs/models/default-priority.md'), 'utf8'), catalog);
    return `// Generated by scripts/gen-model-catalog.mjs from docs/models/catalog.md and docs/models/default-priority.md. Do not edit: change those files and run \`npm run models:build\`.
export interface CatalogEntry { provider: string; model: string; label: string; released: string; contextK: number; params: number | null; media: string[]; tools: boolean; thinking: boolean; rpm?: number; rpd?: number; cooldownMs?: number; note: string }

export const MODEL_CATALOG_DATA: CatalogEntry[] = [
${catalog.map(e => '    ' + JSON.stringify(e) + ',').join('\n')}
];

export const DEFAULT_MAIN_MODELS_DATA: string[] = [
${list.map(s => '    ' + JSON.stringify(s) + ',').join('\n')}
];
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    const text = generate();
    if (process.argv.includes('--check')) {
        let have = ''; try { have = readFileSync(OUT, 'utf8'); } catch { /* missing */ }
        if (have !== text) { console.error('models/model-catalog.generated.ts is out of date with docs/models/*.md: run `npm run models:build`'); process.exit(1); }
        console.log('models/model-catalog.generated.ts is up to date');
    } else { writeFileSync(OUT, text); console.log(`wrote ${OUT}`); }
}
