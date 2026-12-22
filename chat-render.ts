// chat-render.js — FreeGent: markdown rendering, message UI, sequence graph
// Depends on: config.js, state.js (mainAgentRole).
import { updateInputModelBtn } from './settings-ui.js';
import { mainAgentRole } from './state.js';
import { type RenderAdapter } from './render-adapter.js';
import { _stripTerminal } from './turn-protocol.js';
import { escapeHtml } from './html-escape.js';
import { getPrivacyLevel, isLocalAddress, sandboxCspMeta } from './privacy.js';
import { friendlyLabel } from './step-label.js';
import { requestKeeper, trimKeptRequest, trimStepText } from './request-trim.js';

// ── Media rendering helpers ────────────────────────────────────────────────

// Render SVG text as a sandboxed iframe with srcdoc.
// <object> blob URLs are often blocked by CSP (object-src 'none' is a common default).
// The iframe forces SVG to fill 100% of its box; aspect-ratio keeps proportions correct.
// The SVG is the model's text, put into the page as HTML, so it is not trusted: the frame gets an empty sandbox (no scripts at all,
// no same-origin), and a <script>, onload= or foreignObject payload does nothing. An SVG image has no use for scripts; its own
// animation (SMIL, CSS) still runs. (The artifact preview tab is different on purpose: it exists to run what the agent builds.)
function _makeSvgObject(svgText: any) {
    const wm = svgText.match(/<svg[^>]*\bwidth="([\d.]+)"/i);
    const hm = svgText.match(/<svg[^>]*\bheight="([\d.]+)"/i);
    const vb = svgText.match(/\bviewBox="[-\d.]+\s+[-\d.]+\s+([\d.]+)\s+([\d.]+)"/i);
    const w  = parseFloat(wm?.[1] ?? vb?.[1] ?? '0') || 400;
    const h  = parseFloat(hm?.[1] ?? vb?.[2] ?? '0') || 400;
    const iframe = document.createElement('iframe');
    iframe.title = 'SVG image';
    iframe.setAttribute('sandbox', '');
    iframe.style.cssText = `display:block;width:min(100%,${w}px);aspect-ratio:${w}/${h};border:none;border-radius:6px;margin:6px 0;`;
    // At the Local level the frame's own requests are limited like the code sandbox's: an <image href="https://…"> in a model's SVG is a request out (review of de2c857).
    iframe.srcdoc = `<!DOCTYPE html><html><head>${sandboxCspMeta()}<style>*{margin:0;padding:0}html,body{width:100%;height:100%;overflow:hidden}svg{width:100%!important;height:100%!important;display:block;}</style></head><body>${svgText}</body></html>`;
    return iframe;
}

// Route a data-URI or SVG text to the right element type.
// Models sometimes line-wrap base64 strings; strip all whitespace before decoding.
function _makeMediaEl(src: any, alt = '') {
    const cleanSrc = src.replace(/\s/g, '');
    if (/^data:image\/svg\+xml/i.test(cleanSrc)) {
        try {
            let svgText: string;
            if (/^data:image\/svg\+xml;base64,/i.test(cleanSrc)) {
                svgText = atob(cleanSrc.replace(/^data:image\/svg\+xml;base64,/i, ''));
            } else {
                // URL-encoded form: data:image/svg+xml,... or data:image/svg+xml;charset=utf-8,...
                svgText = decodeURIComponent(cleanSrc.replace(/^data:image\/svg\+xml[^,]*,/i, ''));
            }
            return _makeSvgObject(svgText);
        } catch (e: any) {
            const div = document.createElement('div');
            div.className = 'chat-media-img';
            div.style.cssText = 'padding:8px;color:var(--text-muted,#888);font-size:0.85em;';
            div.textContent = `[SVG decode error: ${e.message}]`;
            return div;
        }
    }
    const img = document.createElement('img');
    img.src = cleanSrc; img.alt = alt; img.className = 'chat-media-img';
    img.onerror = () => {
        const div = document.createElement('div');
        div.className = 'chat-media-img';
        div.style.cssText = 'padding:8px;color:var(--text-muted,#888);font-size:0.85em;';
        div.textContent = `[Image failed to load${alt ? ': ' + alt : ''}]`;
        img.replaceWith(div);
    };
    return img;
}

// Module-level store: renderMarkdown() writes, processImgSlots() reads+clears.
let _mdImgStore: { src?: string; alt?: string; rawSvg?: string }[] = [];

