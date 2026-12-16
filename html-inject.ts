// html-inject.ts — put markup at the start of a page's <head>, for the preview, check_page and the dev server's page script.
//
// Each caller had `/<head[^>]*>/` and otherwise prepended. That regex also matches <header>, which put the script into the page's body,
// and prepending to a page that starts with a doctype but has no <head> moved the doctype behind the script: the browser then parsed the
// page in quirks mode (codex R240). The doctype, comments before it and an <html> tag stay first.
// What the HTML parser would see as a tag: a comment, a raw-text or template element (its content is not markup: a `<head>` there is text or inert),
// or a tag whose quoted attribute values may hold `>` and `<head>`. The first real <head> open tag is the insertion point (explorations O019, X008).
const _ATTRS = `(?:"[^"]*"|'[^']*'|[^>"'])*`;
// A comment ends at `-->` or at `--!>` (HTML5 parse error, but the browser ends it there): a page that hid markup behind `<!-- --!> <script>` was read as all comment.
const _TOKEN = new RegExp(`<!--[\\s\\S]*?(?:-->|--!>)|<(script|style|textarea|title|template|xmp|noembed|noframes|noscript|iframe)(?=[\\s/>])${_ATTRS}>[\\s\\S]*?(?:<\\/\\1\\s*>|$)|<(\\/?)([a-zA-Z][^\\s/>]*)${_ATTRS}>`, 'gi');
// Where the parser puts the head: the first tag after the doctype, comments and <html> opens it. If that tag is <head> the insertion point is right after it. Any other start tag
// (<script>, <img>, <meta>, <body>, text) implies a head BEFORE it, so a later <head> is ignored by the browser and markup put after it would run after what came first: -1 then, and
// the caller inserts at the end of the prelude (S8).
function headOpenEnd(html: string): number {
    _TOKEN.lastIndex = 0;
    let at = 0;
    for (let m; (m = _TOKEN.exec(html)); ) {
        const gap = html.slice(at, m.index).replace(/^\uFEFF/, '').replace(/<![^>]*>|<\?[^>]*>/g, '');   // doctype and bogus comments
        if (/\S/.test(gap)) return -1;   // text starts the body
        at = m.index + m[0].length;
        if (m[0].startsWith('<!--')) continue;
        const name = m[3]?.toLowerCase();
        if (name === 'html' && !m[2]) continue;
        return name === 'head' && !m[2] ? at : -1;
    }
    return -1;
}
/** The index of the real `</head>` (not one inside a comment, script or attribute), or -1. */
export function headCloseStart(html: string): number {
    _TOKEN.lastIndex = 0;
    for (let m; (m = _TOKEN.exec(html)); ) if (m[3]?.toLowerCase() === 'head' && m[2]) return m.index;
    return -1;
}
const _COMMENT = '<!--[\\s\\S]*?(?:-->|--!>)';
const _PRELUDE = new RegExp(`^(?:\\uFEFF)?(?:\\s|${_COMMENT})*(?:<!doctype[^>]*>)?(?:\\s|${_COMMENT})*(?:<html(?:\\s${_ATTRS})?>)?`, 'i');   // an attribute value of <html> may hold `>`
export function injectIntoHead(html: string, markup: string): string {
    const end = headOpenEnd(html);
    if (end >= 0) return html.slice(0, end) + markup + html.slice(end);
    const prelude = html.match(_PRELUDE)?.[0] ?? '';
    return prelude + markup + html.slice(prelude.length);
}
