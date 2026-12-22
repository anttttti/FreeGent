// HTML pages as fetch_url hands them to the model: tags removed, the structure that carries meaning kept (line breaks at blocks, <pre> as written, entities decoded).
// Only HTML comes here. Anything else (source code, CSV, Markdown) is returned as served: the stripper ate `<…>`, `if x < 3 and x > 1:` and every line break.

/** True when a response is an HTML page: by its content type, or by its first bytes when the server gives no useful type. */
export function isHtmlResponse(contentType: string, body: string): boolean {
    const type = contentType.split(';')[0].trim().toLowerCase();
    if (type === 'text/html' || type === 'application/xhtml+xml') return true;
    return (type === '' || type === 'application/octet-stream') && /^\uFEFF?\s*(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html[\s>])/i.test(body.slice(0, 2000));
}

const _NAMED: Record<string, string> = {
    amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', copy: '©', reg: '®', trade: '™',
    lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', middot: '·', bull: '•', times: '×', divide: '÷', plusmn: '±',
    larr: '←', rarr: '→', uarr: '↑', darr: '↓', deg: '°', euro: '€', pound: '£', sect: '§', para: '¶', le: '≤', ge: '≥', ne: '≠',
};

function _decodeEntities(s: string): string {
    return s.replace(/&(#\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z]{2,8});/g, (whole, e: string) => {
        if (e[0] !== '#') return Object.hasOwn(_NAMED, e) ? _NAMED[e] : whole;
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : whole;
    });
}

// A tag starts with a letter, "/", "!" or "?": a bare "<" in the text ("a < b") is not one and stays.
const _TAG = /<[a-zA-Z/!?](?:"[^"]*"|'[^']*'|[^'"<>])*>/g;
const _BLOCK = /<\/?(?:address|article|aside|blockquote|body|br|caption|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|li|main|nav|ol|p|section|summary|table|tbody|tfoot|thead|title|tr|ul)(?=[\s/>])(?:"[^"]*"|'[^']*'|[^'"<>])*>/gi;

/** The page's text. With `links` (the URL the page came from), each link's target follows its text in brackets. */
export function htmlToText(html: string, opts: { links?: string } = {}): string {
    // One pass, so that whichever opens first is removed whole: a "<!--" inside a script's string must not run on to a later comment's end.
    let s = html.replace(/<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>/gi, '');
    if (opts.links) {
        s = s.replace(/<a\b[^>]*?\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi, (_whole, a, b, c, inner: string) => {
            const href = _decodeEntities(a ?? b ?? c ?? '').trim();
            if (!href || href.startsWith('#') || /^(?:javascript|data|mailto):/i.test(href)) return inner;
            try { return `${inner} (${new URL(href, opts.links).href.replace(/</g, '%3C')})`; } catch { return inner; }
        });
    }
    // <pre> is set aside so that the whitespace rules below leave it alone.
    const pre: string[] = [];
    s = s.replace(/\u0000/g, '').replace(/<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/gi, (_whole, inner: string) => {
        pre.push(_decodeEntities(inner.replace(/<br\s*\/?>/gi, '\n').replace(_TAG, '')).replace(/^\r?\n/, '').trimEnd());
        return `<br>\u0000${pre.length - 1}\u0000<br>`;   // the breaks survive the whitespace collapse below, newlines would not
    });
    s = s.replace(/\s+/g, ' ')          // source line breaks in HTML are spaces
        .replace(_BLOCK, '\n')
        .replace(/<\/t[dh]\s*>/gi, '\t')
        .replace(_TAG, ' ');
    s = _decodeEntities(s)
        .replace(/ *\t[ \t]*/g, '\t').replace(/ {2,}/g, ' ')
        .split('\n').map(l => l.trim()).join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
    return s.replace(/\u0000(\d+)\u0000/g, (_whole, i) => pre[+i] ?? '');
}