// After setting container.innerHTML = renderMarkdown(...), call this to materialise
// the placeholder <div>s into real media elements.  Also catches any data-URI <img>s
// that marked happened to pass through unchanged.
export function processImgSlots(container: any): void {
    const store = _mdImgStore;
    _mdImgStore = [];
    container.querySelectorAll('div.md-img-slot[data-slot]').forEach((div: any) => {
        const e = store[+div.dataset.slot];
        if (!e) return;
        if (e.rawSvg) {
            div.replaceWith(_makeSvgObject(e.rawSvg));
        } else {
            div.replaceWith(_makeMediaEl(e.src, e.alt));
        }
    });
    // Belt-and-suspenders: catch any SVG/raster imgs marked may have rendered directly
    container.querySelectorAll('img[src^="data:image/"]').forEach((img: any) => {
        img.replaceWith(_makeMediaEl(img.src, img.alt));
    });
    // Wrap any bare <svg> elements that marked passed through as DOM nodes
    container.querySelectorAll('svg').forEach((svgEl: any) => {
        if (!svgEl.closest('iframe')) svgEl.replaceWith(_makeSvgObject(svgEl.outerHTML));
    });
    // Resolve workspace filenames: model wrote ![alt](filename.svg) → marked → <img src="filename.svg">
    // If the filename exists in _pyodideImageStore, replace with the real image.
    container.querySelectorAll('img').forEach((img: any) => {
        const src = img.getAttribute('src') || '';
        if (!src || src.startsWith('data:') || /^https?:\/\/|^\/\//.test(src)) return;
        const stored = _pyodideImageStore?.[src];
        if (!stored) return;
        if (typeof stored === 'object' && stored.type === 'svg') {
            img.replaceWith(_makeSvgObject(stored.content));
        } else {
            const dataUrl = typeof stored === 'string' ? stored : stored.dataUrl || '';
            img.replaceWith(_makeMediaEl(dataUrl, img.alt));
        }
    });
}

// Regex for strings that look like workspace file paths (with a meaningful extension).
// Matches bare filenames (game.html) and relative paths (src/index.ts, data/out.json).
// Deliberately conservative: no spaces, no absolute paths, no URLs.
const _FILE_PATH_RE = /^[\w][\w\-.]*(?:\/[\w\-.]+)*\.(html?|svg|js|ts|jsx|tsx|json|md|txt|py|css|csv|yaml|yml|toml|xml|ini|png|jpe?g|gif|webp|bmp|avif|pdf|docx|xlsx|xls|ods|odt|odp|pptx|mp3|wav|ogg|opus|m4a|flac|aac|mp4|m4v|webm|mov)$/i;

// Regex for absolute /workspace/... paths the model may write without backticks.
// Captures the portion after the /workspace/ prefix as the relative workspace path.
const _WS_PATH_RE = /\/workspace\/([\w][\w\-.]*(?:\/[\w\-.]+)*\.(?:html?|svg|js|ts|jsx|tsx|json|md|txt|py|css|csv|yaml|yml|toml|xml|ini|png|jpe?g|gif|webp|bmp|avif|pdf|docx|xlsx|xls|ods|odt|odp|pptx|mp3|wav|ogg|opus|m4a|flac|aac|mp4|m4v|webm|mov))/gi;

// Build an anchor element that opens a workspace file in a tab.
function _makeFileLink(displayText: string, filePath: string): HTMLAnchorElement {
    const a = document.createElement('a');
    a.href = '#';
    a.className = 'file-link';
    a.title = `Open ${filePath}`;
    a.textContent = displayText;
    a.onclick = async (e: MouseEvent) => {
        e.preventDefault();
        // HTML and SVG render natively in an iframe — open them directly in the artifact preview.
        if (/\.(html?|svg)$/i.test(filePath)) {
            try {
                const content = await agentReadFile?.(filePath);
                if (content != null) { openArtifactTab?.(filePath, content); return; }
            } catch {}
        }
        openFileTab?.(filePath);
    };
    return a;
}

// After renderMarkdown + processImgSlots, scan inline <code> elements for file paths and
// scan plain text nodes for absolute /workspace/... paths, then wrap them in clickable
// links that open the file in a tab (same behaviour as the Projects tab).
export function processFileLinks(container: any): void {
    // 1. Inline <code> elements: relative paths (existing behaviour) + /workspace/... absolute paths
    container.querySelectorAll('code').forEach((codeEl: HTMLElement) => {
        if (codeEl.closest('pre') || codeEl.closest('a')) return; // skip blocks & already-linked
        const text = codeEl.textContent?.trim() ?? '';
        // Strip optional leading /workspace/ prefix for absolute workspace paths
        const wsMatch = text.match(/^\/workspace\/([\w][\w\-.]*(?:\/[\w\-.]+)*\.(?:html?|svg|js|ts|jsx|tsx|json|md|txt|py|css|csv|yaml|yml|toml|xml|ini|png|jpe?g|gif|webp|bmp|avif|pdf|docx|xlsx|xls|ods|odt|odp|pptx|mp3|wav|ogg|opus|m4a|flac|aac|mp4|m4v|webm|mov))$/i);
        const filePath = wsMatch ? wsMatch[1] : (_FILE_PATH_RE.test(text) ? text : null);
        if (!filePath) return;

        const a = _makeFileLink(text, filePath);
        codeEl.parentNode!.insertBefore(a, codeEl);
        a.textContent = '';   // _makeFileLink sets textContent as label; clear before wrapping the <code> el
        a.appendChild(codeEl);
    });

    // 2. Plain text nodes: linkify bare /workspace/... references not already in <code> or <a>
    const _walkTextNodes = (node: Node) => {
        if (node.nodeType === Node.ELEMENT_NODE) {
            const el = node as Element;
            if (el.tagName === 'A' || el.tagName === 'PRE' || el.tagName === 'CODE') return;
            Array.from(node.childNodes).forEach(_walkTextNodes);
        } else if (node.nodeType === Node.TEXT_NODE) {
            const text = node.textContent ?? '';
            if (!text.includes('/workspace/')) return;
            _WS_PATH_RE.lastIndex = 0;
            const parts: (string | HTMLAnchorElement)[] = [];
            let last = 0, m: RegExpExecArray | null;
            while ((m = _WS_PATH_RE.exec(text)) !== null) {
                if (m.index > last) parts.push(text.slice(last, m.index));
                parts.push(_makeFileLink(m[0], m[1]));
                last = m.index + m[0].length;
            }
            if (!parts.length) return;
            if (last < text.length) parts.push(text.slice(last));
            const frag = document.createDocumentFragment();
            parts.forEach(p => frag.appendChild(typeof p === 'string' ? document.createTextNode(p) : p));
            node.parentNode?.replaceChild(frag, node);
        }
    };
    _walkTextNodes(container);

    // 3. Workspace hrefs: intercept <a href="/workspace/..."> links produced by the markdown
    //    renderer (e.g. [file.html](/workspace/file.html)). These would navigate the browser to
    //    a URL that isn't served, breaking mobile where a new tab opens to a 404. Rewire them
    //    to the same in-app handler used by _makeFileLink so tapping works on mobile.
    (container.querySelectorAll('a[href]') as NodeListOf<HTMLAnchorElement>).forEach((a) => {
        const filePath = _workspacePathFromHref(a.getAttribute('href') ?? '');
        if (!filePath) return;
        a.setAttribute('href', '#');
        a.removeAttribute('target');
        a.removeAttribute('rel');
        a.classList.add('file-link');
        a.title = `Open ${filePath}`;
        a.onclick = async (e: MouseEvent) => {
            e.preventDefault();
            if (/\.(html?|svg)$/i.test(filePath)) {
                try {
                    const content = await agentReadFile?.(filePath);
                    if (content != null) { openArtifactTab?.(filePath, content); return; }
                } catch {}
            }
            openFileTab?.(filePath);
        };
    });
}

// The workspace file a Markdown link points at: "/workspace/x.md" or a plain relative path, as the renderer percent-encodes it
// (spaces, accents, any letter written as %xx), so the target is decoded before it is matched (codex 372/373). Links with a
// scheme, protocol-relative or fragment-only hrefs, and paths with ".." are not workspace files.
const _WS_LINK_EXT = /\.(?:html?|svg|js|ts|jsx|tsx|json|md|txt|py|css|csv|yaml|yml|toml|xml|ini|png|jpe?g|gif|webp|bmp|avif|pdf|docx|xlsx|xls|ods|odt|odp|pptx|mp3|wav|ogg|opus|m4a|flac|aac|mp4|m4v|webm|mov)$/i;
export function _workspacePathFromHref(href: string): string | null {
    let h = href.trim();
    if (!h || h.startsWith('#') || h.startsWith('//') || /^[a-z][a-z0-9+.-]*:/i.test(h)) return null;
    h = h.replace(/[?#].*$/, '');
    try { h = decodeURIComponent(h); } catch { return null; }
    if (/^[a-z][a-z0-9+.-]*:/i.test(h)) return null;   // a scheme written as %xx (%6aavascript:) is still a scheme (hermes review §68)
    h = h.replace(/^\/workspace\//, '').replace(/^\.\//, '');
    if (!h || h.startsWith('/') || h.split('/').some(seg => seg === '..' || seg === '') || !_WS_LINK_EXT.test(h)) return null;
    return h;
}

// Render tool output text, substituting [IMAGE:name] markers with media elements.
function _renderOutputText(pre: any, text: any) {
    pre.innerHTML = '';
    if (!text) return;
    const parts = text.split(/(\[IMAGE:[^\]]+\])/);
    for (const part of parts) {
        const m = part.match(/^\[IMAGE:([^\]]+)\]$/);
        const stored = m ? _pyodideImageStore?.[m[1]] : null;
        if (stored) {
            if (typeof stored === 'object' && stored.type === 'svg') {
                pre.appendChild(_makeSvgObject(stored.content));
            } else {
                pre.appendChild(_makeMediaEl(typeof stored === 'string' ? stored : stored.dataUrl, m[1]));
            }
        } else {
            pre.appendChild(document.createTextNode(part));
        }
    }
}

// SVG element tag names that may appear as leaked fragments after a truncated data-URI SVG.
const _SVG_TAGS = 'g|path|circle|ellipse|rect|line|polygon|polyline|text|tspan|defs|' +
    'animate|animateTransform|animateMotion|use|symbol|linearGradient|radialGradient|' +
    'stop|clipPath|mask|filter|foreignObject|image|title|desc';
// Matches a run of SVG XML fragments: comments + SVG open/close/self-closing tags.
const _SVG_FRAG_RE = new RegExp(
    '^((?:\\s|<!--[\\s\\S]*?-->|</?(?:' + _SVG_TAGS + ')[^>]*\\/?>)*)',
    'i'
);

// KaTeX and highlight.js (about 120 KB gzipped together) are fetched when a chat first needs them, not at every start.
const _vendorLoads = new Map<string, Promise<void>>();
const _canLoadVendor = (): boolean => typeof document !== 'undefined' && !(window as any)._fgHeadless;
function _loadVendor(src: string): Promise<void> {
    let load = _vendorLoads.get(src);
    if (!load) {
        load = new Promise<void>((resolve, reject) => {
            const el = document.createElement('script');
            el.src = src;
            el.onload = () => resolve();
            el.onerror = () => { el.remove(); _vendorLoads.delete(src); reject(new Error(`could not load ${src}`)); };   // the next message tries again
            document.head.appendChild(el);
        });
        _vendorLoads.set(src, load);
    }
    return load;
}

/** One formula as HTML. Before KaTeX has arrived: the source as written, marked so that it is typeset in place when it does. */
function _mathHtml(source: string, expr: string, display: boolean): string {
    if (typeof katex !== 'undefined') return katex.renderToString(expr, { displayMode: display, throwOnError: false });
    _loadVendor('vendor/katex/katex.min.js').then(() => {
        document.querySelectorAll<HTMLElement>('.fg-math-pending').forEach(el => {
            try { el.outerHTML = katex.renderToString(el.dataset.tex ?? '', { displayMode: el.dataset.display === '1', throwOnError: false }); } catch {}
        });
    }).catch(e => console.warn('[chat] math is shown as written:', e.message));
    return `<span class="fg-math-pending" data-display="${display ? 1 : 0}" data-tex="${escapeHtml(expr)}">${escapeHtml(source)}</span>`;
}

export function renderMarkdown(text: any): any {
    _mdImgStore = [];

    // Code is literal: fenced blocks and inline code are set aside while math, image and SVG markup are turned into placeholders,
    // and put back before marked sees the text. Otherwise an SVG or `$$x$$` shown as source was replaced by its rendering or by
    // an internal slot (codex 377/379/381).
    const _codeParts: string[] = [];
    // The slots carry a token that is not in the text, so a literal "%%FWCODE0%%" the author wrote stays literal (it was deleted or rebound to a snippet: Z016).
    const _src: string = typeof text === 'string' ? text : String(text ?? '');
    let _nonce = '';
    do { _nonce = Math.random().toString(36).slice(2, 8); } while (_src.includes(_nonce));
    {
        let s: string = _src;
        s = s.replace(/(^|\n)(([ \t]{0,3})(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]{0,3}\4[`~]*[ \t]*(?=\n|$)|$))/g, (_m, nl, block) => `${nl}%%FWCODE${_nonce}_${_codeParts.push(block) - 1}%%`);
        // Indented code: a run of 4-space/tab lines after a blank line (or the start), not inside a list item's continuation.
        s = s.replace(/(^|\n[ \t]*\n)((?:(?: {4}|\t)[^\n]*(?:\n|$)(?:[ \t]*\n(?=(?: {4}|\t)))*)+)/g, (_m, pre, block) => `${pre}%%FWCODE${_nonce}_${_codeParts.push(block.replace(/\n+$/, '')) - 1}%%${/\n$/.test(block) ? '\n' : ''}`);
        // Inline code spans may run over line ends, but not over a blank line (CommonMark): pair each backtick run with the next
        // run of the same length.
        {
            let out = '', i = 0;
            while (i < s.length) {
                if (s[i] !== '`') { out += s[i++]; continue; }
                let j = i; while (s[j] === '`') j++;
                const run = s.slice(i, j);
                let k = j, end = -1;
                while (k < s.length) {
                    const q = s.indexOf('`', k);
                    if (q < 0) break;
                    let r = q; while (s[r] === '`') r++;
                    if (r - q === run.length) { end = r; break; }
                    k = r;
                }
                if (end < 0 || /\n[ \t]*\n/.test(s.slice(j, end))) { out += run; i = j; continue; }
                out += `%%FWCODE${_nonce}_${_codeParts.push(s.slice(i, end)) - 1}%%`; i = end;
            }
            s = out;
        }
        text = s;
    }
    const _restoreCode = (t: string): string => t.replace(new RegExp(`%%FWCODE${_nonce}_(\\d+)%%`, 'g'), (_, i) => _codeParts[+i] ?? '');

    // Step 0: Pre-render math expressions before marked.parse so that $$ / \( delimiters
    // are not escaped as text.  Rendered HTML is stashed and restored after DOMPurify.
    const _mathParts: string[] = [];
    if (typeof katex !== 'undefined' || _canLoadVendor()) {
        let s: string = typeof text === 'string' ? text : String(text ?? '');
        const math = (source: string, expr: string, display: boolean): string => {
            try {
                const html = _mathHtml(source, expr.trim(), display);
                const [tag, cls] = display ? ['div', 'fg-math-block'] : ['span', 'fg-math-inline'];
                return `<${tag} class="${cls}">%%FWMATH${_nonce}_${_mathParts.push(html) - 1}%%</${tag}>`;
            } catch { return source; }
        };
        s = s.replace(/\$\$([\s\S]+?)\$\$/g, (m, expr) => math(m, expr, true));    // block: $$...$$ (display equations)
        s = s.replace(/\\\[([\s\S]+?)\\\]/g, (m, expr) => math(m, expr, true));    // block: \[...\]
        s = s.replace(/\\\(([\s\S]+?)\\\)/g, (m, expr) => math(m, expr, false));   // inline: \(...\)
        text = s;
    }

    // Step 1: Replace data-URI <img> tags with short indexed placeholders.
    // Very long base64 src attributes cause marked's HTML-block regex to silently fail,
    // leaving the raw tag as visible text.  The <div class="md-img-slot"> placeholder is
    // a block element marked always passes through; processImgSlots() resolves it later.
    let preprocessed: string = text.replace(
        /<img\s[^>]*src="(data:[^"]+)"[^>]*\/?>/gi,
        (match: any, src: any) => {
            const alt = (match.match(/\balt="([^"]*)"/) || [])[1] || '';
            return `<div class="md-img-slot" data-slot="${_mdImgStore.push({src, alt}) - 1}"></div>`;
        }
    );

    // Step 1b: Replace markdown ![alt](data:...) image syntax before marked processes it.
    // marked can silently drop or mangle very long data URIs in link/image syntax.
    preprocessed = preprocessed.replace(
        /!\[([^\]]*)\]\((data:[^)\s]+)\)/g,
        (_, alt, src) => `<div class="md-img-slot" data-slot="${_mdImgStore.push({src: src.replace(/\s/g, ''), alt}) - 1}"></div>`
    );

    // Step 1c: Replace [IMAGE:key] markers so models can re-embed tool-generated images.
    preprocessed = preprocessed.replace(
        /\[IMAGE:([^\]]+)\]/g,
        (_, key) => {
            const stored = _pyodideImageStore?.[key];
            if (!stored) return `[IMAGE:${key}]`;
            const entry = (typeof stored === 'object' && stored.type === 'svg')
                ? { rawSvg: stored.content }
                : { src: typeof stored === 'string' ? stored : stored.dataUrl, alt: key };
            return `<div class="md-img-slot" data-slot="${_mdImgStore.push(entry) - 1}"></div>`;
        }
    );

    // Step 2: Replace bare <svg>...</svg> blocks with placeholders.
    // Models sometimes output SVG markup directly rather than as a data URI.
    preprocessed = preprocessed.replace(
        /<svg\b[^>]*>[\s\S]*?<\/svg>/gi,
        match => `<div class="md-img-slot" data-slot="${_mdImgStore.push({rawSvg: match}) - 1}"></div>`
    );

    // Step 3: Fix truncated SVG data URIs.
    // Models occasionally base64-encode only the beginning of the SVG and then continue
    // writing the remaining XML as plain text.  Detect this by checking if the decoded SVG
    // is missing </svg>, then pull in the leaked SVG element fragments that follow the slot
    // and reconstruct a complete SVG.
    for (let i = 0; i < _mdImgStore.length; i++) {
        const e = _mdImgStore[i];
        if (e.rawSvg || !/^data:image\/svg\+xml;base64,/i.test((e.src || '').trim())) continue;
        let svgText: string;
        try {
            svgText = atob((e.src as string).replace(/^data:image\/svg\+xml;base64,/i, '').replace(/\s/g, ''));
        } catch { continue; }
        if (/<\/svg>/i.test(svgText)) continue; // Complete — no fix needed

        const placeholder = `<div class="md-img-slot" data-slot="${i}"></div>`;
        const idx = preprocessed.indexOf(placeholder);
        if (idx < 0) continue;
        const after = preprocessed.slice(idx + placeholder.length);
        const m = after.match(_SVG_FRAG_RE);
        if (!m || !m[1].trim()) continue;

        const leaked = m[1];
        const hasClose = /<\/svg>/i.test(leaked);
        _mdImgStore[i] = { rawSvg: svgText + leaked + (hasClose ? '' : '\n</svg>') };
        preprocessed = preprocessed.slice(0, idx + placeholder.length) + after.slice(leaked.length);
    }

    preprocessed = _restoreCode(preprocessed);
    if (typeof marked !== 'undefined' && marked) {
        try {
            const raw = marked.parse(preprocessed, { gfm: true, breaks: true });
            // Sanitize before setting innerHTML — DOMPurify strips injected scripts and
            // event handlers while preserving benign HTML. ADD_ATTR keeps target="_blank"
            // that the replace below adds. Falls back to HTML-escaped text if DOMPurify absent.
            // A remote image would be fetched by the browser itself, which the fetch guard cannot see: its address, and the query of the URL, go to a public host, and a model that has read untrusted text can
            // write chat content into that URL (codex R912). At every level such an image becomes a chip that says so; a click loads it, except at Local privacy.
            if (typeof DOMPurify !== 'undefined') DOMPurify.addHook?.('afterSanitizeAttributes', _holdRemoteMedia);
            // Message HTML cannot carry an event handler of ours: a data-on* attribute is run by inline-actions.ts as a call of a global function of the app, and DOMPurify lets data-* through.
            // Nor the marker of a held image or its chip's fields: only the hook above and _remoteImageChips set them.
            const _dropActions = (_node: any, data: any) => { if (/^data-(on|fg-remote|remote-src|alt$)/i.test(String(data?.attrName ?? ''))) data.keepAttr = false; };
            if (typeof DOMPurify !== 'undefined') DOMPurify.addHook?.('uponSanitizeAttribute', _dropActions);
            // data-tab-name marks the step panes the saved copy may trim (request-trim.ts): message HTML cannot carry it (Z015).
            let html: string;
            try {
                html = (typeof DOMPurify !== 'undefined')
                    ? DOMPurify.sanitize(raw, { ADD_ATTR: ['target'], FORBID_ATTR: ['data-tab-name'] })
                    : escapeHtml(raw);
            } finally { if (typeof DOMPurify !== 'undefined') { DOMPurify.removeHook?.('afterSanitizeAttributes'); DOMPurify.removeHook?.('uponSanitizeAttribute'); } }
            if (html.includes('data-fg-remote')) html = _remoteImageChips(html);
            // Every link opens in a new tab without the opener, whatever order DOMPurify left its attributes in (target before href used to miss the rel).
            html = html.replace(/<a(\s(?:"[^"]*"|'[^']*'|[^>"'])*)?>/gi, (_m: string, attrs = '') => `<a${String(attrs).replace(/\s(?:target|rel)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')} target="_blank" rel="noopener noreferrer">`);
            // Restore pre-rendered math (%%FWMATH0%% placeholders survive DOMPurify as text)
            if (_mathParts.length) {
                html = html.replace(new RegExp(`%%FWMATH${_nonce}_(\\d+)%%`, 'g'), (_, i) => _mathParts[+i] ?? '');
            }
            return html;
        } catch {}
    }
    // Fallback: escape everything but preserve our short placeholder divs
    return preprocessed
        .split(/(<div class="md-img-slot" data-slot="\d+"><\/div>)/g)   // exactly what is emitted above: any other attribute is the author's, and is escaped
        .map(chunk => /^<div class="md-img-slot" data-slot="\d+"><\/div>$/.test(chunk) ? chunk :
            escapeHtml(chunk)
                 .replace(/\*\*(.*?)\*\*/g, '<strong>$1</strong>')
                 .replace(/`([^`]+)`/g, '<code>$1</code>')
                 .replace(/\n/g, '<br>'))
        .join('');
}

/** The public address `u` names as the browser reads it, or '' when it is not one. Tabs and newlines inside the URL and leading control characters or spaces go, and https:host (no slashes) from an http page is still the host.
 *  The page may be http or https: against an https page `http:host/p.png` is the remote host, against an http page it is a path on this one, so both bases are tried (the page's own first: it is the one that applies). */
export function _remoteUrl(u: string): string {
    const t = u.replace(/[\t\n\r]/g, '').replace(/^[\0-\x20]+/, '');
    let page = 'http:'; try { if (location.protocol === 'https:') page = 'https:'; } catch { /* no page */ }
    for (const b of [`${page}//x`, 'http://x', 'https://x']) { const p = new URL(t, b); if ((p.protocol === 'http:' || p.protocol === 'https:') && !isLocalAddress(p.hostname)) return p.href; }
    return '';
}

/** DOMPurify's afterSanitizeAttributes hook: a remote <img> keeps its address in data-fg-remote (see _remoteImageChips), then everything remote is dropped as in _dropRemoteMedia. */
export function _holdRemoteMedia(node: any): void {
    if (node.nodeName === 'IMG') {
        const first = node.getAttribute('src') || String(node.getAttribute('srcset') ?? '').split(',')[0].trim().split(/\s+/)[0];
        let url = ''; try { url = first ? _remoteUrl(first) : ''; } catch { /* unparsable: dropped below, no chip */ }
        if (url) node.setAttribute('data-fg-remote', url);
    }
    _dropRemoteMedia(node);
}

/** The text a held image's chip shows on hover: what the policy does, and the request a click would send. */
export function _remoteImageTitle(url: string, level: string): string {
    let host = ''; try { host = new URL(url).host; } catch { /* shown as is */ }
    const sent = `The request: GET ${url}\nIt goes from your browser to ${host || 'that host'}, which sees your IP address, the time and everything in that address, including any text after the "?".`;
    return level === 'local'
        ? `Remote image blocked. Privacy level Local: images from public hosts are never loaded, so nothing is sent.\n${sent.replace('The request:', 'Loading it would send:')}`
        : `Remote image not loaded. FreeGent does not fetch images from other hosts until you click: a model that has read an untrusted page or file can write your chat into the address of an image.\n${sent}\nClick to load it.`;
}

/** The sanitized HTML with every held <img data-fg-remote> replaced by a chip: a button that loads it (loadRemoteImage in inline-actions.ts), at Local privacy a label that cannot. */
function _remoteImageChips(html: string): string {
    const t = document.createElement('template');
    t.innerHTML = html;   // inert: nothing is fetched
    const level = getPrivacyLevel();
    for (const img of Array.from(t.content.querySelectorAll('img[data-fg-remote]'))) {
        const url = img.getAttribute('data-fg-remote') ?? '';
        let host = ''; try { host = new URL(url).host; } catch { img.remove(); continue; }
        const alt = (img.getAttribute('alt') ?? '').slice(0, 80);
        const chip = document.createElement(level === 'local' ? 'span' : 'button');
        chip.className = 'fg-remote-img';
        chip.title = _remoteImageTitle(url, level);
        chip.textContent = `${level === 'local' ? 'Image blocked' : 'Load image'} · ${alt ? `${alt} · ` : ''}${host}`;
        if (level !== 'local') { chip.setAttribute('type', 'button'); chip.setAttribute('data-onclick', 'loadRemoteImage(this)'); chip.setAttribute('data-remote-src', url); chip.setAttribute('data-alt', alt); }
        img.replaceWith(chip);
    }
    return t.innerHTML;
}

export function _dropRemoteMedia(node: any): void {
    const isRemote = (u: string) => { try { return !!_remoteUrl(u); } catch { return true; } };
    for (const a of ['src', 'srcset', 'poster']) {
        const v = node.getAttribute?.(a);
        if (!v) continue;
        const urls = a === 'srcset' ? v.split(',').map((x: string) => x.trim().split(/\s+/)[0]) : [v.trim()];
        if (urls.some(isRemote)) node.removeAttribute(a);
    }
    // An inline style loads what its url(...) names (a background image) as surely as an <img> does (codex review of 8d0f00b).
    // A form this cannot judge (image-set(), @import, a backslash escape, a url( that does not close) goes with the attribute: a style
    // that a CSS parser reads as a remote image must not get past a regex (agy review of 55f34fc).
    const style = node.getAttribute?.('style') ?? '';
    // A comment is not read away: a string token holding "/*" would make a regex hide a url() the browser still loads. Any comment drops the style.
    if (style && (/image-set\s*\(|@import|\\|\/\*/i.test(style) || (style.match(/url\(/gi) ?? []).length !== [...style.matchAll(/url\(\s*(['"]?)[^'")]*\1\s*\)/gi)].length
        || [...style.matchAll(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi)].some(m => isRemote(m[2].trim())))) node.removeAttribute('style');
}

// Build a self-contained HTML page showing Python execution output.
// stdout lines that are [IMAGE:name] markers are resolved from _pyodideImageStore.
function _buildPyOutput({ stdout = '', stderr = '', exit_code = 0 } = {}) {
    let body: string = '';
    for (const line of (stdout || '').split('\n')) {
        const m = line.match(/^\[IMAGE:(.+)\]$/);
        if (m) {
            const stored = _pyodideImageStore?.[m[1]];
            if (stored) {
                if (typeof stored === 'object' && stored.type === 'svg') {
                    body += stored.content + '\n';
                } else {
                    const src = typeof stored === 'string' ? stored : stored.dataUrl;
                    body += `<img src="${src}" style="max-width:100%;margin:4px 0;display:block;">\n`;
                }
                continue;
            }
        }
        body += `<span class="out">${escapeHtml(line)}\n</span>`;
    }
    if (stderr) body += `<pre class="err">${escapeHtml(stderr)}</pre>`;
    if (exit_code) body += `<div class="exit">Exit: ${exit_code}</div>`;
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:Consolas,Monaco,monospace;font-size:13px;background:#1a1a1a;color:#d4d4d4;padding:12px}
.out{white-space:pre-wrap;display:block}
.err{color:#f48771;white-space:pre-wrap;margin-top:8px}
.exit{color:#808080;margin-top:8px;font-size:.85em}
img{max-width:100%;border-radius:4px;margin:4px 0}
svg{max-width:100%}
</style></head><body>${body || '<span class="out">(no output)</span>'}</body></html>`;
}

export function cleanResponse(text: any): any {
    return text
        .replace(/<think>[\s\S]*?<\/think>/gi, '')
        .replace(/<think>[\s\S]*/gi, '')          // unclosed <think> to EOT
        .replace(/<thinking>[\s\S]*?<\/thinking>/gi, '')
        .replace(/<thinking>[\s\S]*/gi, '')       // unclosed <thinking> to EOT
        .replace(/<thought>[\s\S]*?<\/thought>/gi, '')
        .replace(/<thought>[\s\S]*/gi, '')        // unclosed <thought> to EOT
        .replace(/(<\/think>|<\/thinking>|<\/thought>)\s*/gi, '')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

// ── Message helpers ────────────────────────────────────────────────────────

export function getMessagesEl(containerId: string | undefined = 'agent-messages'): HTMLElement | null { return document.getElementById(containerId); }

export function scrollBottom(el: any, threshold: number | undefined = 80): void {
    if (!el) return;
    // Follow when the reader was at the bottom BEFORE this content arrived: measured now, a table or code
    // block that lands in one chunk is already taller than the threshold and the view stayed put, on a phone
    // a whole screen above the answer. init.ts keeps el._fgPinned current from the scroll position; before the reader has scrolled at all it is
    // unset, which counts as pinned (a reply taller than the screen arrives before any scroll event exists).
    if (el._fgPinned !== false || el.scrollHeight - el.scrollTop - el.clientHeight < threshold)
        el.scrollTop = el.scrollHeight;
    // Keep jump-to-latest button state consistent after any programmatic scroll.
    // Via window: init.ts bridges it at the end of its DOMContentLoaded handler, and chat
    // restore renders before that — a bare `_updateScrollBtn?.()` throws ReferenceError then.
    window._updateScrollBtn?.();
}

// Clipboard writes are unavailable on HTTP LAN pages and older browsers.
// This fallback runs synchronously in the user's click gesture and restores focus.
export function copyChatText(text: string): Promise<void> {
    const fallback = () => {
        if (typeof document.execCommand !== 'function') throw new Error('Copy is unavailable in this browser');
        const active = document.activeElement as HTMLElement | null;
        const selection = window.getSelection();
        const ranges: Range[] = [];
        if (selection) for (let i = 0; i < selection.rangeCount; i++) ranges.push(selection.getRangeAt(i).cloneRange());
        const field = document.createElement('textarea');
        field.value = text; field.readOnly = true; field.tabIndex = -1;
        field.setAttribute('aria-hidden', 'true');
        field.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
        document.body.appendChild(field);
        try {
            field.focus(); field.select(); field.setSelectionRange(0, text.length);
            if (!document.execCommand('copy')) throw new Error('The browser refused to copy');
        } finally {
            field.remove();
            try {
                active?.focus({ preventScroll: true });
                selection?.removeAllRanges();
                for (const range of ranges) selection?.addRange(range);
            } catch {} // the original selection may have been removed during rendering
        }
    };
    try {
        if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text).catch(() => fallback());
        fallback(); return Promise.resolve();
    } catch (error) { return Promise.reject(error); }
}

/** Makes `from`'s children equal to `to`'s, touching only what differs and appending to text that grew. The streaming preview is re-rendered
 *  several times a second: replacing it whole dropped the reader's text selection on every token. */
export function patchChildren(from: Node, to: Node): void {
    const next = Array.from(to.childNodes);
    next.forEach((n, i) => {
        const o = from.childNodes[i];
        if (!o) { from.appendChild(n); return; }
        if (o.isEqualNode(n)) return;
        if (o.nodeType === Node.TEXT_NODE && n.nodeType === Node.TEXT_NODE) {
            const t = o as Text, data = (n as Text).data;
            if (data.startsWith(t.data)) t.appendData(data.slice(t.data.length)); else t.data = data;
        } else if (o.nodeType === Node.ELEMENT_NODE && o.cloneNode(false).isEqualNode(n.cloneNode(false))) patchChildren(o, n);
        else from.replaceChild(n, o);
    });
    while (from.childNodes.length > next.length) from.removeChild(from.lastChild!);
}

/** The text selected inside `el` and where it starts, for selecting it again in the element that replaces `el`. */
export function _selectionIn(el: Element | null): { text: string; start: number } | null {
    const sel = window.getSelection();
    if (!el || !sel?.rangeCount || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!el.contains(range.startContainer) || !el.contains(range.endContainer)) return null;
    const before = document.createRange();
    before.selectNodeContents(el);
    before.setEnd(range.startContainer, range.startOffset);
    return { text: range.toString(), start: before.toString().length };
}
export function _reselectIn(el: Element, saved: { text: string; start: number }): void {
    const full = el.textContent ?? '';
    // The occurrence nearest to where it was: the final render can add or drop a little text before it.
    let at = -1;
    for (let i = full.indexOf(saved.text); i !== -1; i = full.indexOf(saved.text, i + 1)) if (at === -1 || Math.abs(i - saved.start) < Math.abs(at - saved.start)) at = i;
    if (at === -1 || !saved.text) return;
    const range = document.createRange(), walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT), end = at + saved.text.length;
    let pos = 0, started = false;
    for (let t = walker.nextNode() as Text | null; t; t = walker.nextNode() as Text | null) {
        const len = t.data.length;
        if (!started && at < pos + len) { range.setStart(t, at - pos); started = true; }
        if (started && end <= pos + len) { range.setEnd(t, end - pos); window.getSelection()?.removeAllRanges(); window.getSelection()?.addRange(range); return; }
        pos += len;
    }
}

/** What the reader sees of a model reply, from its text: markdown, image slots, file links, ❐/▶ buttons on code blocks. Live
 *  replies (finalize) and replies rebuilt from saved history (renderTurn) both come from here, so they cannot drift apart. */
export function buildResponseEl(text: string): HTMLElement {
    const responseEl = document.createElement('div');
    responseEl.className = 'agent-response-text';
    // Guard: renderMarkdown / processImgSlots / processFileLinks / _addCodeBlockButtons can throw (e.g. malformed HTML, null DOM
    // refs). Catch here so the copy button is always appended — a missing copy button is harder to debug than a render glitch.
    try {
        responseEl.innerHTML = renderMarkdown(text);
        processImgSlots(responseEl);
        processFileLinks(responseEl);
        _addCodeBlockButtons(responseEl);
    } catch (e) {
        console.warn('[render] response error:', e);
        if (!responseEl.innerHTML) responseEl.textContent = text; // fallback: plain text
    }
    return responseEl;
}

/** The row under a reply: starts with "Copy response"; _appendDiffButton() may later add "⊟ Diff" to it. data-action persists in
 *  saved HTML so the delegation in init.ts can re-bind the click after a reload (JS properties do not survive serialization). */
export function buildResponseActionRow(responseEl: HTMLElement): HTMLElement {
    const actionRow = document.createElement('div');
    actionRow.className = 'agent-turn-diff-row';
    const copyResponseBtn = document.createElement('button');
    copyResponseBtn.className = 'agent-ckpt-btn';
    copyResponseBtn.dataset.action = 'copy-response';
    copyResponseBtn.textContent = '❐';
    copyResponseBtn.title = 'Copy this response to clipboard';
    copyResponseBtn.onclick = () => {
        copyChatText(plainTextOf(responseEl, _RESPONSE_CONTROLS)).then(() => {
            copyResponseBtn.textContent = '✓';
            setTimeout(() => { copyResponseBtn.textContent = '❐'; }, 1500);
        }).catch(() => {
            copyResponseBtn.textContent = '✗';
            setTimeout(() => { copyResponseBtn.textContent = '❐'; }, 1500);
        });
    };
    actionRow.appendChild(copyResponseBtn);
    return actionRow;
}

/** A model turn as a finished bubble: the reply and its action row. Used for turns rebuilt from history. */
export function appendModelTurn(text: string, container: HTMLElement | null = null): HTMLDivElement {
    const div = appendMessage('model', '', container);
    const bubble = div.querySelector('.agent-msg-bubble') as HTMLElement;
    const responseEl = buildResponseEl(text);
    bubble.appendChild(responseEl);
    bubble.appendChild(buildResponseActionRow(responseEl));
    return div;
}

/** The HTML of a user bubble: attachment thumbnails and chips, then the message as markdown. The live send and the rebuilt
 *  history draw the same shape from different sources (the composer's files vs. the stored content parts). */
export function userBubbleHtml(opts: { thumbsHtml?: string; chipsHtml?: string; text: string }): string {
    const attach = [opts.thumbsHtml, opts.chipsHtml].filter(Boolean).join('');
    const body = opts.text.trim() ? (renderMarkdown ? renderMarkdown(opts.text) : escapeHtml(opts.text).replace(/\n/g, '<br>')) : '';
    return attach && body ? attach + '<br>' + body : attach + body;
}

/** The text a reader would copy from a rendered bubble: line breaks kept (an element cloned off-screen has no layout, so its
 *  innerText ran lines together), the bubble's own controls (copy/edit/Run/action row) left out (codex 375/380). */
export function plainTextOf(el: Element, skip: string = 'button, [data-action]'): string {
    const clone = el.cloneNode(true) as HTMLElement;
    clone.querySelectorAll(skip).forEach(x => x.remove());
    clone.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    clone.querySelectorAll('p, div, pre, li, h1, h2, h3, h4, h5, h6, tr, blockquote').forEach(b => b.append('\n'));
    return (clone.textContent ?? '').replace(/\n{3,}/g, '\n\n').trim();
}
const _RESPONSE_CONTROLS = 'button, [data-action], .artifact-run-btn, .agent-turn-diff-row';

export function appendMessage(role: any, html: any, container: HTMLElement | null | undefined = null): HTMLDivElement {
    const msgs = (container || getMessagesEl()) as HTMLElement;
    const div  = document.createElement('div');
    div.className = `agent-msg agent-msg-${role}`;
    const bubble = document.createElement('div');
    bubble.className = 'agent-msg-bubble';
    bubble.innerHTML = html;
    // The user's markdown (a pasted data-URI image) left its placeholders empty: only a model turn resolved them (R23-4).
    if (role === 'user' && String(html).includes('md-img-slot')) processImgSlots(bubble);
    div.appendChild(bubble);
    // Copy button on user turns — sits inside the bubble, top-right corner.
    // Hidden until the bubble is hovered (CSS: .agent-msg-user:hover .user-msg-copy-btn).
    // data-action persists in saved HTML so the delegation in init.ts can re-bind
    // the onclick after page reload (JS properties don't survive serialization).
    if (role === 'user') {
        const copyBtn = document.createElement('button');
        copyBtn.className = 'user-msg-copy-btn';
        copyBtn.dataset.action = 'copy-user-message';
        copyBtn.textContent = '❐';
        copyBtn.title = 'Copy message';
        // stopPropagation prevents the outer .agent-msg-user click handler (which
        // opens the edit dialog) from firing when the copy button is clicked.
        copyBtn.addEventListener('click', (e: MouseEvent) => {
            e.stopPropagation();
            copyChatText(plainTextOf(bubble)).then(() => {
                copyBtn.textContent = '✓';
                setTimeout(() => { copyBtn.textContent = '❐'; }, 1500);
            }).catch(() => {
                copyBtn.textContent = '✗';
                setTimeout(() => { copyBtn.textContent = '❐'; }, 1500);
            });
        });
        bubble.appendChild(copyBtn);
    }
    msgs.appendChild(div);
    // Near-bottom guard (Zetaphor pattern §F): only snap scroll when the user
    // is already within threshold px of the bottom. Preserves position if they
    // have scrolled up to re-read earlier content.
    scrollBottom(msgs);
    if (role === 'model') addVoiceButtons?.();
    return div;
}

// ── Shared step-timer clock ────────────────────────────────────────────────
// One 100ms interval drives all active step elapsed-time labels instead of
// one interval per step, so N parallel workers cost one timer, not N.
const _activeStepTimers = new Set<{ start: number; el: HTMLElement }>();
let _stepClockId: ReturnType<typeof setInterval> | null = null;

// Tracks which badge elements have had _attachClickInspect registered via markTruncated().
// WeakSet so badge GC is not blocked when the turn's DOM is removed during compaction.
const _clickInspectedBadges = new WeakSet<Element>();

function _addStepTimer(start: number, el: HTMLElement) {
    const entry = { start, el };
    _activeStepTimers.add(entry);
    // Headless (TUI / bench): el is a stub JSDOM element nobody renders — skip the
    // 100 ms interval that would tick 10×/s updating .textContent for nothing.
    if (window._fgHeadless) return entry;
    if (!_stepClockId) {
        // 100 ms on desktop (smooth sub-second display); 2 s on touch-only devices
        // (phones/tablets) — A5-era hardware stalls visibly at 10 Hz DOM updates.
        // navigator.maxTouchPoints is undefined on iOS ≤12; omit it.
        const _isTouchOnly = 'ontouchstart' in window
            && !window.matchMedia('(hover: hover)').matches;
        const _tickMs = _isTouchOnly ? 2000 : 100;
        _stepClockId = setInterval(() => {
            const now = Date.now();
            _activeStepTimers.forEach(t => { t.el.textContent = ` ${((now - t.start) / 1000).toFixed(1)}s`; });
        }, _tickMs);
    }
    return entry;
}

function _removeStepTimer(entry: { start: number; el: HTMLElement }) {
    _activeStepTimers.delete(entry);
    if (!_activeStepTimers.size && _stepClockId) { clearInterval(_stepClockId); _stepClockId = null; }
}

// ── Sequence graph / response placeholder ─────────────────────────────────

/** What ▶ Run does for one block. Shared by the button's own click and by the delegated one below, which serves a button restored from saved HTML (its onclick did not survive). */
function _runCodeBlock(btn: HTMLButtonElement, codeEl: HTMLElement, cls: string): void {
    if (/^language-py(?:thon)?$/i.test(cls)) {
        void (async () => {
            btn.disabled = true; btn.textContent = '⏳ Running…';
            try {
                const files = await getWorkspaceFilesDict?.() ?? {};
                const _pyName = codeEl.textContent!.match(/^#\s*(\S+\.py)\b/m)?.[1] ?? 'script.py';
                const html = buildPyRunnerHtml?.(_pyName, codeEl.textContent, files);
                if (html) {
                    openArtifactTab?.(_pyName, html);
                } else {
                    openArtifactTab?.('python-output', _buildPyOutput({ stderr: 'Python runner not available', exit_code: 1 }));
                }
            } catch (e) {
                openArtifactTab?.('python-output', _buildPyOutput({ stderr: String(e), exit_code: 1 }));
            } finally {
                btn.textContent = '▶ Run'; btn.disabled = false;
            }
        })();
        return;
    }
    const isJs = /^language-(?:jsx?|tsx?|javascript|typescript)$/i.test(cls);
    const src = isJs
        ? `<!DOCTYPE html><html><body><script>\n${codeEl.textContent}\n<\/script></body></html>`
        : codeEl.textContent;
    openArtifactTab?.('artifact.html', src as string, { generated: true });
}
// A restored chat is saved HTML: the ▶ Run buttons are there but their onclick is not (R116-1).
if (typeof document !== 'undefined') document.addEventListener('click', (e: Event) => {
    const btn = (e.target as Element | null)?.closest?.('.artifact-run-btn') as HTMLButtonElement | null;
    if (!btn || btn.onclick) return;
    const codeEl = btn.previousElementSibling?.querySelector?.('code') as HTMLElement | null;
    const cls = codeEl && [...codeEl.classList].find(c => /^language-(html?|svg|jsx?|tsx?|javascript|typescript|py(?:thon)?)$/i.test(c));
    if (codeEl && cls) _runCodeBlock(btn, codeEl, cls);
});

/** Add ▶ Run button to every `pre > code` block inside a rendered response element.
 *  Copy is intentionally omitted here — the single turn-level ❐ at the bottom of
 *  each AI response handles copying; per-block copy buttons were visually noisy. */
function _addCodeBlockButtons(responseEl: HTMLElement): void {
    responseEl.querySelectorAll('pre > code').forEach(codeEl => {
        const pre = codeEl.parentElement!;

        // Syntax highlighting
        const highlight = () => { try { hljs.highlightElement(codeEl as HTMLElement); } catch {} };
        if (typeof hljs !== 'undefined') highlight();
        else if (_canLoadVendor()) _loadVendor('vendor/highlight.min.js').then(highlight).catch(e => console.warn('[chat] code is shown without colours:', e.message));

        // Run button — only for runnable languages
        const cls = [...codeEl.classList].find(c => /^language-(html?|svg|jsx?|tsx?|javascript|typescript|py(?:thon)?)$/i.test(c));
        if (!cls) return;
        const btn = document.createElement('button');
        btn.className = 'artifact-run-btn'; btn.textContent = '▶ Run';

        btn.onclick = () => _runCodeBlock(btn, codeEl as HTMLElement, cls);
        pre.insertAdjacentElement('afterend', btn);
    });
}

/**
 * Parse a step label into a display role and job-name for the step badge.
 * Pure function — no side effects.
 */
function _parseStepRole(label: string): { role: string; jobName: string } {
    const friendly = friendlyLabel(label);
    let role: string = 'System', jobName: string = friendly;
    if (label.startsWith('worker:')) {
        const parts = label.slice(7).split(':');
        role    = (parts[1] ?? parts[0]).replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
    } else if (/^Thinking/i.test(label)) {
        const ci = label.indexOf(':');
        role    = ci >= 0 ? label.slice(ci + 1).replace(/[_-]/g, ' ').replace(/\b\w/g, c => c.toUpperCase()) : 'Director';
        jobName = 'Working';
    } else if (label.startsWith('replace:') && label.includes('ledger.md')) {
        role = 'System'; jobName = 'Updating ledger';
    }
    return { role, jobName };
}

// The Prompt / Request panes of old steps keep only their start (request-trim.ts): every step's Request held the whole
// conversation, twice (live column and event log), so a long Autopilot task chat grew with the square of its steps. Fewer
// steps stay whole than in the TUI: each is two copies in the page, and they are saved with the chat's HTML.
export const KEEP_WHOLE_STEP_PANES = 4;
const _stepPanes = requestKeeper<() => HTMLPreElement[]>((panes) => {
    for (const pre of panes()) if (pre.textContent) pre.textContent = trimKeptRequest(pre.textContent);
}, KEEP_WHOLE_STEP_PANES);

// Thinking and Output of finished steps: the newest stay whole, older ones keep their start and end. A 60-step task chat held 3.1 MB of
// page text in 53k nodes after 22 minutes (autopilot exploration AE-23, 2026-10-28): every step's thinking and output, twice (live column
// and event log), although the answers are in the chat's own messages.
export const KEEP_WHOLE_STEP_OUTPUTS = 12;
export { trimStepText };
const _stepOutputs = requestKeeper<() => HTMLPreElement[]>((panes) => {
    for (const pre of panes()) {
        const t = pre.textContent || '';
        const cut = trimStepText(t);
        if (cut !== t) pre.textContent = cut;   // spans (error marks) go with the cut text
    }
}, KEEP_WHOLE_STEP_OUTPUTS);

// continueFrom: rerun from a step box — the graph of `oldDiv` up to (not including) the step holding
// the box with data-seq `cutSeq` is moved into this new bubble, which then continues it.
export function createResponsePlaceholder(container: null | undefined = null, opts: { continueFrom?: { oldDiv: HTMLElement; cutSeq: number } } = {}): RenderAdapter & { div: HTMLDivElement } {
    const msgs = (container || getMessagesEl()) as HTMLElement;
    // Close previous AI turn detail sections when a new response starts.
    msgs?.querySelectorAll('.agent-msg-model').forEach((prevDiv: any) => {
        ['.seq-graph-detail', '.seq-agg-detail'].forEach(sel => {
            const el = prevDiv.querySelector(sel);
            if (el && el.style.display !== 'none') { el.dataset.chidden = '1'; el.style.display = 'none'; }
        });
        const prevBtn = prevDiv.querySelector('.agent-turn-collapse-row > .step-toggle');
        if (prevBtn) prevBtn.textContent = '▶';
    });
    // Grab checkpoint row appended just before this call (agentSend flow).
    const _prevCkptRow = msgs?.lastElementChild?.classList.contains('agent-ckpt-row')
        ? msgs.lastElementChild as HTMLElement : null;
    // For multi-step native-FW turns (steps 2+, where there is no preceding checkpoint
    // row), remove the copy button from the previous model response so only the FINAL
    // response of a turn ends up with one.
    if (!_prevCkptRow) {
        const _modelMsgs = msgs?.querySelectorAll('.agent-msg-model');
        const _lastModel = _modelMsgs?.item(_modelMsgs.length - 1) as HTMLElement | null;
        _lastModel?.querySelector('[data-action="copy-response"]')?.remove();
    }
    const div  = document.createElement('div');
    div.className = 'agent-msg agent-msg-model';

    const bubble = document.createElement('div');
    bubble.className = 'agent-msg-bubble';

    const turnCollapseRow = document.createElement('div');
    turnCollapseRow.className = 'step-sub-label agent-turn-collapse-row';
    const turnCollapseBtn = document.createElement('button');
    turnCollapseBtn.className = 'step-toggle';
    turnCollapseBtn.textContent = '▼';
    turnCollapseRow.appendChild(turnCollapseBtn);
    // Step graph and event log toggles live inline on the same header row —
    // hidden until the first step / output arrives, at most one open at a time.
    const graphRowEl  = document.createElement('div');    graphRowEl.className  = 'seq-graph-row';
    const graphToggle = document.createElement('button'); graphToggle.className = 'step-toggle'; graphToggle.textContent = '▼';
    const graphLabel  = document.createElement('span');   graphLabel.className  = 'seq-graph-label'; graphLabel.textContent = 'Step graph';
    graphRowEl.append(graphToggle, graphLabel);
    graphRowEl.style.display = 'none'; // hidden until first step is added
    turnCollapseRow.appendChild(graphRowEl);

    const aggRowEl  = document.createElement('div');    aggRowEl.className  = 'seq-agg-row';
    const aggToggle = document.createElement('button'); aggToggle.className = 'step-toggle'; aggToggle.textContent = '▶';
    const aggLabel  = document.createElement('span');   aggLabel.className  = 'seq-agg-label'; aggLabel.textContent = 'Event log';
    aggRowEl.append(aggToggle, aggLabel);
    aggRowEl.style.display = 'none'; // hidden until first output chunk
    turnCollapseRow.appendChild(aggRowEl);

    // Inline checkpoint row content (Rewind, Rerun, model label) right-aligned on the same line.
    if (_prevCkptRow) {
        const ckptId = _prevCkptRow.dataset.checkpointId;
        const ckptGroup = document.createElement('div');
        ckptGroup.className = 'agent-ckpt-group';
        if (ckptId) {
            ckptGroup.dataset.checkpointId = ckptId;
            div.dataset.checkpointId = ckptId;
        }
        while (_prevCkptRow.firstChild) ckptGroup.appendChild(_prevCkptRow.firstChild);
        turnCollapseRow.appendChild(ckptGroup);
        _prevCkptRow.remove();
    }
    bubble.appendChild(turnCollapseRow);

    const graphEl    = document.createElement('div'); graphEl.className    = 'seq-graph';
    const liveEl     = document.createElement('div'); liveEl.className     = 'seq-live-detail';
    const selectedEl = document.createElement('div'); selectedEl.className = 'seq-selected-detail';

    // ── Step graph detail (direct bubble child, shown when first step arrives) ──
    const graphDetailEl = document.createElement('div'); graphDetailEl.className = 'seq-graph-detail';
    graphDetailEl.style.display = 'none'; // hidden until first step is added
    graphDetailEl.append(graphEl, liveEl, selectedEl);
    bubble.appendChild(graphDetailEl);

    // ── Aggregated output detail (direct bubble child) ────────────────────
    const aggDetail  = document.createElement('div'); aggDetail.className  = 'seq-agg-detail';
    aggDetail.style.display = 'none'; // starts collapsed; user can expand while streaming
    const aggContent = document.createElement('div'); aggContent.className = 'seq-agg-content';
    aggDetail.appendChild(aggContent);
    bubble.appendChild(aggDetail);

    div.appendChild(bubble);
    msgs.appendChild(div);
    msgs.scrollTop = msgs.scrollHeight;

    let _turnCollapsed = false;
    turnCollapseRow.addEventListener('click', e => {
        e.stopPropagation();
        _turnCollapsed = !_turnCollapsed;
        const _collapseEls: any[] = [graphDetailEl, aggDetail];
        if (_turnCollapsed) {
            _collapseEls.forEach(el => {
                if (el.style.display !== 'none') { el.dataset.chidden = '1'; el.style.display = 'none'; }
            });
            turnCollapseBtn.textContent = '▶';
        } else {
            _collapseEls.forEach(el => {
                if (el.dataset.chidden) { delete el.dataset.chidden; el.style.display = ''; }
            });
            turnCollapseBtn.textContent = '▼';
        }
    });

    // Toggle handlers — at most one detail open at a time.
    // _userPreferEventLog: tracks whether the user has explicitly switched to the Event Log.
    // When true, new steps arriving do NOT auto-switch back to the Step Graph.
    let _userPreferEventLog = false;
    graphRowEl.addEventListener('click', e => {
        e.stopPropagation();
        const open = graphDetailEl.style.display === 'none';
        graphDetailEl.style.display = open ? '' : 'none';
        graphToggle.textContent = open ? '▼' : '▶';
        if (open) {
            _userPreferEventLog = false; // user switched to Step Graph
            if (aggDetail.style.display !== 'none') {
                aggDetail.style.display = 'none';
                aggToggle.textContent = '▶';
            }
        }
    });
    aggRowEl.addEventListener('click', e => {
        e.stopPropagation();
        const open = aggDetail.style.display === 'none';
        aggDetail.style.display = open ? '' : 'none';
        aggToggle.textContent = open ? '▼' : '▶';
        if (open) {
            _userPreferEventLog = true; // user switched to Event Log
            if (graphDetailEl.style.display !== 'none') {
                graphDetailEl.style.display = 'none';
                graphToggle.textContent = '▶';
            }
        } else {
            _userPreferEventLog = false; // user closed Event Log — reset preference
        }
    });

    let stepCount: number     = 0;
    let taskId: number        = 0;

    if (opts.continueFrom) {
        const { oldDiv, cutSeq } = opts.continueFrom;
        const oldGraph = oldDiv.querySelector('.seq-graph');
        const cutBadge = oldGraph?.querySelector(`.seq-task[data-seq="${cutSeq}"]`);
        const cutStep  = cutBadge?.closest('.seq-step') ?? null;
        const kids = oldGraph ? [...oldGraph.children] : [];
        let keep = cutStep ? kids.slice(0, kids.indexOf(cutStep)) : kids;
        if (keep.length && keep[keep.length - 1].classList.contains('seq-arrow')) keep = keep.slice(0, -1);
        keep.forEach(n => { graphEl.appendChild(n); if (!n.classList.contains('seq-arrow')) stepCount++; });
        graphEl.querySelectorAll<HTMLElement>('.seq-task').forEach(b => { taskId = Math.max(taskId, Number(b.dataset.seq) || 0); });
        oldDiv.querySelectorAll<HTMLElement>('.seq-agg-entry').forEach(en => {
            const q = Number(en.dataset.seq);
            if (q > 0 && q <= taskId) aggContent.appendChild(en);
        });
        if (stepCount) { graphRowEl.style.display = ''; graphDetailEl.style.display = ''; graphToggle.textContent = '▼'; }
        if (aggContent.children.length) aggRowEl.style.display = '';
        const group = oldDiv.querySelector('.agent-ckpt-group');
        if (group) { turnCollapseRow.appendChild(group); if (oldDiv.dataset.checkpointId) div.dataset.checkpointId = oldDiv.dataset.checkpointId; }
    }
    const timers      = new Set<any>();
    let _finalized: boolean    = false;
    let _ghostCol: Element | null      = null; // last completed colEl kept visible until a newer step produces output
    let _ghostColClose: (() => void) | null = null; // deferred colTabs.close() — runs when ghost is actually removed
    const _liveHandles = new Set<any>(); // handles not yet complete/aborted — for stopAll cleanup

    // Streaming markdown preview — shows debounced rendered markdown as tokens arrive.
    // Replaced by the authoritative renderMarkdown() call in finalize().
    let _previewText   = '';
    let _previewTimer: ReturnType<typeof setTimeout> | null = null;
    let _previewDelay = 150;
    let _previewEl: HTMLDivElement | null = null;
    // The handle returned by addThinkingTask() — the only one whose 'output' tokens
    // should accumulate into _previewText. Workers use addToolStep() handles and must
    // NOT feed the preview (their output is shown in step columns, not the main bubble).
    let _mainThinkHandle: any = null;
    // History length the current main-loop step started from; stamped on every step box made after it.
    let _curHistLen: number | null = null;
    // seq of the main-loop step that is current; tool boxes cut the graph there (the model call that made them reruns too).
    let _curThinkSeq: number | null = null;
    // True once the main thinking step has completed. A tool step that starts after that means the
    // step ended in tool calls, so what it streamed (narration, or a call written as text such as
    // `read_file("x")`) was not the answer: drop it from the preview instead of leaving it on screen
    // until finalize(). Tool steps that start while the main step is still streaming (workers) leave it alone.
    let _mainThinkDone = false;
    function _dropStreamPreview() {
        if (_previewTimer) { clearTimeout(_previewTimer); _previewTimer = null; }
        if (_previewEl) { _previewEl.remove(); _previewEl = null; }
        _previewText = '';
    }
    function _refreshStreamPreview() {
        if (_finalized || !_previewText.trim()) return;
        if (!_previewEl) {
            _previewEl = document.createElement('div');
            _previewEl.className = 'agent-response-text agent-stream-preview';
            bubble.appendChild(_previewEl);
        }
        // Strip terminal tokens (COMPLETED/BLOCKED) from the live preview — they are
        // protocol markers, not content, and should not be visible to the user during streaming.
        try {
            const next = document.createElement('template');
            next.innerHTML = renderMarkdown(_stripTerminal(_previewText));
            patchChildren(_previewEl, next.content);
        } catch {}
        scrollBottom(msgs);
    }

    function _makeTabs(): {
        tabsEl: HTMLDivElement; contentEl: HTMLDivElement; pres: Record<string, HTMLPreElement>;
        openTab(name: string): void; getActive: () => string | null; close(): void;
    } {
        const TABS = ['Prompt', 'Thinking', 'Output', 'Request'];
        const tabsEl   = document.createElement('div'); tabsEl.className = 'step-tabs';
        const contentEl = document.createElement('div'); contentEl.className = 'step-tab-content';
        contentEl.style.display = 'none';
        const pres: Record<string, HTMLPreElement> = {}, btns: Record<string, HTMLButtonElement> = {};
        let active: string | null = null;

        for (const name of TABS) {
            const pre = document.createElement('pre');
            pre.className = 'step-content-pre'; pre.dataset.tabName = name; pre.style.display = 'none';
            contentEl.appendChild(pre);
            pres[name] = pre;

            const btn = document.createElement('button');
            btn.className = 'step-tab-btn'; btn.textContent = name; btn.setAttribute('aria-pressed', 'false');
            tabsEl.appendChild(btn);
            btns[name] = btn;

            btn.addEventListener('click', e => {
                e.stopPropagation();
                const scrollTop = msgs.scrollTop;
                if (active === name) { _set(null); } else { _set(name); }
                btn.blur();
                msgs.scrollTop = scrollTop;
            });
        }

        function _set(name: any) {
            if (active) { pres[active].style.display = 'none'; btns[active].classList.remove('step-tab-active'); btns[active].setAttribute('aria-pressed', 'false'); }
            active = name;
            if (name) { pres[name].style.display = ''; btns[name].classList.add('step-tab-active'); btns[name].setAttribute('aria-pressed', 'true'); contentEl.style.display = ''; }
            else { contentEl.style.display = 'none'; }
        }
        return {
            tabsEl, contentEl, pres,
            openTab(name) { if (active !== name) _set(name); },
            getActive: () => active,
            close() { _set(null); },
        };
    }

    function createTask(stepEl: any, label: any, rerunnable = false, isThink = false) {
        const stepId   = ++taskId;
        const badge    = document.createElement('div'); badge.className = 'seq-task seq-running';

        const { role, jobName } = _parseStepRole(label);
        const stepTitle = role === jobName ? `[${stepId}] ${role}` : `[${stepId}] ${role} · ${jobName}`;

        const histLenAtStep = _curHistLen;
        badge.dataset.seq = String(stepId);
        if (isThink) _curThinkSeq = stepId;
        const _makeRerunBtn = (): HTMLButtonElement | null => {
            if (!rerunnable || histLenAtStep === null) return null;
            const b = document.createElement('button');
            b.type = 'button'; b.className = 'seq-rerun-btn'; b.textContent = '↺ Rerun';
            b.title = 'Rerun the AI turn from this step';
            b.dataset.histLen = String(histLenAtStep);
            b.dataset.seq = String(isThink ? stepId : (_curThinkSeq ?? stepId));
            (window as any).bindRerunButton?.(b);
            return b;
        };
        const labelEl     = document.createElement('span'); labelEl.className     = 'seq-task-label'; labelEl.textContent = stepTitle;
        const modelEl     = document.createElement('span'); modelEl.className     = 'seq-task-model';
        const tokenEl     = document.createElement('span'); tokenEl.className     = 'seq-task-tokens';
        const startTimeEl = document.createElement('span'); startTimeEl.className = 'seq-task-start';
        startTimeEl.textContent = new Date().toTimeString().slice(0, 8);
        const timerEl     = document.createElement('span'); timerEl.className     = 'seq-task-timer'; timerEl.textContent = '0.0s';
        const timeRowEl   = document.createElement('div');  timeRowEl.className   = 'seq-task-time-row';
        timeRowEl.append(startTimeEl, timerEl);
        badge.append(labelEl, modelEl, tokenEl, timeRowEl);
        const _badgeRerun = _makeRerunBtn();
        if (_badgeRerun) badge.appendChild(_badgeRerun);
        stepEl.appendChild(badge);

        let aggEntry: HTMLElement | null = null, aggTabs: ReturnType<typeof _makeTabs> = null as any, entryTimeEl: HTMLElement | null = null, hdrModelEl: HTMLElement | null = null;
        const _triedModels: any[] = [];

        function _renderModelEls() {
            function _fill(el: any, prefix: any) {
                if (!el) return;
                el.innerHTML = '';
                if (!_triedModels.length) return;
                el.appendChild(document.createTextNode(prefix));
                _triedModels.forEach((m, i) => {
                    if (i > 0) el.appendChild(document.createTextNode(' '));
                    if (i < _triedModels.length - 1) {
                        const s = document.createElement('s'); s.textContent = m; el.appendChild(s);
                    } else {
                        el.appendChild(document.createTextNode(m));
                    }
                });
            }
            _fill(modelEl, ' ');
            _fill(hdrModelEl, ' · ');
        }
        function _fmtTime() { return new Date().toTimeString().slice(0, 8); }

        function _ensureAggEntry() {
            if (aggEntry) return;
            if (aggRowEl.style.display === 'none') aggRowEl.style.display = '';
            aggEntry = document.createElement('div'); aggEntry.className = 'seq-agg-entry'; aggEntry.dataset.seq = String(stepId);

            const entryRow = document.createElement('div'); entryRow.className = 'seq-agg-entry-row';
            const hdr      = document.createElement('div'); hdr.className = 'seq-agg-step-header';
            hdr.appendChild(document.createTextNode(stepTitle));
            hdrModelEl = document.createElement('span'); hdrModelEl.className = 'seq-agg-entry-model';
            hdr.appendChild(hdrModelEl);
            _renderModelEls();
            entryTimeEl = document.createElement('span'); entryTimeEl.className = 'seq-agg-entry-time';
            entryTimeEl.textContent = _fmtTime();
            hdr.appendChild(entryTimeEl);
            aggTabs = _makeTabs();
            const _entryRerun = _makeRerunBtn();
            if (_entryRerun) entryRow.append(hdr, _entryRerun, aggTabs.tabsEl);
            else entryRow.append(hdr, aggTabs.tabsEl);
            aggEntry.appendChild(entryRow);
            aggEntry.appendChild(aggTabs.contentEl);
            aggContent.appendChild(aggEntry);
        }

        const start      = Date.now();
        const _timerEntry = _addStepTimer(start, timerEl);
        timers.add(_timerEntry);

        // ── Live column ──────────────────────────────────────────────────────
        const colEl     = document.createElement('div'); colEl.className = 'seq-detail-col';
        const colHeader = document.createElement('div'); colHeader.className = 'seq-col-header';
        const colTitle  = document.createElement('span'); colTitle.textContent = stepTitle;
        const colTabs   = _makeTabs();
        colHeader.append(colTitle, colTabs.tabsEl);
        colEl.append(colHeader, colTabs.contentEl);
        liveEl.appendChild(colEl);

        let done: boolean = false, latestOut: HTMLSpanElement | null = null, latestThink: HTMLSpanElement | null = null, hasOutput: boolean = false, _scrollRafPending: boolean = false, _innerScrollRafPending: boolean = false;
        function commit(ref: any, set: any) { if (ref) ref.classList.remove('seq-stream-latest'); set(null); }

        function _attachClickInspect() {
            // The bubble's detail pane is looked up at click time: this box may have been moved
            // into a new bubble by a rerun.
            badge.addEventListener('click', () => {
                const pane = badge.closest('.agent-msg')?.querySelector<HTMLElement>('.seq-selected-detail') ?? selectedEl;
                if (badge.classList.contains('seq-selected')) {
                    badge.classList.remove('seq-selected'); pane.innerHTML = '';
                } else {
                    badge.closest('.agent-msg')?.querySelectorAll('.seq-task.seq-selected').forEach(b => b.classList.remove('seq-selected'));
                    pane.innerHTML = '';
                    pane.appendChild(colEl);
                    badge.classList.add('seq-selected');
                    requestAnimationFrame(() => pane.scrollIntoView({ block: 'nearest' }));
                }
            });
        }

        const _panes = () => [colTabs.pres.Prompt, colTabs.pres.Request, ...(aggTabs ? [aggTabs.pres.Prompt, aggTabs.pres.Request] : [])];
        const handle = {
            markCompact() { badge.classList.add('seq-compact'); },
            setModel(name: any) {
                if (!name) return;
                if (_triedModels[_triedModels.length - 1] !== name) _triedModels.push(name);
                _renderModelEls();
            },
            setTokens(inp: any, out: any) {
                const parts = [];
                if (inp != null) parts.push(`↑${inp}`);
                if (out != null) parts.push(`↓${out}`);
                if (parts.length) tokenEl.textContent = ' ' + parts.join(' ');
            },
            setPrompt(text: any) {
                colTabs.pres.Prompt.textContent = text;
                // Auto-open the Prompt tab in the live column so the step graph
                // shows content immediately (before Output/Thinking tokens arrive). Not for a finished step: complete() closed its tabs (as in append).
                if (!done) colTabs.openTab('Prompt');
                _ensureAggEntry(); aggTabs.pres.Prompt.textContent = text;
                _stepPanes.touch(_panes);
                scrollBottom(msgs);
            },
            setRequest(text: any) {
                colTabs.pres.Request.textContent = text;
                _ensureAggEntry(); aggTabs.pres.Request.textContent = text;
                _stepPanes.touch(_panes);
            },
            append(text: any, type: any) {
                if (text && _ghostCol && _ghostCol !== colEl) { _ghostColClose?.(); _ghostColClose = null; _ghostCol.remove(); _ghostCol = null; }
                if (text) hasOutput = true;
                // A finished step can still get annotations (e.g. "[validation: … — nudging]"
                // after complete()); record them without reopening tabs complete() closed —
                // that left Output open in the Event Log for every nudged step.
                const _live = !done;
                if (type === 'thinking') {
                    if (_live) colTabs.openTab('Thinking');
                    if (latestThink) {
                        // Append a new text node instead of textContent += to avoid O(n²)
                        // string reallocation on every token during long thinking phases.
                        latestThink.appendChild(document.createTextNode(text));
                    } else {
                        const span = document.createElement('span');
                        span.className = 'seq-stream-latest'; span.textContent = text;
                        colTabs.pres.Thinking.appendChild(span);
                        latestThink = span;
                    }
                    // RAF-throttle the scroll — reading scrollHeight forces a synchronous
                    // layout reflow; doing it on every token freezes mobile browsers.
                    if (!_innerScrollRafPending) {
                        _innerScrollRafPending = true;
                        requestAnimationFrame(() => {
                            _innerScrollRafPending = false;
                            colTabs.pres.Thinking.scrollTop = colTabs.pres.Thinking.scrollHeight;
                        });
                    }
                    _ensureAggEntry();
                    if (_live) aggTabs.openTab('Thinking');
                    // Always append a new text node — avoids O(n²) textContent += on the agg panel too.
                    aggTabs.pres.Thinking.appendChild(document.createTextNode(text));
                } else {
                    const isError = type === 'error';
                    if (_live) colTabs.openTab('Output');
                    if (latestOut && !isError && !latestOut.classList.contains('step-err')) {
                        latestOut.appendChild(document.createTextNode(text));
                    } else {
                        if (latestOut) latestOut.classList.remove('seq-stream-latest');
                        const span = document.createElement('span');
                        span.className = 'seq-stream-latest' + (isError ? ' step-err' : ''); span.textContent = text;
                        colTabs.pres.Output.appendChild(span);
                        latestOut = span;
                    }
                    if (!_innerScrollRafPending) {
                        _innerScrollRafPending = true;
                        requestAnimationFrame(() => {
                            _innerScrollRafPending = false;
                            colTabs.pres.Output.scrollTop = colTabs.pres.Output.scrollHeight;
                        });
                    }
                    _ensureAggEntry();
                    if (_live) aggTabs.openTab('Output');
                    if (isError) {
                        const es = document.createElement('span'); es.className = 'step-err'; es.textContent = text;
                        aggTabs.pres.Output.appendChild(es);
                        // Never switch the open view on the user's behalf: an error used to close the Step
                        // graph and open the Event log mid-turn. Flag the Event log row instead.
                        if (aggDetail.style.display === 'none') {
                            aggLabel.textContent = 'Event log ⚠';
                            aggRowEl.title = 'The event log has errors';
                        }
                        aggRowEl.style.display = '';
                    } else {
                        aggTabs.pres.Output.appendChild(document.createTextNode(text));
                    }
                }
                // Update streaming markdown preview — only for the main thinking step.
                // Worker handles must not contribute here; their tokens go to step columns.
                if (type === 'output' && text && handle === _mainThinkHandle) {
                    _previewText += text;
                    // A throttle, not a debounce: the timer was reset by every token, so a stream whose tokens come less than 150 ms apart (all of them) never
                    // drew its preview until it ended: an empty bubble for the whole reply (0 updates in 150 tokens at 30 ms, nothing for 18 s at 120 ms).
                    // The wait grows with what a render cost (4x, up to 1.5 s), so a long reply cannot use the page's whole time re-parsing itself.
                    if (!_previewTimer) _previewTimer = setTimeout(() => { _previewTimer = null; const t0 = performance.now(); _refreshStreamPreview(); _previewDelay = Math.min(1500, Math.max(150, 4 * (performance.now() - t0))); }, _previewDelay);
                }
                if (!_scrollRafPending) {
                    _scrollRafPending = true;
                    requestAnimationFrame(() => { _scrollRafPending = false; scrollBottom(msgs); });
                }
            },
            setOutput(text: any) {
                if (text && _ghostCol && _ghostCol !== colEl) { _ghostColClose?.(); _ghostColClose = null; _ghostCol.remove(); _ghostCol = null; }
                if (text) hasOutput = true;
                latestOut = null;
                if (!done) colTabs.openTab('Output');
                _renderOutputText(colTabs.pres.Output, text);
                if (text) {
                    _ensureAggEntry();
                    if (!done) aggTabs.openTab('Output');
                    if (!aggTabs.pres.Output.hasChildNodes()) {
                        // Lead with \n so consecutive step-output boxes in the aggregate
                        // panel are visually separated rather than running together.
                        aggTabs.pres.Output.appendChild(document.createTextNode('\n' + text));
                    }
                }
                scrollBottom(msgs);
            },
            complete() {
                if (done) return; done = true;
                _liveHandles.delete(handle);
                commit(latestOut,   (v: any) => latestOut  = v);
                commit(latestThink, (v: any) => latestThink = v);
                _stepOutputs.touch(() => [colTabs.pres.Thinking, colTabs.pres.Output, ...(aggTabs ? [aggTabs.pres.Thinking, aggTabs.pres.Output] : [])]);
                if (entryTimeEl) entryTimeEl.textContent += ` – ${_fmtTime()}`;
                _removeStepTimer(_timerEntry); timers.delete(_timerEntry);
                timerEl.textContent = ` ${((Date.now()-start)/1000).toFixed(1)}s`;
                badge.classList.remove('seq-running'); badge.classList.add('seq-done');
                if (aggTabs) aggTabs.close();
                if (hasOutput) {
                    // Keep column visible as ghost; defer colTabs.close() until ghost is replaced.
                    if (_ghostCol && _ghostCol !== colEl) { _ghostColClose?.(); _ghostColClose = null; _ghostCol.remove(); }
                    _ghostCol = colEl;
                    _ghostColClose = () => colTabs.close();
                } else {
                    colTabs.close();
                    colEl.remove();
                }
                _attachClickInspect();
            },
            abort() {
                if (done) return; done = true;
                _liveHandles.delete(handle);
                commit(latestOut,   (v: any) => latestOut  = v);
                commit(latestThink, (v: any) => latestThink = v);
                if (entryTimeEl) entryTimeEl.textContent += ` – ${_fmtTime()}`;
                _removeStepTimer(_timerEntry); timers.delete(_timerEntry);
                badge.classList.remove('seq-running'); badge.classList.add('seq-stopped');
                if (aggTabs) aggTabs.close();
                if (hasOutput) {
                    if (_ghostCol && _ghostCol !== colEl) { _ghostColClose?.(); _ghostColClose = null; _ghostCol.remove(); }
                    _ghostCol = colEl;
                    _ghostColClose = () => colTabs.close();
                } else {
                    colEl.remove();
                }
                _attachClickInspect();
            },
            markTruncated(reason: any) {
                done = true;
                _liveHandles.delete(handle);
                // Same finalisation as abort() so the box is inspectable afterwards —
                // committing the streamed spans and closing the tab groups is what
                // makes the click-inspect column render its content.
                commit(latestOut,   (v: any) => latestOut  = v);
                commit(latestThink, (v: any) => latestThink = v);
                if (entryTimeEl) entryTimeEl.textContent += ` – ${_fmtTime()}`;
                _removeStepTimer(_timerEntry); timers.delete(_timerEntry);
                colTabs.close();
                if (aggTabs) aggTabs.close();
                badge.classList.remove('seq-running', 'seq-done', 'seq-stopped');
                badge.classList.add('seq-stopped');
                if (!badge.querySelector('.seq-task-truncated-note')) {
                    const note = document.createElement('span');
                    note.className = 'seq-task-truncated-note';
                    note.textContent = reason || 'truncated — retrying';
                    badge.appendChild(note);
                }
                if (!_clickInspectedBadges.has(badge)) {
                    _clickInspectedBadges.add(badge);
                    _attachClickInspect();
                }
            }
        };
        _liveHandles.add(handle);
        return handle;
    }

    const _noopTaskHandle = { setModel: ()=>{}, setPrompt: ()=>{}, setRequest: ()=>{},
                               setOutput: ()=>{}, setTokens: ()=>{}, append: ()=>{},
                               complete: ()=>{}, abort: ()=>{}, markCompact: ()=>{}, markTruncated: ()=>{} };

    function addStep(labels: any, rerunnable = false, isThink = false) {
        if (_finalized) return labels.map(() => _noopTaskHandle);
        if (graphRowEl.style.display === 'none') {
            graphRowEl.style.display = '';
            // Auto-open Step Graph on first step, but only if the user hasn't switched to Event Log.
            if (!_userPreferEventLog) {
                graphDetailEl.style.display = '';
                graphToggle.textContent = '▼';
                // Enforce mutual exclusion — close Event Log if it was open.
                if (aggDetail.style.display !== 'none') { aggDetail.style.display = 'none'; aggToggle.textContent = '▶'; }
            }
        }
        const stepEl = document.createElement('div'); stepEl.className = 'seq-step';
        if (stepCount > 0) {
            // Inside the step, in its own grid column, so it lines up with the step's top-most box
            // and not with the middle of a tall parallel step.
            const arrow = document.createElement('div');
            arrow.className = 'seq-arrow'; arrow.textContent = '→';
            stepEl.appendChild(arrow);
        }
        stepCount++;
        graphEl.appendChild(stepEl);
        scrollBottom(msgs);
        return labels.map((l: any) => createTask(stepEl, l, rerunnable, isThink));
    }

    function stopAll() {
        _finalized = true;
        // Abort all handles that haven't finished — sets done=true so later complete() is a no-op.
        for (const h of [..._liveHandles]) h.abort();
        _liveHandles.clear();
        // Belt-and-suspenders: clear any timers not already cleaned up by abort()
        timers.forEach(e => _removeStepTimer(e)); timers.clear();
        while (liveEl.firstChild) liveEl.removeChild(liveEl.firstChild);
    }

    function finalize(text: any) {
        // Discard streaming preview — the authoritative render below replaces it.
        if (_previewTimer) { clearTimeout(_previewTimer); _previewTimer = null; }
        const selected = _selectionIn(_previewEl);
        if (_previewEl) { _previewEl.remove(); _previewEl = null; }
        // Save before clearing — used as fallback for stop/break markers (see below).
        // After the _mainThinkHandle gate fix, _previewText contains only the main
        // agent's streamed output, not worker tokens.
        const _savedPreviewText = _previewText.trim();
        _previewText = '';

        // liveContent: fallback text for when the final response is empty or a stop marker.
        // Use the saved streaming preview (main agent only) rather than the DOM query that
        // previously captured ALL worker Output tabs.
        // Strip protocol markers (_stripTerminal) before display — on the stop/break path the
        // return value is '*(stopped)*'/'*(break)*' so runTurn's own stripping is bypassed;
        // the model may have streamed STATUS:/BLOCKED:/COMPLETED just before the abort.
        const liveContent = _stripTerminal(_savedPreviewText).trim();
        stopAll();
        // Collapse the event log once the response is complete
        aggDetail.style.display = 'none';
        aggToggle.textContent = '▶';
        // A phone shows one screen of the reply: the open step graph (a tall box per step) pushed the answer
        // text below it. Fold the graph once the answer is there; the Step graph toggle opens it again.
        if (window.matchMedia?.('(max-width: 700px)').matches && _stripTerminal(cleanResponse(typeof text === 'string' ? text : String(text ?? ''))).trim()) {
            graphDetailEl.style.display = 'none';
            graphToggle.textContent = '▶';
        }
        // Strip terminal markers as a safety net — callers (native harness, Pi harness,
        // error paths) should strip before calling finalize(), but an unstripped "COMPLETED"
        // leaking here would render visibly.  cleanResponse() only strips think-tags, so
        // _stripTerminal() must also run here to prevent the leak.
        const cleaned = _stripTerminal(cleanResponse(typeof text === 'string' ? text : String(text ?? '')));
        // For stop/break markers, prefer whatever was already streamed so content isn't lost.
        const isStopMarker = /^\*\(stopped\)\*$|^\*\(break\)\*$/.test(cleaned);
        // For tool-only turns (no text) the Pi harness calls finalize('') — show nothing rather
        // than a confusing "(no text response)" marker; the step graph already shows the tools.
        const toShow = (!cleaned || isStopMarker) ? (liveContent || cleaned || '') : cleaned;
        const responseEl = buildResponseEl(toShow);
        bubble.appendChild(responseEl);
        // Action row — always present below the response text (see buildResponseActionRow).
        bubble.appendChild(buildResponseActionRow(responseEl));
        if (selected) _reselectIn(responseEl, selected);

        scrollBottom(msgs);
    }

    return {
        div,
        addThinkingTask: (ctx?: { histLen?: number }) => {
            _curHistLen = typeof ctx?.histLen === 'number' ? ctx.histLen : _curHistLen;
            const roleName = mainAgentRole?.name ?? null;
            const label = roleName ? `Thinking:${roleName}` : 'Thinking…';
            const handle = addStep([label], true, true)[0];
            // If a previous step already wrote preview text, separate with a blank line so
            // consecutive step outputs ("Sentence one.Sentence two.") don't run together.
            if (_previewText && !_previewText.endsWith('\n\n')) _previewText += '\n\n';
            _mainThinkHandle = handle; // only this handle's output tokens feed _previewText
            _mainThinkDone = false;
            const _complete = handle.complete;
            handle.complete = (...a: any[]) => { _mainThinkDone = true; return _complete.apply(handle, a); };
            return handle;
        },
        addToolStep:     (labels, o) => {
            if (_mainThinkDone && !_finalized) _dropStreamPreview();
            return addStep(labels, !!o?.main && labels.length === 1);
        },
        addCompactStep:  () => { const t = addStep(['compacting…'])[0]; t.markCompact(); return t; },
        addSystemStep: label => {
            if (_finalized) return;
            if (graphRowEl.style.display === 'none') {
                graphRowEl.style.display = '';
                if (!_userPreferEventLog) {
                    graphDetailEl.style.display = '';
                    graphToggle.textContent = '▼';
                    if (aggDetail.style.display !== 'none') { aggDetail.style.display = 'none'; aggToggle.textContent = '▶'; }
                }
            }
            if (stepCount > 0) {
                const arrow = document.createElement('div');
                arrow.className = 'seq-arrow'; arrow.textContent = '→';
                graphEl.appendChild(arrow);
            }
            stepCount++;
            const el = document.createElement('div');
            el.className = 'seq-step-system';
            el.textContent = label;
            el.title = label;
            graphEl.appendChild(el);
            scrollBottom(msgs);
        },
        finalize,
    };
}

// ── Chat empty / welcome state ─────────────────────────────────────────────
export function _updateChatEmpty(): void {
    const msgs  = getMessagesEl();
    const panel = msgs?.closest('.tab-panel[data-panel="chat"]') as HTMLElement | null;
    if (!panel) return;
    panel.classList.toggle('chat-empty', !msgs || msgs.children.length === 0);
    if (typeof updateInputModelBtn === 'function') updateInputModelBtn();
}

export function initChatEmpty(): void {
    _updateChatEmpty();
    const msgs = getMessagesEl();
    if (!msgs) return;
    new MutationObserver(() => _updateChatEmpty()).observe(msgs, { childList: true });
}

// Window bridge for classic scripts.
Object.assign(window, { plainTextOf, cleanResponse, appendMessage, createResponsePlaceholder });
