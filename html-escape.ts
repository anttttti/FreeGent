// html-escape.ts — FreeGent: the one HTML escaper. Escapes quotes too, so the result is safe in
// attribute values as well as text nodes.
export function escapeHtml(s: unknown): string {
    return String(s ?? '')
        .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

// A value as a JavaScript string literal (with its quotes) that is safe inside a double-quoted HTML
// event-handler attribute: data-onclick="fn(${jsArg(value)})". Quote-escaping alone is not enough there:
// the attribute is HTML-decoded before it is parsed as script, and a `"` ends the attribute.
export function jsArg(v: unknown): string {
    // U+2028 and U+2029 end a line in a script string on older engines (Safari 12): written as escapes.
    return escapeHtml(JSON.stringify(String(v ?? '')).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029'));
}
